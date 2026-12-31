use std::sync::OnceLock;

use chrono::{DateTime, Duration, NaiveDate, Utc};
use sqlx::{Connection, PgPool, Postgres, Row, Transaction};
use uuid::Uuid;

use crate::models::{
    AnalysisOptions, AnalysisSource, ApiErrorBody, CountingPolicy, DirectoryTree,
    GrowthLanguageStat, GrowthRepositoryStat, GrowthSourceStat, GrowthStats, GrowthTotals,
    GrowthWindows, JobRecord, JobStatus, LanguageReport, LanguageStats, Report, ReportRefKind,
    RepositoryProvider,
};

pub const STAR_BACKFILL_RECLAIM_AFTER_SECONDS: i64 = 1800;

/// The per-row projection shared by every card query. A macro rather than a
/// `const` so `concat!` can splice it into each order's `&'static str`.
/// `$3` is the language cap; see [`SEO_CARD_LANGUAGES`].
macro_rules! card_projection {
    () => {
        r#"
        SELECT
            r.id AS report_id,
            r.provider AS provider,
            r.owner AS owner,
            r.repo AS repo,
            r.stars AS stars,
            r.language_count AS language_count,
            r.body->>'refName' AS ref_name,
            r.body->>'commitSha' AS commit_sha,
            r.body->>'generatedAt' AS generated_at,
            r.body->>'durationMs' AS duration_ms,
            r.body->>'tokeiVersion' AS tokei_version,
            r.body->>'analysisKey' AS analysis_key,
            (r.body->'analysisOptions')::text AS analysis_options,
            (r.body->'countingPolicy')::text AS counting_policy,
            (r.body->'total')::text AS total,
            COALESCE((
                SELECT jsonb_agg(entry ORDER BY idx)
                FROM jsonb_array_elements(r.body->'languages')
                     WITH ORDINALITY AS elements(entry, idx)
                WHERE idx <= $3
            ), '[]'::jsonb)::text AS languages
        "#
    };
}

/// Whether a `reports` row may stand as its repository's *latest* report.
///
/// SLOC-history sampling (`AnalysisSource::SlocBackfill`) writes one report
/// per sampled commit into the same table, and `created_at` records when a
/// row was written, not how recent its commit is: a suspect-point resample
/// re-analyzes a years-old commit today, and a first-view backfill can end on
/// a cache hit for HEAD so its newest *row* is a historical sample. Picking
/// the newest row per repository would then publish history as the current
/// report. A sampler row is only eligible when its commit is the repo's
/// newest live SLOC snapshot -- i.e. it is the forward sampler's (or
/// backfill's final) analysis of HEAD. Every other source is always eligible.
///
/// The argument is the `reports` table alias (or name) in the host query.
///
/// This form looks the newest live snapshot up once *per candidate row*, which
/// is right for a query that reaches a handful of rows. A query that visits a
/// large share of the table must use [`latest_eligible_hashed!`] instead.
macro_rules! latest_eligible {
    ($t:literal) => {
        concat!(
            "(",
            $t,
            ".source <> 'sloc_backfill' OR ",
            $t,
            ".commit_sha = (",
            "SELECT s.commit_sha FROM sloc_snapshots s ",
            "WHERE s.provider = ",
            $t,
            ".provider AND s.owner = ",
            $t,
            ".owner ",
            "AND s.repo = ",
            $t,
            ".repo AND s.superseded_at IS NULL ",
            "ORDER BY s.snapshot_date DESC LIMIT 1))"
        )
    };
}

/// The set the hashed form of [`latest_eligible!`] tests against: every
/// repository's newest live SLOC snapshot, built once per query. It must be
/// the first CTE of the host query (`WITH `, this macro, then either another
/// CTE or the main `SELECT`). The one-argument form restricts the set to one
/// provider, for a host query that only lists that provider; the argument may
/// be a bind such as `"$1"`.
macro_rules! live_snapshots_cte {
    ($provider:literal) => {
        concat!(
            "live_snapshots AS MATERIALIZED (",
            "SELECT DISTINCT ON (provider, owner, repo) provider, owner, repo, commit_sha ",
            "FROM sloc_snapshots WHERE superseded_at IS NULL AND provider = ",
            $provider,
            " ORDER BY provider, owner, repo, snapshot_date DESC)"
        )
    };
    () => {
        concat!(
            "live_snapshots AS MATERIALIZED (",
            "SELECT DISTINCT ON (provider, owner, repo) provider, owner, repo, commit_sha ",
            "FROM sloc_snapshots WHERE superseded_at IS NULL",
            " ORDER BY provider, owner, repo, snapshot_date DESC)"
        )
    };
}

/// [`latest_eligible!`] for a query that visits many `reports` rows: the
/// cleanup pass. The public lists and
/// the sitemap read the same rows through [`eligible_reports!`] instead.
///
/// Same test, answered from a set built once by [`live_snapshots_cte!`] and
/// hashed by the planner. The correlated form runs its snapshot subquery once
/// per candidate row, which on the production corpus (260k reports) cost 6-8 s
/// per query, more than the edge's upstream budget: every cold leaderboard
/// answered 503. Both forms select the same rows, because `sloc_snapshots` is
/// unique per `(provider, owner, repo, snapshot_date)`, so "the newest live
/// snapshot" is one well-defined row however it is found.
///
/// The argument is the `reports` table alias (or name) in the host query.
macro_rules! latest_eligible_hashed {
    ($t:literal) => {
        concat!(
            "(",
            $t,
            ".source <> 'sloc_backfill' OR (",
            $t,
            ".provider, ",
            $t,
            ".owner, ",
            $t,
            ".repo, ",
            $t,
            ".commit_sha) IN (",
            "SELECT provider, owner, repo, commit_sha FROM live_snapshots))"
        )
    };
}

/// The canonical-options rows [`latest_eligible_hashed!`] admits, as a derived
/// table to select `FROM ... reports`. Same rows, without the full pass.
///
/// Nine in ten `reports` rows are SLOC-history samples, and almost none of
/// them is eligible, yet the hashed test still visited every one: about a
/// second per public list, sitemap or related lookup on the production corpus
/// (265k rows, 12k repositories). Eligible rows come in two kinds, so each is
/// read from its own partial index instead:
///
/// * every source but the sampler, always eligible (`idx_reports_public_latest`,
///   about 7% of the table, carrying every column these queries read);
/// * sampler rows whose commit is the repository's newest live snapshot
///   (`idx_reports_sampler_commit`, probed once per `live_snapshots` row).
///
/// `live_snapshots` holds one row per repository, so the join adds no
/// duplicates and the union is exactly the hashed test's set. Requires
/// [`live_snapshots_cte!`] as the host query's first CTE; the one-argument
/// form restricts the always-eligible half to one provider and must match
/// that CTE's provider (the sampler half follows the CTE).
macro_rules! eligible_reports {
    ($provider:literal) => {
        concat!(
            "(SELECT id, provider, owner, repo, created_at, top_language, primary_language, ",
            "total_code, total_lines, total_files, stars, access_count, last_accessed_at ",
            "FROM reports WHERE options_canonical AND source <> 'sloc_backfill' AND provider = ",
            $provider,
            " UNION ALL ",
            eligible_reports!(@sampler),
            ")"
        )
    };
    () => {
        concat!(
            "(SELECT id, provider, owner, repo, created_at, top_language, primary_language, ",
            "total_code, total_lines, total_files, stars, access_count, last_accessed_at ",
            "FROM reports WHERE options_canonical AND source <> 'sloc_backfill'",
            " UNION ALL ",
            eligible_reports!(@sampler),
            ")"
        )
    };
    (@sampler) => {
        concat!(
            "SELECT r.id, r.provider, r.owner, r.repo, r.created_at, r.top_language, ",
            "r.primary_language, r.total_code, r.total_lines, r.total_files, r.stars, ",
            "r.access_count, r.last_accessed_at ",
            "FROM live_snapshots s JOIN reports r ON r.provider = s.provider ",
            "AND r.owner = s.owner AND r.repo = s.repo AND r.commit_sha = s.commit_sha ",
            "WHERE r.options_canonical AND r.source = 'sloc_backfill'"
        )
    };
}

/// Whether a `reports` row was counted under [`AnalysisOptions::canonical`] —
/// the public-surface profile the indexed corpus was produced with.
///
/// The SEO surfaces (report card, related, sitemap, every list order) answer
/// "how big is this repository", and the number they published for years is
/// the canonical-options one. `analysisOptions` is a whole family of
/// *different measurements* of the same repository: the web app's default
/// toggles docs/tests/generated all in, so a single visitor analysis writes a
/// numerically much larger row (live incident: `facebook/react` flipped from
/// the indexed ~365K-code row to a 698K include-all one, and
/// `save_report`'s upsert preserves `created_at`, so re-analyzing did not
/// restore it). Rows counted under any other option set — including the
/// legacy NULL shape, which predates option tracking and was produced by an
/// analyzer with no doc/test/generated filtering at all — stay stored and
/// stay served by the interactive paths (`latest_report`), but can no longer
/// stand as the canonical public report.
///
/// Backed by the `options_canonical` column, maintained by the same
/// `reports_materialize_stats` trigger that keeps the stat columns a pure
/// function of `body`, so every writer (including an old binary mid-deploy)
/// maintains it. The argument is the `reports` table alias in the host query.
macro_rules! canonical_options_sql {
    ($t:literal) => {
        concat!($t, ".options_canonical")
    };
}

/// Row selection shared by the public card and callers that only need its ID.
macro_rules! latest_canonical_from {
    ($repo:literal) => {
        concat!(
            " FROM reports r WHERE r.provider = $1 AND lower(r.owner) = lower($2)",
            " AND lower(r.repo) = lower(",
            $repo,
            ") AND ",
            canonical_options_sql!("r"),
            " AND ",
            latest_eligible!("r"),
            " ORDER BY r.created_at DESC LIMIT 1"
        )
    };
}

/// The canonical options as serialized JSON, for SQL that must compare against
/// `body->'analysisOptions'` (the `options_canonical` trigger and backfill).
/// Serialized from the Rust type so it cannot drift from
/// [`AnalysisOptions::canonical`].
fn canonical_options_json() -> &'static str {
    static JSON: OnceLock<String> = OnceLock::new();
    JSON.get_or_init(|| {
        serde_json::to_string(&AnalysisOptions::canonical()).expect("options serialize")
    })
    .as_str()
}

/// The data and prose formats by display name, as a quoted SQL text-array
/// literal (`'{"AsciiDoc","PO File",...}'`). Elements are double-quoted so a
/// name with a space parses as one element.
/// The trigger and backfill skip them when naming a report's primary
/// programming language, the same rule `primaryLanguagePhrase` applies on the
/// site: a lockfile-heavy TypeScript library is a TypeScript repository.
fn data_language_array_sql() -> &'static str {
    static LITERAL: OnceLock<String> = OnceLock::new();
    LITERAL
        .get_or_init(|| {
            format!(
                "'{{{}}}'",
                crate::seo::DATA_AND_PROSE_LANGUAGES
                    .iter()
                    .map(|name| format!("\"{}\"", name.replace('"', "\"\"")))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        })
        .as_str()
}

/// SQL for the `stars` column: the star count stored in the report body when
/// it is a non-negative integer, NULL for anything else. The regular
/// expression guards the cast, so a malformed value cannot fail a write.
fn stars_sql(body: &str) -> String {
    format!(
        "CASE WHEN {body}->'repository'->>'stars' ~ '^[0-9]+$' THEN ({body}->'repository'->>'stars')::bigint ELSE NULL END"
    )
}

/// SQL for the `primary_language` column: the report's largest programming
/// language by code lines, skipping data and prose formats, with the name as
/// the tie-break so equal counts resolve the same way on every write. NULL
/// when the report counted no programming language at all.
fn primary_language_sql(body: &str) -> String {
    format!(
        "(SELECT entry->>'name' FROM jsonb_array_elements(COALESCE({body}->'languages', '[]'::jsonb)) AS t(entry) \
         WHERE entry->>'name' IS NOT NULL AND entry->'stats'->>'code' ~ '^[0-9]+$' \
         AND (entry->'stats'->>'code')::bigint > 0 AND entry->>'name' <> ALL({formats}::text[]) \
         ORDER BY (entry->'stats'->>'code')::bigint DESC, entry->>'name' LIMIT 1)",
        body = body,
        formats = data_language_array_sql()
    )
}

#[derive(Clone)]
pub struct Store {
    pool: PgPool,
}

impl Store {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn migrate(&self) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS reports (
                id TEXT PRIMARY KEY,
                provider TEXT NOT NULL DEFAULT 'github',
                owner TEXT NOT NULL,
                repo TEXT NOT NULL,
                commit_sha TEXT NOT NULL,
                tokei_version TEXT NOT NULL,
                body JSONB NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                last_accessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                access_count BIGINT NOT NULL DEFAULT 0,
                body_bytes BIGINT NOT NULL DEFAULT 0,
                source TEXT NOT NULL DEFAULT 'unknown',
                CONSTRAINT reports_provider_valid CHECK (provider IN ('github', 'gitlab')),
                CONSTRAINT reports_source_valid CHECK (source IN ('web', 'extension', 'github_action', 'cli', 'mcp', 'api', 'seed', 'github_trending', 'sloc_backfill', 'unknown')),
                CONSTRAINT reports_access_count_nonnegative CHECK (access_count >= 0),
                CONSTRAINT reports_body_bytes_nonnegative CHECK (body_bytes >= 0),
                UNIQUE(provider, owner, repo, commit_sha, tokei_version)
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS jobs (
                id UUID PRIMARY KEY,
                status TEXT NOT NULL,
                provider TEXT,
                report_id TEXT,
                error JSONB,
                source TEXT NOT NULL DEFAULT 'unknown',
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                CONSTRAINT jobs_provider_valid CHECK (provider IS NULL OR provider IN ('github', 'gitlab')),
                CONSTRAINT jobs_source_valid CHECK (source IN ('web', 'extension', 'github_action', 'cli', 'mcp', 'api', 'seed', 'github_trending', 'sloc_backfill', 'unknown')),
                CONSTRAINT jobs_status_valid CHECK (status IN ('queued', 'running', 'completed', 'failed'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1
                    FROM information_schema.columns
                    WHERE table_schema = current_schema()
                    AND table_name = 'jobs'
                    AND column_name = 'id'
                    AND data_type <> 'uuid'
                ) THEN
                    ALTER TABLE jobs ALTER COLUMN id TYPE UUID USING id::uuid;
                END IF;
            END $$;
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1
                    FROM information_schema.columns
                    WHERE table_schema = current_schema()
                    AND table_name = 'reports'
                    AND column_name = 'body'
                    AND data_type <> 'jsonb'
                ) THEN
                    ALTER TABLE reports ALTER COLUMN body TYPE JSONB USING body::jsonb;
                END IF;

                IF EXISTS (
                    SELECT 1
                    FROM information_schema.columns
                    WHERE table_schema = current_schema()
                    AND table_name = 'jobs'
                    AND column_name = 'error'
                    AND data_type <> 'jsonb'
                ) THEN
                    ALTER TABLE jobs ALTER COLUMN error TYPE JSONB USING error::jsonb;
                END IF;
            END $$;
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("ALTER TABLE reports ALTER COLUMN created_at SET DEFAULT NOW()")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE reports ALTER COLUMN last_accessed_at SET DEFAULT NOW()")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE reports ALTER COLUMN access_count SET DEFAULT 0")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE reports ALTER COLUMN body_bytes SET DEFAULT 0")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE reports ADD COLUMN IF NOT EXISTS provider TEXT")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE reports ADD COLUMN IF NOT EXISTS source TEXT")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            r#"
            UPDATE reports
            SET provider = LOWER(COALESCE(NULLIF(body->'repository'->>'provider', ''), 'github'))
            WHERE provider IS NULL
            "#,
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("ALTER TABLE reports ALTER COLUMN provider SET DEFAULT 'github'")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE reports ALTER COLUMN provider SET NOT NULL")
            .execute(&self.pool)
            .await?;
        sqlx::query("UPDATE reports SET source = 'unknown' WHERE source IS NULL")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE reports ALTER COLUMN source SET DEFAULT 'unknown'")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE reports ALTER COLUMN source SET NOT NULL")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE jobs ALTER COLUMN created_at SET DEFAULT NOW()")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE jobs ALTER COLUMN updated_at SET DEFAULT NOW()")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE jobs ADD COLUMN IF NOT EXISTS provider TEXT")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE jobs ADD COLUMN IF NOT EXISTS owner TEXT")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE jobs ADD COLUMN IF NOT EXISTS repo TEXT")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE jobs ADD COLUMN IF NOT EXISTS commit_sha TEXT")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE jobs ADD COLUMN IF NOT EXISTS tokei_version TEXT")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE jobs ADD COLUMN IF NOT EXISTS source TEXT")
            .execute(&self.pool)
            .await?;
        sqlx::query("UPDATE jobs SET source = 'unknown' WHERE source IS NULL")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE jobs ALTER COLUMN source SET DEFAULT 'unknown'")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE jobs ALTER COLUMN source SET NOT NULL")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "UPDATE jobs SET provider = 'github' WHERE provider IS NULL AND owner IS NOT NULL",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1
                    FROM pg_constraint
                    WHERE conname = 'reports_owner_repo_commit_sha_tokei_version_key'
                    AND connamespace = current_schema()::regnamespace
                ) THEN
                    ALTER TABLE reports DROP CONSTRAINT reports_owner_repo_commit_sha_tokei_version_key;
                END IF;

                IF NOT EXISTS (
                    SELECT 1
                    FROM pg_constraint
                    WHERE conname = 'reports_provider_valid'
                    AND connamespace = current_schema()::regnamespace
                ) THEN
                    ALTER TABLE reports
                    ADD CONSTRAINT reports_provider_valid CHECK (provider IN ('github', 'gitlab'));
                END IF;

                IF NOT EXISTS (
                    SELECT 1
                    FROM pg_constraint
                    WHERE conname = 'jobs_provider_valid'
                    AND connamespace = current_schema()::regnamespace
                ) THEN
                    ALTER TABLE jobs
                    ADD CONSTRAINT jobs_provider_valid CHECK (provider IS NULL OR provider IN ('github', 'gitlab'));
                END IF;

                IF EXISTS (
                    SELECT 1
                    FROM pg_constraint
                    WHERE conname = 'reports_source_valid'
                    AND connamespace = current_schema()::regnamespace
                    AND pg_get_constraintdef(oid) NOT LIKE '%sloc_backfill%'
                ) THEN
                    ALTER TABLE reports DROP CONSTRAINT reports_source_valid;
                    ALTER TABLE reports
                    ADD CONSTRAINT reports_source_valid CHECK (source IN ('web', 'extension', 'github_action', 'cli', 'mcp', 'api', 'seed', 'github_trending', 'sloc_backfill', 'unknown'));
                END IF;

                IF EXISTS (
                    SELECT 1
                    FROM pg_constraint
                    WHERE conname = 'jobs_source_valid'
                    AND connamespace = current_schema()::regnamespace
                    AND pg_get_constraintdef(oid) NOT LIKE '%sloc_backfill%'
                ) THEN
                    ALTER TABLE jobs DROP CONSTRAINT jobs_source_valid;
                    ALTER TABLE jobs
                    ADD CONSTRAINT jobs_source_valid CHECK (source IN ('web', 'extension', 'github_action', 'cli', 'mcp', 'api', 'seed', 'github_trending', 'sloc_backfill', 'unknown'));
                END IF;

                IF NOT EXISTS (
                    SELECT 1
                    FROM pg_constraint
                    WHERE conname = 'reports_access_count_nonnegative'
                    AND connamespace = current_schema()::regnamespace
                ) THEN
                    ALTER TABLE reports
                    ADD CONSTRAINT reports_access_count_nonnegative CHECK (access_count >= 0);
                END IF;

                IF NOT EXISTS (
                    SELECT 1
                    FROM pg_constraint
                    WHERE conname = 'reports_body_bytes_nonnegative'
                    AND connamespace = current_schema()::regnamespace
                ) THEN
                    ALTER TABLE reports
                    ADD CONSTRAINT reports_body_bytes_nonnegative CHECK (body_bytes >= 0);
                END IF;

                IF NOT EXISTS (
                    SELECT 1
                    FROM pg_constraint
                    WHERE conname = 'jobs_status_valid'
                    AND connamespace = current_schema()::regnamespace
                ) THEN
                    ALTER TABLE jobs
                    ADD CONSTRAINT jobs_status_valid
                    CHECK (status IN ('queued', 'running', 'completed', 'failed'));
                END IF;

                -- Pairs each status with the payload a job in that status
                -- carries, so no write can strand a completed row without its
                -- report or attach an error to a non-terminal one. NOT VALID:
                -- rows written before this rule (including by an old binary
                -- mid-deploy) are left untouched; every new write is checked.
                IF NOT EXISTS (
                    SELECT 1
                    FROM pg_constraint
                    WHERE conname = 'jobs_status_payload_valid'
                    AND connamespace = current_schema()::regnamespace
                ) THEN
                    ALTER TABLE jobs
                    ADD CONSTRAINT jobs_status_payload_valid CHECK (
                        (status = 'completed' AND report_id IS NOT NULL AND error IS NULL)
                        OR (status = 'failed' AND report_id IS NULL AND error IS NOT NULL)
                        OR (status IN ('queued', 'running') AND report_id IS NULL AND error IS NULL)
                    ) NOT VALID;
                END IF;
            END $$;
            "#,
        )
        .execute(&self.pool)
        .await?;

        self.migrate_report_stat_columns().await?;
        self.migrate_report_languages().await?;
        self.migrate_star_history().await?;
        self.migrate_sloc_history().await?;
        self.migrate_repo_redirects().await?;
        self.migrate_repository_refs().await?;
        self.migrate_report_trees().await?;
        self.migrate_file_snapshots().await?;

        sqlx::query("DROP INDEX IF EXISTS idx_reports_cache_lookup")
            .execute(&self.pool)
            .await?;
        sqlx::query("DROP INDEX IF EXISTS idx_reports_repo_ref_unique")
            .execute(&self.pool)
            .await?;
        sqlx::query("DROP INDEX IF EXISTS idx_reports_cleanup")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_provider_cache_unique ON reports (provider, owner, repo, commit_sha, tokei_version)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_reports_provider_latest ON reports (provider, owner, repo, created_at DESC)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_reports_recent ON reports (created_at DESC)")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_reports_popular ON reports (access_count DESC, last_accessed_at DESC)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_reports_source_created ON reports (source, created_at DESC)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_reports_lru_cleanup ON reports (last_accessed_at, created_at)",
        )
        .execute(&self.pool)
        .await?;
        // Plain, not CONCURRENTLY: `migrate()` runs statement-by-statement outside an
        // explicit transaction so CONCURRENTLY would be legal, but a failed
        // CONCURRENTLY build leaves an INVALID index behind that `IF NOT EXISTS`
        // then refuses to retry. `reports` stays small (about 70k rows in October
        // 2026: cleanup evicts reports past the 30-day minimum once over
        // REPORT_MAX_ROWS), so a blocking build is still quick.
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_reports_total_lines ON reports (total_lines DESC)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("DROP INDEX IF EXISTS idx_jobs_cleanup")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_jobs_finished_cleanup ON jobs (updated_at) WHERE status IN ('completed', 'failed')",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_jobs_stale_cleanup ON jobs (updated_at) WHERE status IN ('queued', 'running')",
        )
            .execute(&self.pool)
            .await?;
        // No unconditional DROP first: rebuilding this on every boot left a
        // window where the other node could insert duplicate active jobs, which
        // would then fail this CREATE and the whole startup.
        sqlx::query(
            r#"
            CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_key_unique
            ON jobs (provider, owner, repo, commit_sha, tokei_version)
            WHERE status IN ('queued', 'running')
            "#,
        )
        .execute(&self.pool)
        .await?;
        // Cluster-wide bookkeeping for `run_if_due`, and the growth statistics
        // one process computes and every process serves.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS background_runs (task TEXT PRIMARY KEY, completed_at TIMESTAMPTZ NOT NULL)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS growth_stats_snapshot (id SMALLINT PRIMARY KEY, body JSONB NOT NULL, computed_at TIMESTAMPTZ NOT NULL)",
        )
        .execute(&self.pool)
        .await?;
        // Last submitted `<lastmod>` per core-sitemap URL for incremental IndexNow runs.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS indexnow_sitemap_state (id SMALLINT PRIMARY KEY, lastmods JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL)",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_sloc_live_latest_cover ON sloc_snapshots(provider,owner,repo,snapshot_date DESC) INCLUDE(commit_sha) WHERE superseded_at IS NULL")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_reports_canonical_latest_cover ON reports(provider,owner,repo,created_at DESC) INCLUDE(source,commit_sha,top_language,total_code,total_lines) WHERE options_canonical")
            .execute(&self.pool).await?;
        // The two halves of `eligible_reports!`, each carrying every column
        // those queries read so both answer with index-only scans. Without the
        // columns the planner probed the sampler half through
        // idx_reports_canonical_latest_cover instead, filtering a repository's
        // whole history (about 20 rows) per probe.
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_reports_public_latest ON reports(provider,owner,repo,created_at DESC) INCLUDE(id,top_language,primary_language,total_code,total_lines,total_files,stars,access_count,last_accessed_at) WHERE options_canonical AND source <> 'sloc_backfill'")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_reports_sampler_commit ON reports(provider,owner,repo,commit_sha) INCLUDE(id,created_at,top_language,primary_language,total_code,total_lines,total_files,stars,access_count,last_accessed_at) WHERE options_canonical AND source = 'sloc_backfill'")
            .execute(&self.pool).await?;
        // `live_snapshots` holds one row per repository. Per-column statistics
        // put that at 19k for 12k repositories, enough for the planner to
        // prefer scanning the whole sampler index (240k rows) over probing it
        // once per repository; the multi-column count corrects the estimate.
        sqlx::query("CREATE STATISTICS IF NOT EXISTS sloc_snapshots_repo_ndistinct (ndistinct) ON provider, owner, repo FROM sloc_snapshots")
            .execute(&self.pool).await?;
        // `live_snapshots` is an index-only scan of the live snapshots, which
        // falls back to the heap on pages the visibility map has not marked
        // all-visible. At the default 20% threshold the table went a week
        // between vacuums with two thirds of its pages unmarked (98k of the
        // 166k live rows read from the heap, November 2026). The table is
        // small, so vacuuming it often is cheap.
        sqlx::query("ALTER TABLE sloc_snapshots SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_insert_scale_factor = 0.02)")
            .execute(&self.pool).await?;
        crate::edge_cache::migrate(&self.pool).await?;
        Ok(())
    }

    /// Runs `pass` at most once per `every` across every API process sharing
    /// this database, and returns whether it ran. Callers check about every
    /// [`BACKGROUND_CHECK_EVERY`]. It skips while another
    /// process holds `task`'s lock and while the last completed run is younger
    /// than `every`; a failed pass is not recorded, so the next check retries.
    ///
    /// Both nodes used to run every background pass on their own schedules, so
    /// the full-table statistics scan and each daily GitHub sweep ran twice, and
    /// a restart re-ran passes regardless of when they last finished.
    ///
    /// The lock is session-level on a connection detached from the pool: a long
    /// pass keeps no transaction open, and a crash or panic ends the session,
    /// which releases the lock.
    pub async fn run_if_due<Fut>(
        &self,
        task: &str,
        every: std::time::Duration,
        pass: impl FnOnce() -> Fut,
    ) -> anyhow::Result<bool>
    where
        Fut: std::future::Future<Output = anyhow::Result<()>>,
    {
        let mut lock = self.pool.acquire().await?.detach();
        let locked: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock(hashtext($1))")
            .bind(task)
            .fetch_one(&mut lock)
            .await?;
        if !locked {
            return Ok(false);
        }
        let due: bool = sqlx::query_scalar(
            "SELECT NOT EXISTS (SELECT 1 FROM background_runs WHERE task = $1 AND completed_at > $2)",
        )
        .bind(task)
        .bind(Utc::now() - Duration::from_std(every)?)
        .fetch_one(&mut lock)
        .await?;
        if due {
            pass().await?;
            sqlx::query(
                "INSERT INTO background_runs (task, completed_at) VALUES ($1, $2) \
                 ON CONFLICT (task) DO UPDATE SET completed_at = EXCLUDED.completed_at",
            )
            .bind(task)
            .bind(Utc::now())
            .execute(&mut lock)
            .await?;
        }
        // Ending the session releases the lock.
        let _ = lock.close().await;
        Ok(due)
    }

    /// Stores the growth statistics for every process to serve (see
    /// `run_if_due`): the aggregates scan every report, so one process computes
    /// them per interval and the others load this copy.
    pub async fn save_growth_stats(&self, stats: &GrowthStats) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO growth_stats_snapshot (id, body, computed_at) VALUES (1, $1, $2) \
             ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body, computed_at = EXCLUDED.computed_at",
        )
        .bind(sqlx::types::Json(stats))
        .bind(Utc::now())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn stored_growth_stats(&self) -> anyhow::Result<Option<GrowthStats>> {
        let row: Option<(sqlx::types::Json<GrowthStats>,)> =
            sqlx::query_as("SELECT body FROM growth_stats_snapshot WHERE id = 1")
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(stats,)| stats.0))
    }

    pub async fn indexnow_sitemap_lastmods(
        &self,
    ) -> anyhow::Result<std::collections::BTreeMap<String, String>> {
        let row: Option<(sqlx::types::Json<std::collections::BTreeMap<String, String>>,)> =
            sqlx::query_as("SELECT lastmods FROM indexnow_sitemap_state WHERE id = 1")
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(map,)| map.0).unwrap_or_default())
    }

    pub async fn save_indexnow_sitemap_lastmods(
        &self,
        lastmods: &std::collections::BTreeMap<String, String>,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO indexnow_sitemap_state (id, lastmods, updated_at) VALUES (1, $1, $2) \
             ON CONFLICT (id) DO UPDATE SET lastmods = EXCLUDED.lastmods, updated_at = EXCLUDED.updated_at",
        )
        .bind(sqlx::types::Json(lastmods))
        .bind(Utc::now())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Adds the materialized statistics columns, the trigger that keeps them in
    /// sync with `body`, and backfills historical rows in bounded batches.
    ///
    /// Why a trigger instead of computing the values in `save_report`: deploys are
    /// not instantaneous, so for a while an old binary keeps writing rows with an
    /// `INSERT ... ON CONFLICT DO UPDATE` that knows nothing about these columns.
    /// Deriving them in the database makes the columns a pure function of `body`
    /// for *every* writer, which is what lets `ORDER BY total_lines DESC` stay
    /// exactly equivalent to the `(body->'total'->>'lines')::bigint` expression it
    /// replaces. A `STORED GENERATED` column would give the same guarantee, but
    /// adding one rewrites the whole table under an ACCESS EXCLUSIVE lock, and the
    /// production table's bodies are large enough that that is a real stall.
    ///
    /// The trigger is `UPDATE OF body`, not plain `UPDATE`, so the hourly
    /// access-count touch on the hot read path does not detoast the body.
    ///
    /// `options_canonical` rides the same trigger for the same reasons (pure
    /// function of `body` for every writer): it is the boolean behind
    /// [`canonical_options_sql!`], computed as strict jsonb equality of
    /// `body->'analysisOptions'` against the canonical options JSON. Strict
    /// equality is the right comparison because anything other than the exact
    /// canonical value set is a different measurement: a *partial* options
    /// object was written by the pre-toggle analyzer, which counted docs,
    /// tests and generated files, and the legacy NULL shape (rows predating
    /// option tracking) is the all-inclusive set in everything but spelling.
    /// Both therefore land on `false`, which is the `COALESCE`'s doing:
    /// `NULL = jsonb` is SQL NULL, and a NULL guard would behave identically
    /// in a `WHERE` clause, but an explicit `false` keeps the column honest
    /// for ad-hoc inspection. (Since the 2026-11 unification a *request* that
    /// omits the toggles deserializes to the canonical set — that path stores
    /// complete options and stays canonical; the strict comparison above only
    /// ever sees complete JSON.) This trigger is the real guard that keeps
    /// pre-toggle all-inclusive rows out of the canonical SEO selection, even
    /// though the read projection echoes them with the canonical spelling.
    async fn migrate_report_stat_columns(&self) -> anyhow::Result<()> {
        // Nullable, no default: a metadata-only change, no table rewrite.
        // `stars` and `primary_language` are the 2026-11-24 popularity columns:
        // the GitHub star count observed at analysis time, and the report's
        // largest programming language. Both rank public collections (stars
        // for /popular, the language for the per-language leaderboards), so
        // they are materialized rather than detoasted per request. NULL means
        // unknown: a report stored without a star count, or one with no
        // programming language at all.
        sqlx::query(
            r#"
            ALTER TABLE reports
                ADD COLUMN IF NOT EXISTS total_lines BIGINT,
                ADD COLUMN IF NOT EXISTS total_code BIGINT,
                ADD COLUMN IF NOT EXISTS total_files BIGINT,
                ADD COLUMN IF NOT EXISTS language_count INT,
                ADD COLUMN IF NOT EXISTS top_language TEXT,
                ADD COLUMN IF NOT EXISTS options_canonical BOOLEAN,
                ADD COLUMN IF NOT EXISTS stars BIGINT,
                ADD COLUMN IF NOT EXISTS primary_language TEXT
            "#,
        )
        .execute(&self.pool)
        .await?;

        // The `{}` placeholder splices in the canonical JSON serialized from
        // the Rust type (see `canonical_options_json`) rather than a
        // hand-written literal, so the trigger can never drift from
        // `AnalysisOptions::canonical`. The rest of the body contains no
        // braces of its own (plain plpgsql), so the placeholder is the only
        // one format! sees.
        let trigger_body = format!(
            r#"
            CREATE OR REPLACE FUNCTION reports_materialize_stats() RETURNS trigger AS $$
            BEGIN
                NEW.total_lines := COALESCE((NEW.body->'total'->>'lines')::bigint, 0);
                NEW.total_code := COALESCE((NEW.body->'total'->>'code')::bigint, 0);
                NEW.total_files := COALESCE((NEW.body->'total'->>'files')::bigint, 0);
                NEW.language_count := COALESCE(jsonb_array_length(NEW.body->'languages'), 0);
                NEW.top_language := NEW.body->'languages'->0->>'name';
                NEW.options_canonical := COALESCE(
                    (NEW.body->'analysisOptions') = '{canonical}'::jsonb,
                    false
                );
                NEW.stars := {stars};
                NEW.primary_language := {primary};
                RETURN NEW;
            END;
            $$ LANGUAGE plpgsql
            "#,
            canonical = canonical_options_json(),
            stars = stars_sql("NEW.body"),
            primary = primary_language_sql("NEW.body")
        );
        sqlx::query(&trigger_body).execute(&self.pool).await?;

        sqlx::query("DROP TRIGGER IF EXISTS reports_materialize_stats ON reports")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            r#"
            CREATE TRIGGER reports_materialize_stats
            BEFORE INSERT OR UPDATE OF body ON reports
            FOR EACH ROW EXECUTE FUNCTION reports_materialize_stats()
            "#,
        )
        .execute(&self.pool)
        .await?;

        self.backfill_report_stats().await?;
        self.backfill_options_canonical().await?;
        self.backfill_popularity_columns().await?;

        // The SEO-latest lookup matches the key case-insensitively (GitHub
        // treats slug casing as the same repository) and only over canonical
        // rows, so this partial expression index is exactly its access path:
        // one candidate row per case-variant slug, no body detoast, no filter
        // left to apply afterwards. Plain, not CONCURRENTLY, for the same
        // reasons as `idx_reports_total_lines` above.
        sqlx::query(
            r#"
            CREATE INDEX IF NOT EXISTS idx_reports_canonical_ci_latest
            ON reports (provider, lower(owner), lower(repo), created_at DESC)
            WHERE options_canonical
            "#,
        )
        .execute(&self.pool)
        .await?;
        // The rename pass matches every row (not just canonical ones) by
        // case-insensitive slug: 150 ms per lookup as a filtered full index
        // scan, 0.1 ms with this.
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_reports_provider_ci ON reports (provider, lower(owner), lower(repo))",
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Fills `options_canonical` for rows that predate the column, one bounded
    /// batch per statement, same shape (and same locking rationale) as
    /// [`Store::backfill_report_stats`].
    async fn backfill_options_canonical(&self) -> anyhow::Result<u64> {
        const BATCH: i64 = 1_000;
        const MAX_BATCHES: usize = 10_000;

        let mut total = 0_u64;
        for _ in 0..MAX_BATCHES {
            let affected = sqlx::query(
                r#"
                UPDATE reports
                SET options_canonical = COALESCE(
                    (body->'analysisOptions') = $1::jsonb,
                    false
                )
                WHERE id IN (
                    SELECT id FROM reports WHERE options_canonical IS NULL LIMIT $2
                )
                "#,
            )
            .bind(canonical_options_json())
            .bind(BATCH)
            .execute(&self.pool)
            .await?
            .rows_affected();

            total += affected;
            if affected == 0 {
                return Ok(total);
            }
        }

        tracing::warn!(
            backfilled = total,
            "options_canonical backfill hit its batch cap; the next migrate() will resume it"
        );
        Ok(total)
    }

    /// Fills `stars` and `primary_language` for canonical rows the trigger
    /// never filled: those that predate the columns, and those an older
    /// binary wrote while a deploy was in flight.
    ///
    /// Only rows where a column is still NULL are visited, which keeps the
    /// pass short enough to run at every startup. Since v0.7.48 the trigger
    /// fills both for every row written, so what is left is about 2% of the
    /// canonical rows on the production corpus; visiting all of them instead
    /// took 256 batches and 345 s on every deploy.
    ///
    /// Only canonical rows can matter: every other row can never stand as its
    /// repository's public report, so its copy of these columns is never read.
    ///
    /// A NULL is not proof that a row was never visited: both columns
    /// legitimately stay NULL (a report stored without a star count, or one
    /// with no programming language), so such a row is selected again each
    /// time. The walk is keyset-paginated on `id` and the cursor advances past
    /// every selected row whether or not its values changed, so it always
    /// ends. Neither trigger fires: this statement does not touch `body`, and
    /// the cache-purge trigger watches identity columns only.
    async fn backfill_popularity_columns(&self) -> anyhow::Result<u64> {
        const BATCH: i64 = 1_000;

        let mut cursor = String::new();
        let mut total = 0_u64;
        loop {
            let sql = format!(
                r#"
                UPDATE reports
                SET stars = {stars},
                    primary_language = {primary}
                WHERE id IN (
                    SELECT id FROM reports
                    WHERE options_canonical
                      AND (stars IS NULL OR primary_language IS NULL)
                      AND id > $1
                    ORDER BY id
                    LIMIT $2
                )
                RETURNING id
                "#,
                stars = stars_sql("body"),
                primary = primary_language_sql("body")
            );
            let rows = sqlx::query(&sql)
                .bind(&cursor)
                .bind(BATCH)
                .fetch_all(&self.pool)
                .await?;
            if rows.is_empty() {
                return Ok(total);
            }
            total += rows.len() as u64;
            // Every selected row is returned, but `RETURNING` follows the
            // statement's own row order, not the selection's `ORDER BY id`: a
            // row that stays NULL must not be selected again by the next batch
            // because it happened to come back last, so the cursor is the
            // largest id of the batch.
            cursor = rows
                .iter()
                .map(|row| row.try_get::<String, _>("id"))
                .collect::<Result<Vec<_>, sqlx::Error>>()?
                .into_iter()
                .max()
                .unwrap_or_default();
        }
    }

    /// Fills the materialized columns for rows that predate them, one bounded
    /// batch per statement. A single table-wide UPDATE would hold row locks over
    /// the entire table for the duration, which on the production database is a
    /// stall; this keeps each statement short and lets other writers interleave.
    async fn backfill_report_stats(&self) -> anyhow::Result<u64> {
        const BATCH: i64 = 1_000;
        // 10k batches * 1k rows caps a runaway loop far above any plausible table
        // size (the cleanup task holds `reports` to REPORT_MAX_ROWS).
        const MAX_BATCHES: usize = 10_000;

        let mut total = 0_u64;
        for _ in 0..MAX_BATCHES {
            let affected = sqlx::query(
                r#"
                UPDATE reports
                SET total_lines = COALESCE((body->'total'->>'lines')::bigint, 0),
                    total_code = COALESCE((body->'total'->>'code')::bigint, 0),
                    total_files = COALESCE((body->'total'->>'files')::bigint, 0),
                    language_count = COALESCE(jsonb_array_length(body->'languages'), 0),
                    top_language = body->'languages'->0->>'name'
                WHERE id IN (
                    SELECT id FROM reports WHERE total_lines IS NULL LIMIT $1
                )
                "#,
            )
            .bind(BATCH)
            .execute(&self.pool)
            .await?
            .rows_affected();

            total += affected;
            if affected == 0 {
                return Ok(total);
            }
        }

        tracing::warn!(
            backfilled = total,
            "report stat backfill hit its batch cap; the next migrate() will resume it"
        );
        Ok(total)
    }

    /// Creates the per-report language rollup, the trigger that keeps it in sync,
    /// and backfills it in bounded batches.
    ///
    /// `growth_languages` and `growth_totals` used to `jsonb_array_elements` the
    /// whole `reports` table -- roughly 30 rows of expansion per report, twice per
    /// stats refresh -- to answer questions a narrow summary table answers with an
    /// index scan.
    ///
    /// Sync lives in a trigger rather than in `save_report` for two reasons.
    /// `save_report` is a single `INSERT ... ON CONFLICT DO UPDATE`, and moving it
    /// into a transaction to keep a second table in step is exactly the kind of
    /// write-path complexity worth avoiding. More importantly, `save_report`'s
    /// upsert sets `id = EXCLUDED.id`, so re-analysing a repository can *change the
    /// primary key of an existing row*; the trigger deletes by both the old and the
    /// new id, which keeps stale rows from surviving that rename no matter how the
    /// FK's ON UPDATE CASCADE and this trigger are ordered.
    async fn migrate_report_languages(&self) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS report_languages (
                report_id TEXT NOT NULL REFERENCES reports(id) ON UPDATE CASCADE ON DELETE CASCADE,
                language TEXT NOT NULL,
                code BIGINT NOT NULL DEFAULT 0,
                lines BIGINT NOT NULL DEFAULT 0,
                PRIMARY KEY (report_id, language)
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_report_languages_language ON report_languages (language)",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE OR REPLACE FUNCTION reports_sync_languages() RETURNS trigger AS $$
            BEGIN
                IF TG_OP = 'UPDATE' THEN
                    DELETE FROM report_languages WHERE report_id IN (OLD.id, NEW.id);
                ELSE
                    DELETE FROM report_languages WHERE report_id = NEW.id;
                END IF;

                INSERT INTO report_languages (report_id, language, code, lines)
                SELECT
                    NEW.id,
                    entry->>'name',
                    COALESCE(SUM((entry->'stats'->>'code')::bigint), 0),
                    COALESCE(SUM((entry->'stats'->>'lines')::bigint), 0)
                FROM jsonb_array_elements(COALESCE(NEW.body->'languages', '[]'::jsonb)) AS t(entry)
                WHERE entry->>'name' IS NOT NULL
                GROUP BY entry->>'name';

                RETURN NULL;
            END;
            $$ LANGUAGE plpgsql
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("DROP TRIGGER IF EXISTS reports_sync_languages ON reports")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            r#"
            CREATE TRIGGER reports_sync_languages
            AFTER INSERT OR UPDATE OF body ON reports
            FOR EACH ROW EXECUTE FUNCTION reports_sync_languages()
            "#,
        )
        .execute(&self.pool)
        .await?;

        self.backfill_report_languages().await?;
        Ok(())
    }

    /// Star history is GitHub-only (GitLab has no public per-star timestamp
    /// API), tracked only for repositories someone has actually asked to see a
    /// chart for — `star_watch` is that opt-in list, populated the first time
    /// `star_history()` is called for a given repo. `star_snapshots` then
    /// accumulates one row per watched repo per day via a background task
    /// (see `spawn_star_snapshot_task` in main.rs); a UNIQUE(provider, owner,
    /// repo, date) lets that task upsert idempotently no matter how many times
    /// it runs in a day.
    async fn migrate_star_history(&self) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS star_watch (
                provider TEXT NOT NULL,
                owner TEXT NOT NULL,
                repo TEXT NOT NULL,
                first_watched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                PRIMARY KEY (provider, owner, repo)
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS star_snapshots (
                provider TEXT NOT NULL,
                owner TEXT NOT NULL,
                repo TEXT NOT NULL,
                snapshot_date DATE NOT NULL,
                star_count BIGINT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                CONSTRAINT star_snapshots_count_nonnegative CHECK (star_count >= 0),
                UNIQUE(provider, owner, repo, snapshot_date)
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        // The UNIQUE constraint's index already covers (provider, owner, repo,
        // snapshot_date); this duplicate only doubled the write cost.
        sqlx::query("DROP INDEX IF EXISTS idx_star_snapshots_lookup")
            .execute(&self.pool)
            .await?;
        // Rename folding matches slugs case-insensitively; without this the
        // startup pass seq-scanned the table once per recorded redirect.
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_star_snapshots_ci ON star_snapshots (provider, lower(owner), lower(repo))",
        )
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    /// Adds a repo to the watch list if it isn't already on it. Returns
    /// whether this call was the one that started watching it, so the caller
    /// can decide whether a one-time historical backfill is needed.
    pub async fn watch_repo_for_stars(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<bool> {
        let result = sqlx::query(
            r#"
            INSERT INTO star_watch (provider, owner, repo)
            VALUES ($1, $2, $3)
            ON CONFLICT (provider, owner, repo) DO NOTHING
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .execute(&self.pool)
        .await?;

        Ok(result.rows_affected() > 0)
    }

    /// Watched repos with no snapshot on `date` yet, for the daily snapshot
    /// task to iterate: a restart, or the other node, that already covered a
    /// repo today costs no second GitHub call for it.
    pub async fn watched_star_repos(
        &self,
        date: NaiveDate,
    ) -> anyhow::Result<Vec<(RepositoryProvider, String, String)>> {
        let rows = sqlx::query(
            r#"
            SELECT provider, owner, repo FROM star_watch w
            WHERE NOT EXISTS (
                SELECT 1 FROM star_snapshots s
                WHERE s.provider = w.provider AND s.owner = w.owner
                AND s.repo = w.repo AND s.snapshot_date = $1
            )
            "#,
        )
        .bind(date)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                let provider: String = row.try_get("provider")?;
                let owner: String = row.try_get("owner")?;
                let repo: String = row.try_get("repo")?;
                let provider = provider_from_str(&provider)
                    .ok_or_else(|| anyhow::anyhow!("unknown provider {provider}"))?;
                Ok((provider, owner, repo))
            })
            .collect()
    }

    /// Inserts or replaces today's (or a backfilled day's) star count for a
    /// repo. `ON CONFLICT ... DO UPDATE` rather than `DO NOTHING` so a repeat
    /// snapshot the same day corrects an earlier bad read instead of freezing
    /// on it, and so a backfill re-run recovers cleanly from a partial prior
    /// attempt.
    pub async fn record_star_snapshot(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
        date: NaiveDate,
        star_count: i64,
    ) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            INSERT INTO star_snapshots (provider, owner, repo, snapshot_date, star_count)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (provider, owner, repo, snapshot_date)
            DO UPDATE SET star_count = EXCLUDED.star_count
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .bind(date)
        .bind(star_count)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    /// The full recorded history for a repo, oldest first — whatever mix of
    /// backfilled and daily-snapshot rows exists. Empty for a repo nobody has
    /// ever asked to watch yet.
    pub async fn star_history(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<Vec<(NaiveDate, i64)>> {
        let rows = sqlx::query(
            r#"
            SELECT snapshot_date, star_count
            FROM star_snapshots
            WHERE provider = $1 AND owner = $2 AND repo = $3
            ORDER BY snapshot_date ASC
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                let date: NaiveDate = row.try_get("snapshot_date")?;
                let count: i64 = row.try_get("star_count")?;
                Ok((date, count))
            })
            .collect()
    }

    async fn migrate_sloc_history(&self) -> anyhow::Result<()> {
        // Reuses `star_watch` as the "this repo's history was requested"
        // trigger instead of a second watch table — both the star and SLOC
        // backfills key off the same first-view signal.
        sqlx::query(
            "ALTER TABLE star_watch ADD COLUMN IF NOT EXISTS sloc_backfill_started_at TIMESTAMPTZ",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("ALTER TABLE star_watch ADD COLUMN IF NOT EXISTS sloc_backfill_completed_at TIMESTAMPTZ")
            .execute(&self.pool)
            .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS sloc_snapshots (
                provider TEXT NOT NULL,
                owner TEXT NOT NULL,
                repo TEXT NOT NULL,
                snapshot_date DATE NOT NULL,
                total_lines BIGINT NOT NULL,
                commit_sha TEXT NOT NULL,
                languages TEXT,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                CONSTRAINT sloc_snapshots_lines_nonnegative CHECK (total_lines >= 0),
                UNIQUE(provider, owner, repo, snapshot_date)
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        // `source` distinguishes first-view backfill samples from forward
        // (keep-fresh) samples; `superseded_at` is the compaction task's
        // soft delete — aged points that no longer earn their keep in the
        // rendered curve are hidden, never destroyed, and any re-record of
        // the same date revives the row.
        sqlx::query("ALTER TABLE sloc_snapshots ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'backfill'")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "ALTER TABLE sloc_snapshots ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ",
        )
        .execute(&self.pool)
        .await?;

        // `languages` is the sampled analysis's per-language code-line counts
        // as a JSON object (see `repo_history::sloc_sample_languages`),
        // nullable so rows written before this column and writers that never
        // saw a language breakdown stay valid; readers treat NULL as "use the
        // current breakdown" (see `repo_history::SlocHistoryPoint`).
        sqlx::query("ALTER TABLE sloc_snapshots ADD COLUMN IF NOT EXISTS languages TEXT")
            .execute(&self.pool)
            .await?;

        // Same as star_snapshots: the UNIQUE index already serves lookups, and
        // case-insensitive slug matching needs its own expression index.
        sqlx::query("DROP INDEX IF EXISTS idx_sloc_snapshots_lookup")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_sloc_snapshots_ci ON sloc_snapshots (provider, lower(owner), lower(repo))",
        )
        .execute(&self.pool)
        .await?;

        // Mirrors the sloc_backfill_* pair above: a repo's real star history
        // (Phase 2) can only be backfilled once a caller proves ownership via
        // a token with write access, so it gets its own started/completed
        // markers on the same star_watch row.
        sqlx::query(
            "ALTER TABLE star_watch ADD COLUMN IF NOT EXISTS star_backfill_started_at TIMESTAMPTZ",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("ALTER TABLE star_watch ADD COLUMN IF NOT EXISTS star_backfill_completed_at TIMESTAMPTZ")
            .execute(&self.pool)
            .await?;

        // The suspect-point re-sampler's cooldown marker (see
        // `start_sloc_resample_if_needed`): a repo's implausible dips are
        // re-analyzed at most once per 24h, and the marker lives here — next
        // to the other per-repo history state — rather than in process memory
        // so multiple replicas respect the same cooldown.
        sqlx::query(
            "ALTER TABLE star_watch ADD COLUMN IF NOT EXISTS sloc_resample_started_at TIMESTAMPTZ",
        )
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    async fn migrate_repository_refs(&self) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS repository_refs (
                provider TEXT NOT NULL,
                owner TEXT NOT NULL,
                repo TEXT NOT NULL,
                ref_name TEXT NOT NULL,
                commit_sha TEXT NOT NULL,
                resolved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                PRIMARY KEY (provider, owner, repo, ref_name)
            )
        "#,
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// A successful provider resolution is an observation, not a new analysis.
    /// Keep aliases separately so sharing a cached commit never rewrites its report.
    pub async fn record_repository_ref(
        &self,
        reference: &crate::models::RepoRef,
    ) -> anyhow::Result<()> {
        // A full immutable SHA resolves itself; history sampling needs no alias rows.
        if reference
            .ref_name
            .eq_ignore_ascii_case(&reference.commit_sha)
        {
            return Ok(());
        }
        sqlx::query(
            r#"
            INSERT INTO repository_refs (provider, owner, repo, ref_name, commit_sha)
            VALUES ($1, lower($2), lower($3), $4, $5)
            ON CONFLICT (provider, owner, repo, ref_name) DO UPDATE
            SET commit_sha = EXCLUDED.commit_sha, resolved_at = NOW()
        "#,
        )
        .bind(provider_to_str(&reference.provider))
        .bind(&reference.owner)
        .bind(&reference.repo)
        .bind(&reference.ref_name)
        .bind(&reference.commit_sha)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The `repo_redirects` table: one row per known slug a repository has
    /// answered under before its current one. Written by rename-follow
    /// (`follow_repo_rename`) whenever a resolution proves the repository now
    /// answers under a different slug, and read by the SEO report/redirect
    /// endpoints so a pre-rename page request still finds its data.
    async fn migrate_repo_redirects(&self) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS repo_redirects (
                provider TEXT NOT NULL,
                old_owner TEXT NOT NULL,
                old_repo TEXT NOT NULL,
                new_owner TEXT NOT NULL,
                new_repo TEXT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                CONSTRAINT repo_redirects_provider_valid CHECK (provider IN ('github', 'gitlab'))
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        // First-write-wins per old slug: a redirect, once recorded, is never
        // rewritten by a later fold (a repo renamed *again* records its own
        // row under the intermediate slug, and readers follow the chain).
        // `ADD CONSTRAINT` has no `IF NOT EXISTS`, so idempotency goes through
        // the same catalog check every constraint migration above uses.
        sqlx::query(
            r#"
            DO $$
            BEGIN
                IF NOT EXISTS (
                    SELECT 1
                    FROM pg_constraint
                    WHERE conname = 'repo_redirects_old_key_unique'
                    AND connamespace = current_schema()::regnamespace
                ) THEN
                    ALTER TABLE repo_redirects
                    ADD CONSTRAINT repo_redirects_old_key_unique UNIQUE (provider, old_owner, old_repo);
                END IF;
            END $$;
            "#,
        )
        .execute(&self.pool)
        .await?;

        // Lookups are case-insensitive like every other slug path in the
        // service (GitHub treats slug casing as the same repository), so the
        // index has to be on the folded key or every lookup degrades to a
        // scan of the table.
        sqlx::query(
            r#"
            CREATE INDEX IF NOT EXISTS idx_repo_redirects_lookup
            ON repo_redirects (provider, lower(old_owner), lower(old_repo))
            "#,
        )
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    /// Folds everything stored under `old` into `new` when a resolution proves
    /// the repository now answers under a different slug (rename or transfer),
    /// and records the redirect. One transaction, idempotent: after a
    /// successful fold the old key holds nothing canonical, so a repeat call
    /// only re-asserts the redirect row.
    ///
    /// **Merge semantics — nothing is dropped:**
    ///
    /// * `reports`: only canonical-options rows move (`options_canonical`),
    ///   because they are the rows the public surfaces publish; custom-options
    ///   analyses of the old slug stay where they were, still served by the
    ///   interactive paths under that slug. A moving row whose
    ///   (commit_sha, tokei_version) already exists under the new key is the
    ///   same analysis of the same commit as the surviving row, so the
    ///   duplicate is deleted rather than left publishing a second canonical
    ///   report from the old slug; which row stands as latest is decided at
    ///   read time by the usual eligibility rule (canonical options,
    ///   `created_at DESC`), never here. A moved row's primary key `id` is
    ///   deliberately kept: it is the handle every `/api/reports/{id}` link in
    ///   the wild holds, and the next re-analysis of the repo upserts the
    ///   natural id anyway.
    /// * `sloc_snapshots` / `star_snapshots`: every point moves; a same-date
    ///   collision keeps the later-written sample (two histories sampling the
    ///   same repository on the same day agree to within a resample, and a
    ///   later write is a later correction — the same rule
    ///   `record_star_snapshot` applies to repeat snapshots).
    /// * `star_watch`: the per-repo history state merges by keeping the
    ///   earliest of each started/completed marker (`LEAST` skips NULLs), so a
    ///   backfill already done under either slug stays done.
    ///
    /// The old key is matched case-insensitively — a request spelled
    /// `Facebook/React` renames the same stored `facebook/react` rows — and
    /// the redirect row is recorded under the stored casing when any exists,
    /// so the table stays anchored to how the data was actually filed.
    pub async fn follow_repo_rename(
        &self,
        provider: RepositoryProvider,
        old_owner: &str,
        old_repo: &str,
        new_owner: &str,
        new_repo: &str,
    ) -> anyhow::Result<u64> {
        // A casing-only difference is adoption, not a rename; the resolution
        // path already folded it. Guarding here keeps a malformed pair from
        // "moving" a key onto itself.
        if old_owner.eq_ignore_ascii_case(new_owner) && old_repo.eq_ignore_ascii_case(new_repo) {
            return Ok(0);
        }

        let mut tx = self.pool.begin().await?;

        // The stored spelling of the old key, when anything is filed under it.
        // Writers file under the API's canonical casing, so every table that
        // holds the key agrees on it; were they ever to disagree, any choice
        // converges on the next fold (the winner re-files the rest CI).
        let stored_casing = sqlx::query(
            r#"
            SELECT owner AS owner, repo AS repo FROM reports
            WHERE provider = $1 AND lower(owner) = lower($2) AND lower(repo) = lower($3)
            UNION
            SELECT owner, repo FROM star_watch
            WHERE provider = $1 AND lower(owner) = lower($2) AND lower(repo) = lower($3)
            UNION
            SELECT owner, repo FROM sloc_snapshots
            WHERE provider = $1 AND lower(owner) = lower($2) AND lower(repo) = lower($3)
            LIMIT 1
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(old_owner)
        .bind(old_repo)
        .fetch_optional(&mut *tx)
        .await?;
        let (old_owner, old_repo) = match stored_casing {
            Some(ref row) => (
                row.try_get::<String, _>("owner")?,
                row.try_get::<String, _>("repo")?,
            ),
            None => (old_owner.to_string(), old_repo.to_string()),
        };

        sqlx::query(
            r#"
            INSERT INTO repo_redirects (provider, old_owner, old_repo, new_owner, new_repo)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (provider, old_owner, old_repo) DO NOTHING
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(&old_owner)
        .bind(&old_repo)
        .bind(new_owner)
        .bind(new_repo)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            r#"
            INSERT INTO repository_refs (provider, owner, repo, ref_name, commit_sha, resolved_at)
            SELECT provider, lower($4), lower($5), ref_name, commit_sha, resolved_at
            FROM repository_refs WHERE provider = $1 AND owner = lower($2) AND repo = lower($3)
            ON CONFLICT (provider, owner, repo, ref_name) DO UPDATE
            SET commit_sha = EXCLUDED.commit_sha, resolved_at = EXCLUDED.resolved_at
            WHERE EXCLUDED.resolved_at > repository_refs.resolved_at
        "#,
        )
        .bind(provider_to_str(&provider))
        .bind(&old_owner)
        .bind(&old_repo)
        .bind(new_owner)
        .bind(new_repo)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM repository_refs WHERE provider = $1 AND owner = lower($2) AND repo = lower($3)")
            .bind(provider_to_str(&provider)).bind(&old_owner).bind(&old_repo)
            .execute(&mut *tx).await?;

        // 1. Canonical report rows move; their body's repository identity moves
        // with them so `/api/reports/{id}` cannot keep naming a slug the row is
        // no longer filed under. Identity strings only — every number and the
        // citation prose stay exactly as the analyzer wrote them.
        //
        // A moving row whose (commit_sha, analysis key) already exists under
        // the new key cannot move (the table's uniqueness says so, and the
        // surviving row is the *same analysis of the same commit*), and it
        // cannot stay either: a canonical row left under the old slug would
        // keep publishing a second, identical report from the page that is
        // supposed to be redirecting. So the duplicate is deleted — the one
        // thing its deletion loses is the row's opaque `id`, and report ids
        // are internal handles (the public URL is the repository page), while
        // keeping it would lose the fold's entire point.
        let moved_reports = sqlx::query(
            r#"
            UPDATE reports SET
                owner = $4,
                repo = $5,
                body = jsonb_set(
                    jsonb_set(
                        jsonb_set(body, '{repository,owner}', to_jsonb($4::text)),
                        '{repository,name}', to_jsonb($5::text)),
                    '{repository,htmlUrl}', to_jsonb($6::text))
            WHERE id IN (
                SELECT move.id
                FROM reports move
                WHERE move.provider = $1
                  AND lower(move.owner) = lower($2) AND lower(move.repo) = lower($3)
                  AND move.options_canonical
                  AND NOT EXISTS (
                      SELECT 1 FROM reports kept
                      WHERE kept.provider = $1
                        AND lower(kept.owner) = lower($4) AND lower(kept.repo) = lower($5)
                        AND kept.commit_sha = move.commit_sha
                        AND kept.tokei_version = move.tokei_version
                  )
            )
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(&old_owner)
        .bind(&old_repo)
        .bind(new_owner)
        .bind(new_repo)
        .bind(crate::seo::repository_html_url(
            provider, new_owner, new_repo,
        ))
        .execute(&mut *tx)
        .await?
        .rows_affected();

        let deduped_reports = sqlx::query(
            r#"
            DELETE FROM reports move
            WHERE move.provider = $1
              AND lower(move.owner) = lower($2) AND lower(move.repo) = lower($3)
              AND move.options_canonical
              AND EXISTS (
                  SELECT 1 FROM reports kept
                  WHERE kept.provider = $1
                    AND lower(kept.owner) = lower($4) AND lower(kept.repo) = lower($5)
                    AND kept.commit_sha = move.commit_sha
                    AND kept.tokei_version = move.tokei_version
                    AND kept.id <> move.id
              )
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(&old_owner)
        .bind(&old_repo)
        .bind(new_owner)
        .bind(new_repo)
        .execute(&mut *tx)
        .await?
        .rows_affected();

        // 2. SLOC history points fold under the new key, same-date collisions
        // keeping the later-written sample.
        let moved_sloc = sqlx::query(
            r#"
            INSERT INTO sloc_snapshots
                (provider, owner, repo, snapshot_date, total_lines, commit_sha, created_at, source, superseded_at, languages)
            SELECT provider, $4, $5, snapshot_date, total_lines, commit_sha, created_at, source, superseded_at, languages
            FROM sloc_snapshots
            WHERE provider = $1 AND lower(owner) = lower($2) AND lower(repo) = lower($3)
            ON CONFLICT (provider, owner, repo, snapshot_date) DO UPDATE SET
                total_lines = CASE WHEN EXCLUDED.created_at > sloc_snapshots.created_at
                    THEN EXCLUDED.total_lines ELSE sloc_snapshots.total_lines END,
                commit_sha = CASE WHEN EXCLUDED.created_at > sloc_snapshots.created_at
                    THEN EXCLUDED.commit_sha ELSE sloc_snapshots.commit_sha END,
                source = CASE WHEN EXCLUDED.created_at > sloc_snapshots.created_at
                    THEN EXCLUDED.source ELSE sloc_snapshots.source END,
                superseded_at = CASE WHEN EXCLUDED.created_at > sloc_snapshots.created_at
                    THEN EXCLUDED.superseded_at ELSE sloc_snapshots.superseded_at END,
                languages = CASE WHEN EXCLUDED.created_at > sloc_snapshots.created_at
                    THEN EXCLUDED.languages ELSE sloc_snapshots.languages END,
                created_at = GREATEST(sloc_snapshots.created_at, EXCLUDED.created_at)
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(&old_owner)
        .bind(&old_repo)
        .bind(new_owner)
        .bind(new_repo)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        sqlx::query(
            r#"
            DELETE FROM sloc_snapshots
            WHERE provider = $1 AND lower(owner) = lower($2) AND lower(repo) = lower($3)
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(&old_owner)
        .bind(&old_repo)
        .execute(&mut *tx)
        .await?;

        // 3. Star history points fold the same way.
        let moved_stars = sqlx::query(
            r#"
            INSERT INTO star_snapshots (provider, owner, repo, snapshot_date, star_count, created_at)
            SELECT provider, $4, $5, snapshot_date, star_count, created_at
            FROM star_snapshots
            WHERE provider = $1 AND lower(owner) = lower($2) AND lower(repo) = lower($3)
            ON CONFLICT (provider, owner, repo, snapshot_date) DO UPDATE SET
                star_count = CASE WHEN EXCLUDED.created_at > star_snapshots.created_at
                    THEN EXCLUDED.star_count ELSE star_snapshots.star_count END,
                created_at = GREATEST(star_snapshots.created_at, EXCLUDED.created_at)
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(&old_owner)
        .bind(&old_repo)
        .bind(new_owner)
        .bind(new_repo)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        sqlx::query(
            r#"
            DELETE FROM star_snapshots
            WHERE provider = $1 AND lower(owner) = lower($2) AND lower(repo) = lower($3)
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(&old_owner)
        .bind(&old_repo)
        .execute(&mut *tx)
        .await?;

        // 4. Watch state: keep the new-key row, carrying over the earliest of
        // each marker so a completed backfill under either slug stays
        // completed, then drop the old-key row.
        sqlx::query(
            r#"
            INSERT INTO star_watch
                (provider, owner, repo, first_watched_at,
                 sloc_backfill_started_at, sloc_backfill_completed_at,
                 star_backfill_started_at, star_backfill_completed_at,
                 sloc_resample_started_at)
            SELECT provider, $4, $5, first_watched_at,
                 sloc_backfill_started_at, sloc_backfill_completed_at,
                 star_backfill_started_at, star_backfill_completed_at,
                 sloc_resample_started_at
            FROM star_watch
            WHERE provider = $1 AND lower(owner) = lower($2) AND lower(repo) = lower($3)
            ON CONFLICT (provider, owner, repo) DO UPDATE SET
                first_watched_at = LEAST(star_watch.first_watched_at, EXCLUDED.first_watched_at),
                sloc_backfill_started_at = LEAST(star_watch.sloc_backfill_started_at, EXCLUDED.sloc_backfill_started_at),
                sloc_backfill_completed_at = LEAST(star_watch.sloc_backfill_completed_at, EXCLUDED.sloc_backfill_completed_at),
                star_backfill_started_at = LEAST(star_watch.star_backfill_started_at, EXCLUDED.star_backfill_started_at),
                star_backfill_completed_at = LEAST(star_watch.star_backfill_completed_at, EXCLUDED.star_backfill_completed_at),
                sloc_resample_started_at = LEAST(star_watch.sloc_resample_started_at, EXCLUDED.sloc_resample_started_at)
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(&old_owner)
        .bind(&old_repo)
        .bind(new_owner)
        .bind(new_repo)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"
            DELETE FROM star_watch
            WHERE provider = $1 AND lower(owner) = lower($2) AND lower(repo) = lower($3)
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(&old_owner)
        .bind(&old_repo)
        .execute(&mut *tx)
        .await?;

        // Rebuilt by the next analysis under the new name.
        sqlx::query(
            "DELETE FROM file_snapshots WHERE provider = $1 AND owner = lower($2) AND repo = lower($3)",
        )
        .bind(provider_to_str(&provider))
        .bind(&old_owner)
        .bind(&old_repo)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(moved_reports + deduped_reports + moved_sloc + moved_stars)
    }

    /// The slug a requested repository is filed under today, following the
    /// recorded redirect chain. `None` when no redirect is recorded for the
    /// requested slug; `Some(final slug)` after one or more hops. Hops are
    /// capped so a redirect cycle (corrupt data, not anything GitHub can
    /// produce) answers as the last slug reached instead of looping.
    pub async fn redirect_target(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<Option<(String, String)>> {
        const MAX_HOPS: usize = 5;

        let mut current = (owner.to_string(), repo.to_string());
        let mut hopped = false;
        for _ in 0..MAX_HOPS {
            let Some(next) = sqlx::query(
                r#"
                SELECT new_owner AS new_owner, new_repo AS new_repo
                FROM repo_redirects
                WHERE provider = $1
                  AND lower(old_owner) = lower($2) AND lower(old_repo) = lower($3)
                LIMIT 1
                "#,
            )
            .bind(provider_to_str(&provider))
            .bind(&current.0)
            .bind(&current.1)
            .fetch_optional(&self.pool)
            .await?
            else {
                break;
            };
            current = (
                next.try_get::<String, _>("new_owner")?,
                next.try_get::<String, _>("new_repo")?,
            );
            hopped = true;
        }

        Ok(hopped.then_some(current))
    }

    /// Slug pairs known to name the same repository, folded once at startup so
    /// a deploy heals pre-existing split rows without waiting for someone to
    /// re-request the old slug.
    ///
    /// Detection limits, stated plainly: the store keeps no GitHub repository
    /// id, so split rows cannot be found by identity — only by this curated
    /// list (plus replaying redirects already recorded, which covers anything
    /// a live resolution has already proven). A rename absent from this list
    /// is still followed the first time any analysis resolves the old slug;
    /// this pass merely makes the known, already-split cases immediate.
    ///
    /// (`huanglizhuo/OctoPoint` used to live in the edge function's hardcoded
    /// `LEGACY_REPORT_REDIRECTS`; the backend table now owns that knowledge.)
    pub const SEED_REPO_RENAMES: &[(&str, &str, &str, &str)] = &[
        // (old owner, old repo, new owner, new repo)
        ("facebook", "react", "react", "react"),
        ("huanglizhuo", "OctoPoint", "huanglizhuo", "OctoCounts"),
    ];

    /// The startup rename pass: folds every seed pair, then replays every
    /// recorded redirect (rows may have re-appeared under an old slug — an old
    /// binary or a stale replica writing mid-deploy). Idempotent by
    /// construction: a fold with nothing under the old key is a no-op plus one
    /// redirect upsert. Returns how many rows moved, for the startup log.
    pub async fn migrate_repo_renames(&self) -> anyhow::Result<u64> {
        let mut moved = 0_u64;
        for (old_owner, old_repo, new_owner, new_repo) in Self::SEED_REPO_RENAMES {
            moved += self
                .follow_repo_rename(
                    RepositoryProvider::GitHub,
                    old_owner,
                    old_repo,
                    new_owner,
                    new_repo,
                )
                .await?;
        }

        let recorded = sqlx::query(
            "SELECT provider, old_owner, old_repo, new_owner, new_repo FROM repo_redirects",
        )
        .fetch_all(&self.pool)
        .await?;
        for row in recorded {
            let provider: String = row.try_get("provider")?;
            let Some(provider) = provider_from_str(&provider) else {
                continue;
            };
            let old_owner: String = row.try_get("old_owner")?;
            let old_repo: String = row.try_get("old_repo")?;
            let new_owner: String = row.try_get("new_owner")?;
            let new_repo: String = row.try_get("new_repo")?;
            moved += self
                .follow_repo_rename(provider, &old_owner, &old_repo, &new_owner, &new_repo)
                .await?;
        }
        Ok(moved)
    }

    /// Atomically claims the real star-history backfill for a repo (Phase 2:
    /// only runs once a caller has proven ownership/collaborator access via a
    /// write-capable token) — same claim-by-UPDATE pattern as
    /// `start_sloc_backfill_if_needed`.
    pub async fn start_star_backfill_if_needed(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<bool> {
        let result = sqlx::query(
            r#"
            UPDATE star_watch
            SET star_backfill_started_at = NOW()
            WHERE provider = $1 AND owner = $2 AND repo = $3
              AND star_backfill_completed_at IS NULL
              AND (star_backfill_started_at IS NULL
                   OR star_backfill_started_at < NOW() - make_interval(secs => $4))
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .bind(STAR_BACKFILL_RECLAIM_AFTER_SECONDS as f64)
        .execute(&self.pool)
        .await?;

        Ok(result.rows_affected() > 0)
    }

    pub async fn complete_star_backfill(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
        points: &[(DateTime<Utc>, u64)],
    ) -> anyhow::Result<()> {
        for (timestamp, stars) in points {
            self.record_star_snapshot(provider, owner, repo, timestamp.date_naive(), *stars as i64)
                .await?;
        }
        sqlx::query(
            r#"
            UPDATE star_watch
            SET star_backfill_completed_at = NOW()
            WHERE provider = $1 AND owner = $2 AND repo = $3
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    /// Whether a repo's real star-history backfill has been claimed but not
    /// yet finished — drives the frontend's "importing historical star
    /// data…" polling state.
    pub async fn star_backfill_in_progress(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<bool> {
        let row = sqlx::query(
            r#"
            SELECT star_backfill_started_at IS NOT NULL
                AND star_backfill_started_at >= NOW() - make_interval(secs => $4)
                AND star_backfill_completed_at IS NULL AS in_progress
            FROM star_watch
            WHERE provider = $1 AND owner = $2 AND repo = $3
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .bind(STAR_BACKFILL_RECLAIM_AFTER_SECONDS as f64)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row
            .map(|row| row.try_get::<bool, _>("in_progress"))
            .transpose()?
            .unwrap_or(false))
    }

    /// Whether a repo's real star history has already been backfilled at
    /// least once — the frontend uses this (inverted) to decide whether the
    /// "connect your repo" card is still worth showing.
    pub async fn star_history_is_backfilled(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<bool> {
        let row = sqlx::query(
            r#"
            SELECT star_backfill_completed_at IS NOT NULL AS backfilled
            FROM star_watch
            WHERE provider = $1 AND owner = $2 AND repo = $3
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row
            .map(|row| row.try_get::<bool, _>("backfilled"))
            .transpose()?
            .unwrap_or(false))
    }

    /// Atomically claims the SLOC backfill for a repo: only the caller that
    /// flips `sloc_backfill_started_at` from NULL gets `true` back, so a burst
    /// of concurrent first-views of the same repo spawns exactly one backfill
    /// task instead of one per request.
    ///
    /// The claim is also *re-claimable*: a backfill that was started but never
    /// completed (crash, wall-clock budget exhausted) can be claimed again
    /// once `reclaim_after` has passed since the last claim, so an interrupted
    /// backfill resumes on a later view instead of being abandoned forever.
    /// The re-run is cheap — already-analyzed commits hit the report cache —
    /// and `record_sloc_snapshot`'s upsert keeps repeated samples idempotent.
    /// `reclaim_after` must therefore exceed the backfill's wall-clock budget,
    /// or a long-running backfill would be double-claimed mid-flight.
    pub async fn start_sloc_backfill_if_needed(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
        reclaim_after: std::time::Duration,
    ) -> anyhow::Result<bool> {
        let result = sqlx::query(
            r#"
            UPDATE star_watch
            SET sloc_backfill_started_at = NOW()
            WHERE provider = $1 AND owner = $2 AND repo = $3
              AND (
                sloc_backfill_started_at IS NULL
                OR (
                  sloc_backfill_completed_at IS NULL
                  AND sloc_backfill_started_at < NOW() - make_interval(secs => $4)
                )
              )
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .bind(reclaim_after.as_secs_f64())
        .execute(&self.pool)
        .await?;

        Ok(result.rows_affected() > 0)
    }

    pub async fn mark_sloc_backfill_completed(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            UPDATE star_watch
            SET sloc_backfill_completed_at = NOW()
            WHERE provider = $1 AND owner = $2 AND repo = $3
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    /// Atomically claims a suspect-point re-sample for a repo, with a
    /// cooldown: only the caller that moves `sloc_resample_started_at` from
    /// NULL (or from older than `cooldown`) gets `true` back, so a repo with
    /// implausible dips is re-analyzed at most once per cooldown window even
    /// under a burst of views. Unlike the backfill claim there is no
    /// completed marker to set — each trigger is a bounded, idempotent fix-up
    /// (see `repo_history::spawn_sloc_resample`), and the next eligible
    /// window simply re-checks the series.
    pub async fn start_sloc_resample_if_needed(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
        cooldown: std::time::Duration,
    ) -> anyhow::Result<bool> {
        let result = sqlx::query(
            r#"
            UPDATE star_watch
            SET sloc_resample_started_at = NOW()
            WHERE provider = $1 AND owner = $2 AND repo = $3
              AND (
                sloc_resample_started_at IS NULL
                OR sloc_resample_started_at < NOW() - make_interval(secs => $4)
              )
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .bind(cooldown.as_secs_f64())
        .execute(&self.pool)
        .await?;

        Ok(result.rows_affected() > 0)
    }

    /// Whether a repo's SLOC backfill has been claimed but not yet finished —
    /// used to tell the frontend "still gathering historical data" apart from
    /// "this repo genuinely has no history yet".
    pub async fn sloc_backfill_in_progress(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<bool> {
        let row = sqlx::query(
            r#"
            SELECT sloc_backfill_started_at IS NOT NULL AND sloc_backfill_completed_at IS NULL AS in_progress
            FROM star_watch
            WHERE provider = $1 AND owner = $2 AND repo = $3
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row
            .map(|row| row.try_get::<bool, _>("in_progress"))
            .transpose()?
            .unwrap_or(false))
    }

    /// Inserts or replaces a sampled historical SLOC point. `source` records
    /// which pipeline produced it ("backfill" / "forward").
    /// `languages` is the sample's per-language code-line counts (see
    /// `repo_history::sloc_sample_languages`); `None` leaves the column NULL.
    /// `ON CONFLICT ... DO UPDATE` mirrors `record_star_snapshot`: a repeat
    /// sample landing on the same day corrects rather than duplicates, and
    /// also revives a row the compaction task had superseded — a fresh write
    /// always beats a soft delete.
    #[allow(clippy::too_many_arguments)]
    pub async fn record_sloc_snapshot(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
        date: NaiveDate,
        total_lines: i64,
        commit_sha: &str,
        source: &str,
        languages: Option<std::collections::BTreeMap<String, i64>>,
    ) -> anyhow::Result<()> {
        self.write_sloc_snapshot(
            provider,
            owner,
            repo,
            date,
            total_lines,
            commit_sha,
            source,
            languages,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn write_sloc_snapshot(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
        date: NaiveDate,
        total_lines: i64,
        commit_sha: &str,
        source: &str,
        languages: Option<std::collections::BTreeMap<String, i64>>,
        observed_branch: Option<&str>,
    ) -> anyhow::Result<()> {
        let languages_json = languages
            .map(|languages| serde_json::to_string(&languages))
            .transpose()?;
        sqlx::query(
            r#"
            INSERT INTO sloc_snapshots (provider, owner, repo, snapshot_date, total_lines, commit_sha, source, languages)
            SELECT $1, $2, $3, $4, $5, $6, $7, $8
            WHERE $9::text IS NULL OR EXISTS (
                SELECT 1 FROM repository_refs WHERE provider = $1 AND owner = lower($2)
                  AND repo = lower($3) AND ref_name = $9 AND commit_sha = $6 FOR SHARE
            )
            ON CONFLICT (provider, owner, repo, snapshot_date)
            DO UPDATE SET
                total_lines = EXCLUDED.total_lines,
                commit_sha = EXCLUDED.commit_sha,
                source = EXCLUDED.source,
                languages = EXCLUDED.languages,
                superseded_at = NULL
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .bind(date)
        .bind(total_lines)
        .bind(commit_sha)
        .bind(source)
        .bind(languages_json)
        .bind(observed_branch)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    /// First/latest live history values and sample count, in one aggregate query.
    /// Zero-line points (a tree with no code yet) are skipped, so growth is
    /// never reported "from 0"; fewer than three remaining points produce no
    /// prose summary.
    pub async fn sloc_history_summary(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<Option<(NaiveDate, i64, NaiveDate, i64, i64)>> {
        let row = sqlx::query(
            r#"
            SELECT
                COUNT(*) AS sample_count,
                (ARRAY_AGG(snapshot_date ORDER BY snapshot_date ASC))[1] AS first_date,
                (ARRAY_AGG(total_lines ORDER BY snapshot_date ASC))[1] AS first_lines,
                (ARRAY_AGG(snapshot_date ORDER BY snapshot_date DESC))[1] AS latest_date,
                (ARRAY_AGG(total_lines ORDER BY snapshot_date DESC))[1] AS latest_lines
            FROM sloc_snapshots
            WHERE provider = $1 AND owner = $2 AND repo = $3 AND superseded_at IS NULL
              AND total_lines > 0
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .fetch_one(&self.pool)
        .await?;
        let sample_count = row.try_get::<i64, _>("sample_count")?;
        if sample_count < 3 {
            return Ok(None);
        }
        Ok(Some((
            row.try_get("first_date")?,
            row.try_get("first_lines")?,
            row.try_get("latest_date")?,
            row.try_get("latest_lines")?,
            sample_count,
        )))
    }

    /// The full recorded SLOC history for a repo, oldest first, excluding
    /// points the compaction task has superseded. Each point carries the
    /// commit SHA it was sampled from, so consumers can re-analyze a specific
    /// suspect point rather than the whole series, and the sampled analysis's
    /// per-language code-line counts when the writer recorded them (`None`
    /// for rows that predate the column).
    pub async fn sloc_history(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<
        Vec<(
            NaiveDate,
            i64,
            String,
            Option<std::collections::BTreeMap<String, i64>>,
        )>,
    > {
        let rows = sqlx::query(
            r#"
            SELECT snapshot_date, total_lines, commit_sha, languages
            FROM sloc_snapshots
            WHERE provider = $1 AND owner = $2 AND repo = $3 AND superseded_at IS NULL
            ORDER BY snapshot_date ASC
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                let date: NaiveDate = row.try_get("snapshot_date")?;
                let total_lines: i64 = row.try_get("total_lines")?;
                let commit_sha: String = row.try_get("commit_sha")?;
                let languages_json: Option<String> = row.try_get("languages")?;
                let languages = languages_json
                    .map(|json| serde_json::from_str(&json))
                    .transpose()?;
                Ok((date, total_lines, commit_sha, languages))
            })
            .collect()
    }

    /// The most recent live SLOC snapshot for a repo — the forward sampler
    /// compares its commit SHA against this to decide whether anything new
    /// happened worth analyzing. Returns the date, line count, and SHA.
    pub async fn latest_sloc_snapshot(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<Option<(NaiveDate, i64, String)>> {
        let row = sqlx::query(
            r#"
            SELECT snapshot_date, total_lines, commit_sha
            FROM sloc_snapshots
            WHERE provider = $1 AND owner = $2 AND repo = $3 AND superseded_at IS NULL
            ORDER BY snapshot_date DESC
            LIMIT 1
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .fetch_optional(&self.pool)
        .await?;

        row.map(|row| {
            Ok((
                row.try_get::<NaiveDate, _>("snapshot_date")?,
                row.try_get::<i64, _>("total_lines")?,
                row.try_get::<String, _>("commit_sha")?,
            ))
        })
        .transpose()
    }

    /// Repos whose SLOC backfill has completed at least once — the forward
    /// sampler's work list. Repos still mid-backfill are excluded on purpose:
    /// their freshness is the backfill's job until it finishes.
    #[cfg(test)]
    pub async fn watched_sloc_repos(
        &self,
    ) -> anyhow::Result<Vec<(RepositoryProvider, String, String)>> {
        let rows = sqlx::query(
            "SELECT provider, owner, repo FROM star_watch WHERE sloc_backfill_completed_at IS NOT NULL",
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                let provider: String = row.try_get("provider")?;
                let owner: String = row.try_get("owner")?;
                let repo: String = row.try_get("repo")?;
                let provider = provider_from_str(&provider)
                    .ok_or_else(|| anyhow::anyhow!("unknown provider {provider}"))?;
                Ok((provider, owner, repo))
            })
            .collect()
    }

    /// Every repo that has at least one live SLOC snapshot — the compaction
    /// task's work list, broader than `watched_sloc_repos` on purpose so
    /// even an unfinished backfill's aged points get compacted.
    pub async fn repos_with_sloc_snapshots(
        &self,
    ) -> anyhow::Result<Vec<(RepositoryProvider, String, String)>> {
        let rows = sqlx::query(
            "SELECT DISTINCT provider, owner, repo FROM sloc_snapshots WHERE superseded_at IS NULL",
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                let provider: String = row.try_get("provider")?;
                let owner: String = row.try_get("owner")?;
                let repo: String = row.try_get("repo")?;
                let provider = provider_from_str(&provider)
                    .ok_or_else(|| anyhow::anyhow!("unknown provider {provider}"))?;
                Ok((provider, owner, repo))
            })
            .collect()
    }

    /// Soft-deletes the given snapshot dates for a repo (the compaction
    /// task). Rows stay in the table for observability; `sloc_history` and
    /// friends filter them out, and re-recording a date revives it.
    pub async fn supersede_sloc_snapshots(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
        dates: &[NaiveDate],
    ) -> anyhow::Result<u64> {
        if dates.is_empty() {
            return Ok(0);
        }
        let result = sqlx::query(
            r#"
            UPDATE sloc_snapshots
            SET superseded_at = NOW()
            WHERE provider = $1 AND owner = $2 AND repo = $3 AND superseded_at IS NULL
              AND snapshot_date = ANY($4)
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .bind(dates)
        .execute(&self.pool)
        .await?;

        Ok(result.rows_affected())
    }

    /// Populates `report_languages` for reports that predate it.
    ///
    /// Batching is driven by a monotonically advancing id cursor, so the loop is
    /// guaranteed to terminate even if some row can never satisfy the pending
    /// predicate. The predicate itself (`language_count > 0` and no rows yet)
    /// makes repeat runs cheap: on an already-migrated database the very first
    /// query comes back empty. Reports with zero languages correctly have no rows
    /// and are skipped rather than being retried forever.
    async fn backfill_report_languages(&self) -> anyhow::Result<u64> {
        const BATCH: i64 = 1_000;

        let mut cursor = String::new();
        let mut total = 0_u64;
        loop {
            let ids: Vec<String> = sqlx::query_scalar(
                r#"
                SELECT r.id
                FROM reports r
                WHERE r.id > $1
                AND COALESCE(r.language_count, 0) > 0
                AND NOT EXISTS (SELECT 1 FROM report_languages rl WHERE rl.report_id = r.id)
                ORDER BY r.id
                LIMIT $2
                "#,
            )
            .bind(&cursor)
            .bind(BATCH)
            .fetch_all(&self.pool)
            .await?;

            let Some(last) = ids.last().cloned() else {
                return Ok(total);
            };
            cursor = last;

            total += sqlx::query(
                r#"
                INSERT INTO report_languages (report_id, language, code, lines)
                SELECT
                    r.id,
                    entry->>'name',
                    COALESCE(SUM((entry->'stats'->>'code')::bigint), 0),
                    COALESCE(SUM((entry->'stats'->>'lines')::bigint), 0)
                FROM reports r,
                     LATERAL jsonb_array_elements(COALESCE(r.body->'languages', '[]'::jsonb)) AS t(entry)
                WHERE r.id = ANY($1)
                AND entry->>'name' IS NOT NULL
                GROUP BY r.id, entry->>'name'
                ON CONFLICT (report_id, language) DO NOTHING
                "#,
            )
            .bind(&ids)
            .execute(&self.pool)
            .await?
            .rows_affected();
        }
    }

    #[cfg(test)]
    pub async fn cached_report(
        &self,
        owner: &str,
        repo: &str,
        commit_sha: &str,
        tokei_version: &str,
    ) -> anyhow::Result<Option<Report>> {
        self.cached_report_for_provider(
            RepositoryProvider::GitHub,
            owner,
            repo,
            commit_sha,
            tokei_version,
        )
        .await
    }

    pub async fn cached_report_for_provider(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
        commit_sha: &str,
        tokei_version: &str,
    ) -> anyhow::Result<Option<Report>> {
        let key = ReportCacheKey {
            provider,
            owner,
            repo,
            commit_sha,
            tokei_version,
        };

        self.fetch_cached_report_by_key(key)
            .await?
            .map(|body| {
                let mut report: Report = serde_json::from_str(&body)?;
                report.cached = true;
                Ok(report)
            })
            .transpose()
    }

    pub async fn save_report(&self, report: &Report, source: AnalysisSource) -> anyhow::Result<()> {
        let body = serde_json::to_string(report)?;
        let body_bytes = body.len() as i64;
        let provider = provider_to_str(&report.repository.provider);
        let saved = sqlx::query(
            r#"
            INSERT INTO reports (
                id, provider, owner, repo, commit_sha, tokei_version, body, created_at,
                last_accessed_at, access_count, body_bytes, source
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $8, 0, $9, $10)
            ON CONFLICT (provider, owner, repo, commit_sha, tokei_version)
            DO UPDATE SET
                id = EXCLUDED.id,
                body = EXCLUDED.body,
                created_at = EXCLUDED.created_at,
                last_accessed_at = EXCLUDED.last_accessed_at,
                access_count = 0,
                body_bytes = EXCLUDED.body_bytes,
                source = EXCLUDED.source
            WHERE reports.id <> EXCLUDED.id OR (
                reports.body->'total' = EXCLUDED.body->'total'
                AND reports.body->'languages' = EXCLUDED.body->'languages'
                AND reports.body->'analysisOptions' IS NOT DISTINCT FROM EXCLUDED.body->'analysisOptions'
                AND reports.body->'countingPolicy' IS NOT DISTINCT FROM EXCLUDED.body->'countingPolicy'
            )
            "#,
        )
        .bind(&report.id)
        .bind(provider)
        .bind(&report.repository.owner)
        .bind(&report.repository.name)
        .bind(&report.commit_sha)
        .bind(&report.analysis_key)
        .bind(body)
        .bind(report.generated_at)
        .bind(body_bytes)
        .bind(source_to_str(&source))
        .execute(&self.pool)
        .await?;
        anyhow::ensure!(
            saved.rows_affected() == 1,
            "a report id cannot overwrite measured statistics"
        );
        Ok(())
    }

    async fn migrate_report_trees(&self) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS report_trees (
                report_id TEXT PRIMARY KEY REFERENCES reports(id) ON DELETE CASCADE,
                tree JSONB NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            "#,
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn migrate_file_snapshots(&self) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS file_snapshots (
                provider TEXT NOT NULL,
                owner TEXT NOT NULL,
                repo TEXT NOT NULL,
                engine_version TEXT NOT NULL,
                data BYTEA NOT NULL,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                PRIMARY KEY (provider, owner, repo)
            );
            "#,
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The repository's per-file counts, if this counter wrote them.
    pub async fn file_snapshot(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
        engine_version: &str,
    ) -> anyhow::Result<Option<Vec<u8>>> {
        Ok(sqlx::query_scalar(
            r#"
            SELECT data FROM file_snapshots
            WHERE provider = $1 AND owner = lower($2) AND repo = lower($3)
              AND engine_version = $4
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .bind(engine_version)
        .fetch_optional(&self.pool)
        .await?)
    }

    pub async fn save_file_snapshot(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
        engine_version: &str,
        data: &[u8],
    ) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            INSERT INTO file_snapshots (provider, owner, repo, engine_version, data)
            VALUES ($1, lower($2), lower($3), $4, $5)
            ON CONFLICT (provider, owner, repo) DO UPDATE SET
                engine_version = EXCLUDED.engine_version,
                data = EXCLUDED.data,
                updated_at = NOW()
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .bind(engine_version)
        .bind(data)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Drops the oldest snapshots until the rest hold at most `max_bytes`.
    async fn trim_file_snapshots(
        tx: &mut Transaction<'_, Postgres>,
        max_bytes: i64,
    ) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            DELETE FROM file_snapshots WHERE (provider, owner, repo) IN (
                SELECT provider, owner, repo FROM (
                    SELECT provider, owner, repo, SUM(octet_length(data)) OVER (
                        ORDER BY updated_at DESC, provider, owner, repo
                    ) AS total
                    FROM file_snapshots
                ) newest_first
                WHERE total > $1
            )
            "#,
        )
        .bind(max_bytes)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    pub async fn save_report_tree(&self, tree: &DirectoryTree) -> anyhow::Result<()> {
        let body = serde_json::to_string(tree)?;
        sqlx::query(
            r#"
            INSERT INTO report_trees (report_id, tree, created_at)
            VALUES ($1, $2::jsonb, NOW())
            ON CONFLICT (report_id) DO UPDATE SET
                tree = EXCLUDED.tree,
                created_at = EXCLUDED.created_at
            "#,
        )
        .bind(&tree.report_id)
        .bind(body)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn report_tree_json(&self, report_id: &str) -> anyhow::Result<Option<String>> {
        let row = sqlx::query(
            r#"
            SELECT tree::text AS tree
            FROM report_trees
            WHERE report_id = $1
            "#,
        )
        .bind(report_id)
        .fetch_optional(&self.pool)
        .await?;
        row.map(|row| row.try_get::<String, _>("tree"))
            .transpose()
            .map_err(Into::into)
    }

    pub async fn report(&self, id: &str) -> anyhow::Result<Option<Report>> {
        self.fetch_report_body_by_id(id)
            .await?
            .map(|body| Ok(serde_json::from_str(&body)?))
            .transpose()
    }

    /// The stored report as JSON text, ready to hand straight to the client.
    ///
    /// `/api/reports/{id}` is an immutable, verbatim echo of what was stored, so
    /// deserializing into `Report` only to serialize it straight back is pure
    /// overhead on bodies that routinely run into hundreds of kilobytes.
    ///
    /// The catch is that three fields carry `#[serde(default)]`, so the round trip
    /// was *adding* them for rows written before they existed. The projection
    /// re-adds them in SQL, using `||` so a value already present in the body
    /// always wins. `Report::cached` has no default and is therefore echoed
    /// unchanged -- this path never forces it to `true` the way the analyze
    /// cache-hit path does.
    pub async fn report_json(&self, id: &str) -> anyhow::Result<Option<String>> {
        static SQL: OnceLock<String> = OnceLock::new();
        let sql = SQL.get_or_init(|| {
            throttled_fetch_sql(normalized_report_body_expr(), "id = $1", "id = $1")
        });
        self.fetch_throttled_report_body(sql, id).await
    }

    #[cfg(test)]
    pub async fn latest_report(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<Option<Report>> {
        let row = sqlx::query(concat!(
            r#"
            SELECT body::text AS body
            FROM reports
            WHERE provider = $1 AND owner = $2 AND repo = $3
              AND "#,
            latest_eligible!("reports"),
            r#"
            ORDER BY created_at DESC
            LIMIT 1
            "#
        ))
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .fetch_optional(&self.pool)
        .await?;

        row.map(|row| row.try_get::<String, _>("body"))
            .transpose()?
            .map(|body| Ok(serde_json::from_str(&body)?))
            .transpose()
    }

    /// Lightweight projection for `/og/*` share cards: exact same row selection
    /// as [`Store::latest_report`], reading only the header fields, totals, and
    /// top 5 languages instead of shipping and parsing the full JSONB body.
    pub async fn latest_og_summary(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<Option<OgReportSummary>> {
        let row = sqlx::query(concat!(
            r#"
            SELECT
                r.owner AS owner,
                r.repo AS repo,
                r.body->>'refName' AS ref_name,
                r.body->>'commitSha' AS commit_sha,
                r.body->>'durationMs' AS duration_ms,
                (r.body->'total')::text AS total,
                COALESCE((
                    SELECT jsonb_agg(entry ORDER BY idx)
                    FROM jsonb_array_elements(r.body->'languages')
                         WITH ORDINALITY AS elements(entry, idx)
                    WHERE idx <= 5
                ), '[]'::jsonb)::text AS languages
            FROM reports r
            WHERE r.provider = $1 AND r.owner = $2 AND r.repo = $3
              AND "#,
            latest_eligible!("r"),
            r#"
            ORDER BY r.created_at DESC
            LIMIT 1
            "#
        ))
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .fetch_optional(&self.pool)
        .await?;

        row.map(|row| {
            let duration_ms: String = row.try_get("duration_ms")?;
            let total: String = row.try_get("total")?;
            let languages: String = row.try_get("languages")?;
            Ok(OgReportSummary {
                owner: row.try_get("owner")?,
                repo: row.try_get("repo")?,
                ref_name: row.try_get("ref_name")?,
                commit_sha: row.try_get("commit_sha")?,
                duration_ms: duration_ms.parse()?,
                total: serde_json::from_str(&total)?,
                languages: serde_json::from_str(&languages)?,
            })
        })
        .transpose()
    }

    /// The newest canonical report for one repository, projected as a
    /// [`ReportCard`].
    ///
    /// The SEO report endpoint uses this instead of `latest_report` because it
    /// needs the analysis configuration for reproducibility (SG-04) and must
    /// not detoast the whole body to get it. Unlike `latest_report`, which
    /// deserializes into `Report` and therefore has serde defaults fill in a
    /// missing `analysisKey`/`analysisOptions` on legacy rows, the SQL
    /// projection keeps them `NULL`, so an unknown configuration surfaces as
    /// unknown instead of looking like a verified default.
    ///
    /// Two rules `latest_report` deliberately does not share:
    ///
    /// * Only rows counted under the canonical options may stand as the public
    ///   report (`canonical_options_sql!`) — a visitor's custom-options
    ///   analysis is a different measurement, not a newer edition of the
    ///   indexed one.
    /// * The key match is case-insensitive. GitHub treats slug casing as the
    ///   same repository, so a wrong-cased request resolves to the stored row,
    ///   and the handler surfaces the row's own spelling as `canonicalSlug`
    ///   for the page's 308. When two case-variants of one slug are stored
    ///   (pre- and post-adoption rows) the newest canonical row wins, which is
    ///   the same `created_at DESC` rule the exact match always used.
    pub async fn latest_report_card(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<Option<ReportCard>> {
        // `card_projection!` consumes `$3` for the language cap, so the repo
        // predicate binds as `$4` after provider, owner and the cap.
        let row = sqlx::query(concat!(card_projection!(), latest_canonical_from!("$4")))
            .bind(provider_to_str(&provider))
            .bind(owner)
            .bind(SEO_CARD_LANGUAGES as i64)
            .bind(repo)
            .fetch_optional(&self.pool)
            .await?;

        row.map(row_to_report_card).transpose()
    }

    pub async fn latest_canonical_report_id(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<Option<String>> {
        Ok(
            sqlx::query_scalar(concat!("SELECT r.id", latest_canonical_from!("$3")))
                .bind(provider_to_str(&provider))
                .bind(owner)
                .bind(repo)
                .fetch_optional(&self.pool)
                .await?,
        )
    }

    pub async fn report_card_at_ref(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
        reference: &str,
        ref_kind: Option<ReportRefKind>,
    ) -> anyhow::Result<Option<ReportCard>> {
        let valid_commit_prefix = (7..=40).contains(&reference.len())
            && reference.bytes().all(|byte| byte.is_ascii_hexdigit());
        let commit_prefix = ref_kind != Some(ReportRefKind::Tree) && valid_commit_prefix;
        let named_ref = ref_kind != Some(ReportRefKind::Commit);
        // Explicit history requests may use backfill rows; ambiguous short SHAs must not guess.
        // Tree routes match names only, including hex names; commit routes never match names.
        let row = sqlx::query(concat!(
            r#"WITH resolved_ref AS (
                SELECT commit_sha FROM repository_refs
                WHERE provider = $1 AND owner = lower($2) AND repo = lower($4) AND ref_name = $5
            ), matching_reports AS (
                SELECT * FROM reports
                WHERE provider = $1
                  AND lower(owner) = lower($2) AND lower(repo) = lower($4)
                  AND "#,
            canonical_options_sql!("reports"),
            r#"
                  AND (($7 AND (
                        commit_sha = (SELECT commit_sha FROM resolved_ref)
                        OR (NOT EXISTS (SELECT 1 FROM resolved_ref) AND body->>'refName' = $5)
                      )) OR ($6 AND starts_with(lower(commit_sha), lower($5))))
            ) "#,
            card_projection!(),
            r#"
            FROM matching_reports r
            WHERE NOT $6 OR (SELECT count(DISTINCT commit_sha) FROM matching_reports) = 1
            ORDER BY r.created_at DESC, r.id
            LIMIT 1
            "#
        ))
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(SEO_CARD_LANGUAGES as i64)
        .bind(repo)
        .bind(reference)
        .bind(commit_prefix)
        .bind(named_ref)
        .fetch_optional(&self.pool)
        .await?;

        let mut card = row.map(row_to_report_card).transpose()?;
        if named_ref && (!commit_prefix || ref_kind == Some(ReportRefKind::Tree)) {
            if let Some(card) = card.as_mut() {
                card.ref_name = reference.to_string();
            }
        }
        Ok(card)
    }

    pub async fn recent_reports(&self, limit: i64, offset: i64) -> anyhow::Result<Vec<ReportCard>> {
        self.report_cards(ReportOrder::Recent, limit, offset).await
    }

    pub async fn popular_reports(
        &self,
        limit: i64,
        offset: i64,
    ) -> anyhow::Result<Vec<ReportCard>> {
        self.report_cards(ReportOrder::Popular, limit, offset).await
    }

    pub async fn monolith_reports(
        &self,
        limit: i64,
        offset: i64,
    ) -> anyhow::Result<Vec<ReportCard>> {
        self.report_cards(ReportOrder::Monolith, limit, offset)
            .await
    }

    /// The per-language leaderboard index. A repository belongs to the
    /// language that is its primary programming language (the report's largest
    /// programming language by code lines), and only its newest canonical
    /// report counts, the same row every public list draws from. For each
    /// language: how many repositories and how many code lines they hold.
    /// Languages with fewer than `min_repositories` are left out, so a
    /// language page is never a list of two projects.
    pub async fn language_index(
        &self,
        min_files: i64,
        min_repositories: i64,
    ) -> anyhow::Result<Vec<LanguageStat>> {
        let mut rows = without_copies(self.board_candidates(min_files, None).await?);
        rows.sort_by(|a, b| {
            a.primary_language
                .cmp(&b.primary_language)
                .then_with(|| board_order(a, b))
        });
        let mut stats: Vec<LanguageStat> = rows
            .chunk_by(|a, b| a.primary_language == b.primary_language)
            .filter(|board| board.len() as i64 >= min_repositories)
            .map(|board| LanguageStat {
                language: board[0].primary_language.clone(),
                repositories: board.len() as i64,
                code: board.iter().map(|row| row.total_code).sum(),
                lines: board.iter().map(|row| row.total_lines).sum(),
                last_report_at: board
                    .iter()
                    .take(LANGUAGE_LEADERBOARD_LIMIT as usize)
                    .map(|row| row.created_at)
                    .max(),
            })
            .collect();
        stats.sort_by(|a, b| {
            b.code
                .cmp(&a.code)
                .then_with(|| a.language.cmp(&b.language))
        });
        Ok(stats)
    }

    /// Who is on a language board, shared by the board and the index that
    /// counts it: each repository's newest eligible report, if enough of its
    /// code is in its primary language. Near-copies are removed afterwards by
    /// [`without_copies`]; doing that in SQL was many times slower, because the
    /// planner cannot estimate these CTEs.
    ///
    /// `language` is applied after the newest report per repository is chosen,
    /// so a repository that changed language is not listed by an older report.
    async fn board_candidates(
        &self,
        min_files: i64,
        language: Option<&str>,
    ) -> anyhow::Result<Vec<BoardCandidate>> {
        static SQL: OnceLock<String> = OnceLock::new();
        let sql = SQL.get_or_init(|| {
            format!(
                r#"WITH {live},
                per_repository AS (
                    SELECT DISTINCT ON (provider, owner, repo)
                        id, owner, repo, primary_language, top_language, total_files,
                        total_code, total_lines, stars, access_count, created_at
                    FROM {eligible} reports
                    ORDER BY provider, owner, repo, created_at DESC, id
                )
                SELECT p.id, p.owner, p.repo, p.primary_language, p.top_language,
                       p.total_files, p.total_code, COALESCE(p.total_lines, 0) AS total_lines,
                       p.stars, p.access_count, p.created_at, rl.code AS language_code
                FROM per_repository p
                JOIN report_languages rl
                  ON rl.report_id = p.id AND rl.language = p.primary_language
                WHERE p.total_files >= $1
                  AND p.stars >= {LANGUAGE_MIN_STARS}
                  AND rl.code * 100 >= p.total_code * {LANGUAGE_MIN_SHARE_PERCENT}
                  AND ($2::text IS NULL OR p.primary_language = $2)"#,
                live = live_snapshots_cte!("'github'"),
                eligible = eligible_reports!("'github'"),
            )
        });
        sqlx::query(sql.as_str())
            .bind(min_files)
            .bind(language)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|row| {
                Ok(BoardCandidate {
                    id: row.try_get("id")?,
                    owner: row.try_get("owner")?,
                    repo: row.try_get("repo")?,
                    primary_language: row.try_get("primary_language")?,
                    top_language: row.try_get("top_language")?,
                    total_files: row.try_get("total_files")?,
                    total_code: row.try_get("total_code")?,
                    total_lines: row.try_get("total_lines")?,
                    stars: row.try_get("stars")?,
                    access_count: row.try_get("access_count")?,
                    created_at: row.try_get("created_at")?,
                    language_code: row.try_get("language_code")?,
                })
            })
            .collect()
    }

    /// The repositories with the most code in `language` among those whose
    /// primary language it is (see [`Store::board_candidates`] for who
    /// qualifies). Only the listed rows are read back for their generation date.
    pub async fn language_reports(
        &self,
        language: &str,
        min_files: i64,
        limit: i64,
    ) -> anyhow::Result<Vec<LanguageReportRow>> {
        let mut board = without_copies(self.board_candidates(min_files, Some(language)).await?);
        board.sort_by(board_order);
        board.truncate(limit.clamp(1, LANGUAGE_LEADERBOARD_LIMIT) as usize);
        let ids: Vec<&str> = board.iter().map(|row| row.id.as_str()).collect();
        let mut generated: std::collections::HashMap<String, String> =
            sqlx::query_as("SELECT id, body->>'generatedAt' FROM reports WHERE id = ANY($1)")
                .bind(ids)
                .fetch_all(&self.pool)
                .await?
                .into_iter()
                .collect();
        // A report deleted between the two queries leaves the board.
        Ok(board
            .into_iter()
            .filter_map(|row| {
                Some(LanguageReportRow {
                    generated_at: generated.remove(&row.id)?,
                    owner: row.owner,
                    repo: row.repo,
                    total_files: row.total_files,
                    total_lines: row.total_lines,
                    total_code: row.total_code,
                    language_code: row.language_code,
                    stars: row.stars,
                    top_language: row.top_language,
                })
            })
            .collect())
    }

    /// Every repository's newest eligible canonical report for one provider,
    /// narrowed to what [`rank_related`] reads: the candidate pool of the
    /// "similar repositories" module.
    ///
    /// The pool is the same for every source repository, so the handler
    /// builds it once per cache TTL (writes do not drop it: a slightly old
    /// peer is harmless) and ranks each request in memory.
    /// Ranking in SQL rebuilt it for every report page, about a second each
    /// on the production corpus, and the edge only waits a second for it.
    pub async fn related_candidates(
        &self,
        provider: RepositoryProvider,
    ) -> anyhow::Result<Vec<RelatedCandidate>> {
        let rows = sqlx::query(concat!(
            "WITH ",
            live_snapshots_cte!("$1"),
            r#"
            SELECT DISTINCT ON (provider, owner, repo)
                owner, repo, top_language, total_code, total_lines, created_at,
                total_files, stars
            FROM "#,
            eligible_reports!("$1"),
            // `id` settles a same-microsecond tie the way every other list
            // does, and keeps the probe on the sampler index, which carries it.
            r#" reports
            ORDER BY provider, owner, repo, created_at DESC, id
            "#
        ))
        .bind(provider_to_str(&provider))
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                let owner: String = row.try_get("owner")?;
                let repo: String = row.try_get("repo")?;
                let total_code: Option<i64> = row.try_get("total_code")?;
                let total_files: Option<i64> = row.try_get("total_files")?;
                // The same two tests that decide whether the peer's own page
                // may be indexed.
                let indexable = total_files.unwrap_or(0)
                    >= crate::seo::MIN_INDEXABLE_REPORT_FILES as i64
                    && crate::seo::is_core_report(
                        &owner,
                        &repo,
                        row.try_get("stars")?,
                        total_code.unwrap_or(0),
                    );
                Ok(RelatedCandidate {
                    indexable,
                    owner,
                    repo,
                    top_language: row.try_get("top_language")?,
                    total_code,
                    total_lines: row.try_get("total_lines")?,
                    created_at: row.try_get("created_at")?,
                })
            })
            .collect()
    }

    /// [`rank_related`] over a freshly read pool; the handler caches the pool.
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub async fn related_reports(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
        top_language: Option<&str>,
        total_code: i64,
        total_lines: i64,
        limit: i64,
    ) -> anyhow::Result<Vec<RelatedReportRow>> {
        let candidates = self.related_candidates(provider).await?;
        Ok(rank_related(
            &candidates,
            provider,
            owner,
            repo,
            top_language,
            total_code,
            total_lines,
            limit,
        ))
    }

    /// Which of the requested provider/owner/repo pairs have at least one
    /// cached, canonical-profile report, in an unspecified order.
    ///
    /// One query answering the Pages Function's compare-sitemap existence
    /// check, which used to fan out to one HTTPS report fetch per repository
    /// (about 200 subrequests against a Cloudflare Workers budget of 50 on the
    /// free plan). Probe the two canonical-report indexes for just the
    /// requested keys. Stop at the first match, consulting only that key's
    /// latest live snapshot when it needs a sampler report.
    ///
    /// The predicates deliberately match `latest_report_card` (canonical
    /// options, sampler eligibility): this endpoint gates which compare pairs
    /// enter the sitemap, and a pair whose only rows are include-all analyses
    /// or stale sampler samples would send crawlers to /compare/<slug> pages
    /// that answer 404 — the sitemap must never promise a page the report
    /// lookup cannot serve.
    pub async fn repos_with_reports(
        &self,
        wanted: &[(RepositoryProvider, String, String)],
    ) -> anyhow::Result<Vec<(RepositoryProvider, String, String)>> {
        if wanted.is_empty() {
            return Ok(Vec::new());
        }

        let providers: Vec<&str> = wanted
            .iter()
            .map(|(provider, _, _)| provider_to_str(provider))
            .collect();
        let owners: Vec<&str> = wanted.iter().map(|(_, owner, _)| owner.as_str()).collect();
        let repos: Vec<&str> = wanted.iter().map(|(_, _, repo)| repo.as_str()).collect();

        let rows = sqlx::query(
            r#"
            WITH wanted(provider, owner, repo) AS (
                SELECT DISTINCT * FROM unnest($1::text[], $2::text[], $3::text[])
            )
            SELECT w.provider, w.owner, w.repo
            FROM wanted w
            JOIN LATERAL (
                SELECT 1 FROM reports r
                WHERE (r.provider, r.owner, r.repo) = (w.provider, w.owner, w.repo)
                  AND r.options_canonical AND r.source <> 'sloc_backfill'
                UNION ALL
                SELECT 1 FROM reports r
                WHERE (r.provider, r.owner, r.repo) = (w.provider, w.owner, w.repo)
                  AND r.options_canonical AND r.source = 'sloc_backfill'
                  AND r.commit_sha = (
                      SELECT s.commit_sha FROM sloc_snapshots s
                      WHERE (s.provider, s.owner, s.repo) = (w.provider, w.owner, w.repo)
                        AND s.superseded_at IS NULL
                      ORDER BY s.snapshot_date DESC LIMIT 1
                  )
                LIMIT 1
            ) hit ON true
            ORDER BY w.provider, w.owner, w.repo
            "#,
        )
        .bind(&providers)
        .bind(&owners)
        .bind(&repos)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                let provider: String = row.try_get("provider")?;
                Ok((
                    provider_from_str(&provider).ok_or_else(|| {
                        anyhow::anyhow!("unknown provider in database: {provider}")
                    })?,
                    row.try_get("owner")?,
                    row.try_get("repo")?,
                ))
            })
            .collect()
    }

    /// Repository identity, last-modified date and measured totals for every
    /// distinct repository, newest first.
    ///
    /// The sitemap only ever needed a handful of scalars per row, but it used to
    /// go through `distinct_reports`, which pulls up to 45k complete report bodies
    /// out of Postgres and runs every one of them through `serde_json`. This
    /// touches neither `body` (beyond the one `generatedAt` detoast below) nor
    /// the TOAST table for the totals: they come from the narrow materialized
    /// columns the `reports_materialize_stats` trigger maintains.
    ///
    /// Deduplication, sorting and the row cap all run over narrow scalar columns;
    /// only the surviving page is joined back for its `generatedAt`.
    ///
    /// `lastmod` deliberately comes from the body rather than from the `created_at`
    /// column. `save_report` writes `created_at` from `Report::generated_at`, so in
    /// practice they agree -- but only in practice, and a row where they disagree
    /// across a UTC midnight would silently shift a sitemap date. Reading the same
    /// field the old code read costs one detoast for at most 500 rows and removes
    /// the question entirely.
    pub async fn sitemap_entries(&self) -> anyhow::Result<Vec<SitemapRow>> {
        let rows = sqlx::query(concat!(
            "WITH ",
            live_snapshots_cte!("'github'"),
            r#"
            SELECT
                r.provider AS provider,
                r.owner AS owner,
                r.repo AS repo,
                r.body->>'generatedAt' AS generated_at,
                -- A row that escaped both the trigger and the stats backfill has
                -- NULL totals; the sitemap would rather publish a zero than lie
                -- about a repository it could not read.
                COALESCE(r.total_files, 0) AS total_files,
                COALESCE(r.total_lines, 0) AS total_lines,
                COALESCE(r.total_code, 0) AS total_code,
                r.stars AS stars
            FROM (
                SELECT id, created_at
                FROM (
                    SELECT DISTINCT ON (provider, owner, repo) id, created_at
                    FROM "#,
            eligible_reports!("'github'"),
            r#" reports
                    ORDER BY provider, owner, repo, created_at DESC, id
                ) latest
                ORDER BY created_at DESC
            ) page
            JOIN reports r ON r.id = page.id
            ORDER BY page.created_at DESC, page.id
            "#
        ))
        // The edge splits this inventory into sitemap files; no global URL cap applies here.
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                let provider: String = row.try_get("provider")?;
                let generated_at: String = row.try_get("generated_at")?;
                Ok(SitemapRow {
                    provider: provider_from_str(&provider).ok_or_else(|| {
                        anyhow::anyhow!("unknown provider in database: {provider}")
                    })?,
                    owner: row.try_get("owner")?,
                    repo: row.try_get("repo")?,
                    lastmod: DateTime::parse_from_rfc3339(&generated_at)?
                        .with_timezone(&Utc)
                        .date_naive(),
                    total_files: row.try_get("total_files")?,
                    total_lines: row.try_get("total_lines")?,
                    total_code: row.try_get("total_code")?,
                    stars: row.try_get("stars")?,
                })
            })
            .collect()
    }

    /// Cheapest possible round trip, for the readiness probe.
    pub async fn ping(&self) -> anyhow::Result<()> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }

    pub async fn growth_stats(&self) -> anyhow::Result<GrowthStats> {
        let (totals, windows, sources, languages, top_repositories, recent_repositories) = tokio::try_join!(
            self.growth_totals(),
            self.growth_windows(),
            self.growth_sources(),
            self.growth_languages(),
            self.growth_repository_list(ReportOrder::Monolith, 12),
            self.growth_repository_list(ReportOrder::Recent, 12),
        )?;

        Ok(GrowthStats {
            totals,
            windows,
            sources,
            languages,
            top_repositories,
            recent_repositories,
        })
    }

    /// Live job counts grouped by status, for `/internal/stats`.
    pub async fn job_status_counts(&self) -> anyhow::Result<Vec<(String, i64)>> {
        let rows = sqlx::query("SELECT status, COUNT(*) AS count FROM jobs GROUP BY status")
            .fetch_all(&self.pool)
            .await?;
        Ok(rows
            .into_iter()
            .map(|row| (row.get::<String, _>("status"), row.get::<i64, _>("count")))
            .collect())
    }

    /// Total stored reports, for `/internal/stats`.
    pub async fn reports_count(&self) -> anyhow::Result<i64> {
        let (count,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM reports")
            .fetch_one(&self.pool)
            .await?;
        Ok(count)
    }

    /// # A fixed bug
    ///
    /// Until this change the query read `FROM reports LEFT JOIN LATERAL
    /// jsonb_array_elements(body->'languages') ON TRUE`, which fans each report
    /// out into one row per language. `COUNT(*)` and the two `SUM`s therefore
    /// counted every report once *per language it contains*: with ~30 languages
    /// per report, `/api/stats` reported `reportsGenerated`, `linesCounted` and
    /// `codeLinesCounted` roughly 30x too high.
    ///
    /// B6 reproduced that inflation deliberately, so that a performance change
    /// would not silently move two public numbers by an order of magnitude. The
    /// correction is this separate commit: each report now contributes exactly
    /// once. The published counters will drop sharply and that is the point --
    /// they are now the real figures.
    ///
    /// `repositoriesAnalyzed` and `languagesDetected` were always correct; both
    /// were guarded by `DISTINCT`, which absorbed the duplicate rows.
    async fn growth_totals(&self) -> anyhow::Result<GrowthTotals> {
        let row = sqlx::query(
            r#"
            SELECT
                COUNT(*)::bigint AS reports_generated,
                COUNT(DISTINCT (provider, owner, repo))::bigint AS repositories_analyzed,
                COALESCE(SUM(COALESCE(total_lines, 0)), 0)::bigint AS lines_counted,
                COALESCE(SUM(COALESCE(total_code, 0)), 0)::bigint AS code_lines_counted,
                (SELECT COUNT(DISTINCT language) FROM report_languages)::bigint AS languages_detected
            FROM reports
            "#,
        )
        .fetch_one(&self.pool)
        .await?;

        Ok(GrowthTotals {
            reports_generated: row.try_get("reports_generated")?,
            repositories_analyzed: row.try_get("repositories_analyzed")?,
            lines_counted: row.try_get("lines_counted")?,
            code_lines_counted: row.try_get("code_lines_counted")?,
            languages_detected: row.try_get("languages_detected")?,
        })
    }

    async fn growth_windows(&self) -> anyhow::Result<GrowthWindows> {
        let row = sqlx::query(
            r#"
            SELECT
                COUNT(*) FILTER (WHERE created_at >= date_trunc('day', NOW()))::bigint AS reports_today,
                COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::bigint AS reports_7d,
                COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::bigint AS reports_30d,
                COUNT(DISTINCT (provider, owner, repo)) FILTER (WHERE created_at >= date_trunc('day', NOW()))::bigint AS repositories_today,
                COUNT(DISTINCT (provider, owner, repo)) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::bigint AS repositories_7d,
                COUNT(DISTINCT (provider, owner, repo)) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::bigint AS repositories_30d
            FROM reports
            "#,
        )
        .fetch_one(&self.pool)
        .await?;

        Ok(GrowthWindows {
            reports_today: row.try_get("reports_today")?,
            reports_7d: row.try_get("reports_7d")?,
            reports_30d: row.try_get("reports_30d")?,
            repositories_today: row.try_get("repositories_today")?,
            repositories_7d: row.try_get("repositories_7d")?,
            repositories_30d: row.try_get("repositories_30d")?,
        })
    }

    async fn growth_sources(&self) -> anyhow::Result<Vec<GrowthSourceStat>> {
        let rows = sqlx::query(
            r#"
            SELECT source, COUNT(*)::bigint AS reports
            FROM reports
            GROUP BY source
            ORDER BY reports DESC, source ASC
            "#,
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                let source: String = row.try_get("source")?;
                Ok(GrowthSourceStat {
                    source: source_from_str(&source),
                    reports: row.try_get("reports")?,
                })
            })
            .collect()
    }

    async fn growth_languages(&self) -> anyhow::Result<Vec<GrowthLanguageStat>> {
        let rows = sqlx::query(
            r#"
            SELECT
                language,
                COALESCE(SUM(code), 0)::bigint AS code,
                COALESCE(SUM(lines), 0)::bigint AS lines,
                COUNT(*)::bigint AS reports
            FROM report_languages
            GROUP BY language
            ORDER BY SUM(code) DESC, language ASC
            LIMIT 16
            "#,
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                Ok(GrowthLanguageStat {
                    language: row.try_get("language")?,
                    code: row.try_get("code")?,
                    lines: row.try_get("lines")?,
                    reports: row.try_get("reports")?,
                })
            })
            .collect()
    }

    async fn growth_repository_list(
        &self,
        order: ReportOrder,
        limit: i64,
    ) -> anyhow::Result<Vec<GrowthRepositoryStat>> {
        let cards = self.report_cards(order, limit.clamp(1, 50), 0).await?;
        Ok(cards.iter().map(growth_repository_stat).collect())
    }

    /// One SEO card per distinct repository, in `order`.
    ///
    /// The shape matters as much as the projection. Deduplication, sorting and
    /// pagination all happen over narrow scalar columns in a subquery; only the
    /// rows that survive `LIMIT` are joined back to `reports` for their body
    /// fields. The old query carried a whole `body` through the `DISTINCT ON` and
    /// the sort, which made the sort spill to disk and detoasted every row in the
    /// table to return 24 of them.
    ///
    /// Everything except `provider` / `owner` / `repo` (which `save_report` writes
    /// from the report itself) is still read out of `body`, so the values are the
    /// same ones the previous deserialize-the-whole-report path produced. What is
    /// gone is shipping ~50 KB per row over the socket and parsing it.
    async fn report_cards(
        &self,
        order: ReportOrder,
        limit: i64,
        offset: i64,
    ) -> anyhow::Result<Vec<ReportCard>> {
        let rows = sqlx::query(order.card_sql())
            .bind(limit.clamp(0, LEGACY_LIST_LIMIT))
            .bind(offset.max(0))
            .bind(SEO_CARD_LANGUAGES as i64)
            .bind(crate::seo::MIN_INDEXABLE_REPORT_FILES as i64)
            .fetch_all(&self.pool)
            .await?;

        rows.into_iter().map(row_to_report_card).collect()
    }

    async fn fetch_cached_report_by_key(
        &self,
        key: ReportCacheKey<'_>,
    ) -> anyhow::Result<Option<String>> {
        static SQL: OnceLock<String> = OnceLock::new();
        let sql = SQL.get_or_init(|| {
            throttled_fetch_sql(
                "body::text",
                "id = (
                    SELECT id
                    FROM reports
                    WHERE provider = $1 AND owner = $2 AND repo = $3 AND commit_sha = $4 AND tokei_version = $5
                )",
                "provider = $1 AND owner = $2 AND repo = $3 AND commit_sha = $4 AND tokei_version = $5",
            )
        });

        let row = sqlx::query(sql)
            .bind(provider_to_str(&key.provider))
            .bind(key.owner)
            .bind(key.repo)
            .bind(key.commit_sha)
            .bind(key.tokei_version)
            .fetch_optional(&self.pool)
            .await?;

        row.map(|row| row.try_get("body"))
            .transpose()
            .map_err(Into::into)
    }

    async fn fetch_report_body_by_id(&self, id: &str) -> anyhow::Result<Option<String>> {
        static SQL: OnceLock<String> = OnceLock::new();
        let sql = SQL.get_or_init(|| throttled_fetch_sql("body::text", "id = $1", "id = $1"));
        self.fetch_throttled_report_body(sql, id).await
    }

    async fn fetch_throttled_report_body(
        &self,
        sql: &str,
        id: &str,
    ) -> anyhow::Result<Option<String>> {
        let row = sqlx::query(sql).bind(id).fetch_optional(&self.pool).await?;

        row.map(|row| row.try_get("body"))
            .transpose()
            .map_err(Into::into)
    }

    pub async fn cleanup(&self, config: CleanupConfig) -> anyhow::Result<CleanupStats> {
        let mut tx = self.pool.begin().await?;
        let locked: bool = sqlx::query_scalar("SELECT pg_try_advisory_xact_lock($1)")
            .bind(CLEANUP_ADVISORY_LOCK_ID)
            .fetch_one(&mut *tx)
            .await?;
        if !locked {
            return Ok(CleanupStats {
                skipped_locked: true,
                ..CleanupStats::default()
            });
        }

        let stats = self.cleanup_locked(config, &mut tx).await?;
        tx.commit().await?;
        Ok(stats)
    }

    async fn cleanup_locked(
        &self,
        config: CleanupConfig,
        tx: &mut Transaction<'_, Postgres>,
    ) -> anyhow::Result<CleanupStats> {
        let completed_cutoff = Utc::now() - Duration::days(config.job_retention_completed_days);
        let stale_cutoff = Utc::now() - Duration::hours(config.job_retention_stale_hours);
        let report_cutoff = Utc::now() - Duration::days(config.report_min_retention_days);

        let completed_jobs_deleted = sqlx::query(
            "DELETE FROM jobs WHERE status IN ('completed', 'failed') AND updated_at < $1",
        )
        .bind(completed_cutoff)
        .execute(&mut **tx)
        .await?
        .rows_affected();

        Self::trim_file_snapshots(tx, MAX_SNAPSHOT_BYTES).await?;

        let stale_jobs_deleted = sqlx::query(
            "DELETE FROM jobs WHERE status IN ('queued', 'running') AND updated_at < $1",
        )
        .bind(stale_cutoff)
        .execute(&mut **tx)
        .await?
        .rows_affected();

        let mut cold_reports_deleted = 0;
        let report_count = report_row_count(config.report_max_rows, tx).await?;
        let mut over_limit = report_count.saturating_sub(config.report_max_rows);
        while over_limit > 0 {
            let batch_size = over_limit.min(config.report_cleanup_batch_size) as i64;
            // Never the report a repository's page shows (the one
            // `latest_report_card` selects): evicting it took the page down,
            // and once the table outgrew the cap that happened to every repo
            // not re-analyzed within the 30-day minimum. When only such reports
            // are left, the cap yields rather than the pages.
            let deleted = sqlx::query(concat!(
                "WITH ",
                live_snapshots_cte!(),
                r#"
                DELETE FROM reports
                WHERE id IN (
                    SELECT id
                    FROM reports
                    WHERE created_at < $1
                    AND id NOT IN (
                        SELECT DISTINCT ON (r.provider, lower(r.owner), lower(r.repo)) r.id
                        FROM reports r
                        WHERE "#,
                canonical_options_sql!("r"),
                " AND ",
                latest_eligible_hashed!("r"),
                r#"
                        ORDER BY r.provider, lower(r.owner), lower(r.repo), r.created_at DESC
                    )
                    ORDER BY last_accessed_at ASC, created_at ASC
                    LIMIT $2
                )
                "#,
            ))
            .bind(report_cutoff)
            .bind(batch_size)
            .execute(&mut **tx)
            .await?
            .rows_affected();
            if deleted == 0 {
                break;
            }
            cold_reports_deleted += deleted;
            over_limit = over_limit.saturating_sub(deleted as i64);
        }

        Ok(CleanupStats {
            skipped_locked: false,
            completed_jobs_deleted,
            stale_jobs_deleted,
            expired_reports_deleted: 0,
            cold_reports_deleted,
        })
    }

    /// Inserts a report body verbatim, bypassing `save_report`'s serialization.
    /// Used by the golden fixtures to reproduce rows written by older binaries.
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn insert_raw_report(
        &self,
        id: &str,
        provider: &str,
        owner: &str,
        repo: &str,
        commit_sha: &str,
        tokei_version: &str,
        body: &str,
        created_at: DateTime<Utc>,
    ) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            INSERT INTO reports (
                id, provider, owner, repo, commit_sha, tokei_version, body, created_at,
                last_accessed_at, access_count, body_bytes, source
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $8, 0, $9, 'unknown')
            "#,
        )
        .bind(id)
        .bind(provider)
        .bind(owner)
        .bind(repo)
        .bind(commit_sha)
        .bind(tokei_version)
        .bind(body)
        .bind(created_at)
        .bind(body.len() as i64)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) async fn force_report_access_metadata(
        &self,
        id: &str,
        last_accessed_at: DateTime<Utc>,
        access_count: i64,
    ) -> anyhow::Result<()> {
        sqlx::query("UPDATE reports SET last_accessed_at = $1, access_count = $2 WHERE id = $3")
            .bind(last_accessed_at)
            .bind(access_count)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    #[cfg(test)]
    async fn force_report_timestamps(
        &self,
        id: &str,
        created_at: DateTime<Utc>,
        last_accessed_at: DateTime<Utc>,
    ) -> anyhow::Result<()> {
        sqlx::query("UPDATE reports SET created_at = $1, last_accessed_at = $2 WHERE id = $3")
            .bind(created_at)
            .bind(last_accessed_at)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    #[cfg(test)]
    async fn report_access_metadata(&self, id: &str) -> anyhow::Result<(DateTime<Utc>, i64)> {
        let row = sqlx::query("SELECT last_accessed_at, access_count FROM reports WHERE id = $1")
            .bind(id)
            .fetch_one(&self.pool)
            .await?;
        Ok((
            row.try_get("last_accessed_at")?,
            row.try_get("access_count")?,
        ))
    }

    #[cfg(test)]
    async fn force_job(
        &self,
        id: Uuid,
        status: JobStatus,
        updated_at: DateTime<Utc>,
    ) -> anyhow::Result<()> {
        // The status/payload CHECK applies to test rows too: a forced terminal
        // row still has to look like a real one.
        let report_id = (status == JobStatus::Completed).then(|| "forced-report".to_string());
        let error = if status == JobStatus::Failed {
            Some(serde_json::to_string(&ApiErrorBody {
                code: "internal".to_string(),
                message: "forced".to_string(),
                request_accepted: None,
            })?)
        } else {
            None
        };
        sqlx::query(
            "INSERT INTO jobs (id, status, report_id, error, created_at, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5, $5)",
        )
        .bind(id)
        .bind(status_to_str(&status))
        .bind(report_id)
        .bind(error)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    #[cfg(test)]
    async fn report_stat_columns(&self, id: &str) -> anyhow::Result<ReportStatColumns> {
        let row = sqlx::query(
            "SELECT total_lines, total_code, total_files, language_count, top_language FROM reports WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&self.pool)
        .await?;
        Ok(ReportStatColumns {
            total_lines: row.try_get("total_lines")?,
            total_code: row.try_get("total_code")?,
            total_files: row.try_get("total_files")?,
            language_count: row.try_get("language_count")?,
            top_language: row.try_get("top_language")?,
        })
    }

    /// Blanks the materialized columns without touching `body`, reproducing a row
    /// as it looked before this migration existed.
    #[cfg(test)]
    async fn clear_report_stat_columns(&self, id: &str) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE reports SET total_lines = NULL, total_code = NULL, total_files = NULL, language_count = NULL, top_language = NULL WHERE id = $1",
        )
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Writes only `body`, the way a binary that predates the materialized
    /// columns would during a rolling deploy.
    #[cfg(test)]
    async fn force_report_body(&self, id: &str, body: &str) -> anyhow::Result<()> {
        sqlx::query("UPDATE reports SET body = $1::jsonb WHERE id = $2")
            .bind(body)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    #[cfg(test)]
    async fn report_language_names(&self, id: &str) -> anyhow::Result<Vec<String>> {
        sqlx::query_scalar(
            "SELECT language FROM report_languages WHERE report_id = $1 ORDER BY language",
        )
        .bind(id)
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    #[cfg(test)]
    async fn report_reltuples(&self) -> anyhow::Result<f32> {
        sqlx::query_scalar("SELECT reltuples FROM pg_class WHERE oid = to_regclass('reports')")
            .fetch_one(&self.pool)
            .await
            .map_err(Into::into)
    }

    #[cfg(test)]
    async fn analyze_reports(&self) -> anyhow::Result<()> {
        sqlx::query("ANALYZE reports").execute(&self.pool).await?;
        Ok(())
    }

    #[cfg(test)]
    async fn total_language_rows(&self) -> anyhow::Result<i64> {
        sqlx::query_scalar("SELECT COUNT(*) FROM report_languages")
            .fetch_one(&self.pool)
            .await
            .map_err(Into::into)
    }

    #[cfg(test)]
    async fn orphaned_language_rows(&self) -> anyhow::Result<i64> {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM report_languages rl WHERE NOT EXISTS (SELECT 1 FROM reports r WHERE r.id = rl.report_id)",
        )
        .fetch_one(&self.pool)
        .await
        .map_err(Into::into)
    }

    #[cfg(test)]
    async fn truncate_report_languages(&self) -> anyhow::Result<()> {
        sqlx::query("DELETE FROM report_languages")
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// The `growth_languages` query as it stood before B6, for differential
    /// testing against the `report_languages` rollup.
    #[cfg(test)]
    async fn legacy_growth_languages(&self) -> anyhow::Result<Vec<(String, i64, i64, i64)>> {
        let rows = sqlx::query(
            r#"
            SELECT
                language.value->>'name' AS language,
                COALESCE(SUM((language.value->'stats'->>'code')::bigint), 0)::bigint AS code,
                COALESCE(SUM((language.value->'stats'->>'lines')::bigint), 0)::bigint AS lines,
                COUNT(*)::bigint AS reports
            FROM reports
            CROSS JOIN LATERAL jsonb_array_elements(body->'languages') AS language(value)
            GROUP BY language.value->>'name'
            ORDER BY code DESC, language ASC
            LIMIT 16
            "#,
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                Ok((
                    row.try_get("language")?,
                    row.try_get("code")?,
                    row.try_get("lines")?,
                    row.try_get("reports")?,
                ))
            })
            .collect()
    }

    /// The `growth_totals` query as it stood before B6, fan-out and all.
    #[cfg(test)]
    async fn legacy_growth_totals(&self) -> anyhow::Result<(i64, i64, i64, i64, i64)> {
        let row = sqlx::query(
            r#"
            SELECT
                COUNT(*)::bigint AS reports_generated,
                COUNT(DISTINCT (provider, owner, repo))::bigint AS repositories_analyzed,
                COALESCE(SUM((body->'total'->>'lines')::bigint), 0)::bigint AS lines_counted,
                COALESCE(SUM((body->'total'->>'code')::bigint), 0)::bigint AS code_lines_counted,
                COALESCE(COUNT(DISTINCT language.value->>'name'), 0)::bigint AS languages_detected
            FROM reports
            LEFT JOIN LATERAL jsonb_array_elements(body->'languages') AS language(value) ON TRUE
            "#,
        )
        .fetch_one(&self.pool)
        .await?;

        Ok((
            row.try_get("reports_generated")?,
            row.try_get("repositories_analyzed")?,
            row.try_get("lines_counted")?,
            row.try_get("code_lines_counted")?,
            row.try_get("languages_detected")?,
        ))
    }

    #[cfg(test)]
    async fn report_exists(&self, id: &str) -> anyhow::Result<bool> {
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM reports WHERE id = $1)")
            .bind(id)
            .fetch_one(&self.pool)
            .await
            .map_err(Into::into)
    }

    #[cfg(test)]
    pub async fn create_job(&self) -> anyhow::Result<JobRecord> {
        let id = Uuid::new_v4();
        let now = Utc::now();
        sqlx::query(
            "INSERT INTO jobs (id, status, created_at, updated_at) VALUES ($1, $2, $3, $4)",
        )
        .bind(id)
        .bind(status_to_str(&JobStatus::Queued))
        .bind(now)
        .bind(now)
        .execute(&self.pool)
        .await?;

        Ok(JobRecord {
            id,
            status: JobStatus::Queued,
            report_id: None,
            error: None,
            created_at: now,
            updated_at: now,
        })
    }

    pub async fn create_or_get_active_job(
        &self,
        key: JobKey<'_>,
    ) -> anyhow::Result<(JobRecord, bool)> {
        // The unique index admits one queued or running row per key, so an
        // insert that lands proves there was nothing to join or retire: the
        // common submission costs one round trip instead of three.
        match self.create_keyed_job(key).await {
            Ok(job) => return Ok((job, true)),
            Err(error) if !is_active_job_key_conflict(&error) => return Err(error),
            Err(_) => {}
        }
        if let Some(job) = self.active_job(key).await? {
            return Ok((job, false));
        }
        // A queued/running row that stopped heartbeating belongs to a process
        // that died mid-job (deploy, OOM). Left alone it would hold the unique
        // active key -- attaching every caller, forceRefresh included, to a job
        // nobody runs -- until stale cleanup, hours later.
        self.fail_abandoned_jobs(key).await?;

        match self.create_keyed_job(key).await {
            Ok(job) => Ok((job, true)),
            Err(error) if is_active_job_key_conflict(&error) => {
                let Some(job) = self.active_job(key).await? else {
                    return Err(error);
                };
                Ok((job, false))
            }
            Err(error) => Err(error),
        }
    }

    async fn create_keyed_job(&self, key: JobKey<'_>) -> anyhow::Result<JobRecord> {
        let id = Uuid::new_v4();
        let now = Utc::now();
        let row = sqlx::query(
            r#"
            INSERT INTO jobs (
                id, status, provider, owner, repo, commit_sha, tokei_version, source, created_at, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
            RETURNING id, status, report_id, error::text AS error, created_at, updated_at
            "#,
        )
        .bind(id)
        .bind(status_to_str(&JobStatus::Queued))
        .bind(provider_to_str(&key.provider))
        .bind(key.owner)
        .bind(key.repo)
        .bind(key.commit_sha)
        .bind(key.tokei_version)
        .bind(source_to_str(&key.source))
        .bind(now)
        .fetch_one(&self.pool)
        .await?;

        row_to_job(row)
    }

    pub(crate) async fn active_job(&self, key: JobKey<'_>) -> anyhow::Result<Option<JobRecord>> {
        let row = sqlx::query(
            r#"
            SELECT id, status, report_id, error::text AS error, created_at, updated_at
            FROM jobs
            WHERE provider = $1
            AND owner = $2
            AND repo = $3
            AND commit_sha = $4
            AND tokei_version = $5
            AND status IN ('queued', 'running')
            AND updated_at >= $6
            ORDER BY created_at ASC
            LIMIT 1
            "#,
        )
        .bind(provider_to_str(&key.provider))
        .bind(key.owner)
        .bind(key.repo)
        .bind(key.commit_sha)
        .bind(key.tokei_version)
        .bind(abandoned_cutoff())
        .fetch_optional(&self.pool)
        .await?;

        row.map(row_to_job).transpose()
    }

    /// The newest job of the last six hours that failed because of the
    /// repository itself, at any commit: a busy repository that is too large
    /// stays too large. Budget, queue and worker problems pass, so they do not
    /// count.
    pub(crate) async fn recent_analysis_failure(
        &self,
        provider: RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> anyhow::Result<Option<JobRecord>> {
        let row = sqlx::query(
            r#"
            SELECT id, status, report_id, error::text AS error, created_at, updated_at
            FROM jobs
            WHERE provider = $1
            AND lower(owner) = lower($2)
            AND lower(repo) = lower($3)
            AND status = 'failed'
            AND updated_at >= $4
            AND error->>'code' IN ('too_large', 'analysis_failed')
            ORDER BY updated_at DESC
            LIMIT 1
            "#,
        )
        .bind(provider_to_str(&provider))
        .bind(owner)
        .bind(repo)
        .bind(Utc::now() - Duration::hours(6))
        .fetch_optional(&self.pool)
        .await?;

        row.map(row_to_job).transpose()
    }

    async fn fail_abandoned_jobs(&self, key: JobKey<'_>) -> anyhow::Result<()> {
        sqlx::query(
            r#"
            UPDATE jobs SET status = 'failed', error = $7::jsonb, updated_at = $8
            WHERE provider = $1
            AND owner = $2
            AND repo = $3
            AND commit_sha = $4
            AND tokei_version = $5
            AND status IN ('queued', 'running')
            AND updated_at < $6
            "#,
        )
        .bind(provider_to_str(&key.provider))
        .bind(key.owner)
        .bind(key.repo)
        .bind(key.commit_sha)
        .bind(key.tokei_version)
        .bind(abandoned_cutoff())
        .bind(serde_json::to_string(&abandoned_job_error())?)
        .bind(Utc::now())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The heartbeat of a job this process is working on: keeps it inside
    /// [`JOB_ABANDONED_AFTER_SECONDS`] so it keeps counting as active.
    pub async fn touch_job(&self, id: Uuid) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE jobs SET updated_at = $1 WHERE id = $2 AND status IN ('queued', 'running')",
        )
        .bind(Utc::now())
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Queued → Running, and nothing else: a duplicate worker start after the
    /// job finished cannot resurrect it or wipe its outcome.
    pub async fn set_job_running(&self, id: Uuid) -> anyhow::Result<JobTransition> {
        self.update_job(id, JobStatus::Running, None, None, &[JobStatus::Queued])
            .await
    }

    /// Queued/Running → Completed. `queued` is a legal source as well as
    /// `running` because the coordinator's running transition is best-effort:
    /// a transient database error there must not doom an otherwise successful
    /// analysis. A job already marked failed — reclaimed as abandoned while a
    /// stale worker was still grinding — stays failed.
    pub async fn set_job_completed(
        &self,
        id: Uuid,
        report_id: String,
    ) -> anyhow::Result<JobTransition> {
        self.update_job(
            id,
            JobStatus::Completed,
            Some(report_id),
            None,
            &[JobStatus::Queued, JobStatus::Running],
        )
        .await
    }

    /// Queued/Running → Failed. A job already in a terminal state keeps the
    /// outcome it recorded first.
    pub async fn set_job_failed(
        &self,
        id: Uuid,
        error: ApiErrorBody,
    ) -> anyhow::Result<JobTransition> {
        self.update_job(
            id,
            JobStatus::Failed,
            None,
            Some(error),
            &[JobStatus::Queued, JobStatus::Running],
        )
        .await
    }

    /// Writes one guarded status transition: the row is updated only when its
    /// current status is one of `expected_statuses`. Anything else — the job
    /// already reached a terminal state, was reclaimed as abandoned, or never
    /// existed — refuses the write and leaves the row's current state
    /// authoritative.
    async fn update_job(
        &self,
        id: Uuid,
        status: JobStatus,
        report_id: Option<String>,
        error: Option<ApiErrorBody>,
        expected_statuses: &[JobStatus],
    ) -> anyhow::Result<JobTransition> {
        let error = error
            .map(|value| serde_json::to_string(&value))
            .transpose()?;
        let expected: Vec<&str> = expected_statuses.iter().map(status_to_str).collect();
        let result = sqlx::query(
            "UPDATE jobs SET status = $1, report_id = $2, error = $3::jsonb, updated_at = $4 WHERE id = $5 AND status = ANY($6)",
        )
        .bind(status_to_str(&status))
        .bind(report_id)
        .bind(error)
        .bind(Utc::now())
        .bind(id)
        .bind(expected)
        .execute(&self.pool)
        .await?;
        Ok(if result.rows_affected() == 0 {
            JobTransition::Refused
        } else {
            JobTransition::Applied
        })
    }

    pub async fn job(&self, id: Uuid) -> anyhow::Result<Option<JobRecord>> {
        let row = sqlx::query(
            "SELECT id, status, report_id, error::text AS error, created_at, updated_at FROM jobs WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;

        // An abandoned job reads as the failure it is, so pollers stop waiting
        // on a process that no longer exists instead of timing out.
        Ok(row.map(row_to_job).transpose()?.map(|mut job| {
            if matches!(job.status, JobStatus::Queued | JobStatus::Running)
                && job.updated_at < abandoned_cutoff()
            {
                job.status = JobStatus::Failed;
                job.error = Some(abandoned_job_error());
            }
            job
        }))
    }
}

/// How often background tasks ask [`Store::run_if_due`] whether their pass is
/// due. It bounds both the delay before a due pass starts and the retry delay
/// after a failed one.
pub const BACKGROUND_CHECK_EVERY: std::time::Duration = std::time::Duration::from_secs(600);

/// How long a queued/running job may go without a heartbeat (the coordinator
/// touches its jobs every 30s) before it counts as abandoned: the process that
/// owned it died mid-job.
pub const JOB_ABANDONED_AFTER_SECONDS: i64 = 120;

fn abandoned_cutoff() -> DateTime<Utc> {
    Utc::now() - Duration::seconds(JOB_ABANDONED_AFTER_SECONDS)
}

fn abandoned_job_error() -> ApiErrorBody {
    ApiErrorBody {
        code: "internal".to_string(),
        message: "the analysis worker stopped before finishing; retry to start a new analysis"
            .to_string(),
        request_accepted: None,
    }
}

/// Of all file snapshots together, compressed.
const MAX_SNAPSHOT_BYTES: i64 = 1 << 30;
const CLEANUP_ADVISORY_LOCK_ID: i64 = 0x0c70_c0a7;

/// The row cap the pre-batch-B `distinct_reports` applied to every list query.
/// Preserved verbatim so the rewritten queries return the same number of rows.
///
/// Still in force for the paginated SEO lists, which are browsed a page at a
/// time and have no reason to return more. The sitemap escapes it deliberately.
const LEGACY_LIST_LIMIT: i64 = 500;

/// How close to the row cap the planner's estimate may get before cleanup stops
/// trusting it. `reltuples` drifts between autovacuum runs, so it is only used to
/// answer "are we comfortably under the cap?", never to decide how much to delete.
const ROW_ESTIMATE_TRUST_MARGIN: f64 = 0.9;

/// Whether `reltuples` can stand in for a real `COUNT(*)`.
///
/// A negative value means the table has never been analyzed (Postgres 14+ uses
/// -1 for this; older versions leave it at 0, which is indistinguishable from a
/// genuinely empty table). Either way the answer is "no", and the caller pays for
/// an exact count -- which on a table that has never been analyzed is cheap
/// precisely because it is small or new.
fn row_estimate_is_usable(estimate: f32, threshold: i64) -> bool {
    estimate > 0.0 && f64::from(estimate) < threshold as f64 * ROW_ESTIMATE_TRUST_MARGIN
}

/// The number of rows in `reports`, exactly when it matters and approximately
/// when it does not.
///
/// This runs inside the transaction that holds the cleanup advisory lock, so a
/// sequential scan of the whole table here blocks the next cleanup round for its
/// duration. The planner already keeps an estimate in `pg_class.reltuples`;
/// reading it is a single index lookup, and the exact count is only needed when
/// the estimate is close enough to the cap that the difference could change how
/// many rows get evicted.
async fn report_row_count(
    threshold: i64,
    tx: &mut Transaction<'_, Postgres>,
) -> anyhow::Result<i64> {
    // to_regclass resolves through search_path and yields NULL (hence no row)
    // rather than erroring if the table is absent.
    let estimate: Option<f32> =
        sqlx::query_scalar("SELECT reltuples FROM pg_class WHERE oid = to_regclass('reports')")
            .fetch_optional(&mut **tx)
            .await?;

    if let Some(estimate) = estimate {
        if row_estimate_is_usable(estimate, threshold) {
            return Ok(estimate as i64);
        }
    }

    sqlx::query_scalar("SELECT COUNT(*) FROM reports")
        .fetch_one(&mut **tx)
        .await
        .map_err(Into::into)
}

/// How many languages an SEO card carries. The card also reports the *full*
/// language count in its prose, which is why `ReportCard` keeps both.
pub const SEO_CARD_LANGUAGES: usize = 12;

/// Narrow projection of a repository's latest report for OG share cards.
#[derive(Clone, Debug)]
pub struct OgReportSummary {
    pub owner: String,
    pub repo: String,
    pub ref_name: String,
    pub commit_sha: String,
    pub duration_ms: u128,
    pub total: LanguageStats,
    pub languages: Vec<LanguageReport>,
}

/// Everything the SEO cards and the growth-stats repository lists need from a
/// report, and nothing else. Deliberately not a `Report`: the point is to never
/// materialize the full language list or re-serialize a body we already had.
#[derive(Clone, Debug)]
pub struct ReportCard {
    pub report_id: Option<String>,
    pub provider: RepositoryProvider,
    pub owner: String,
    pub repo: String,
    pub ref_name: String,
    pub commit_sha: String,
    pub generated_at: DateTime<Utc>,
    pub duration_ms: u128,
    pub tokei_version: String,
    /// The stored `analysisKey`, `None` when the row predates the field. Never
    /// synthesize a default here: SG-04 requires unknown configuration to stay
    /// unknown instead of masquerading as "default configuration".
    pub analysis_key: Option<String>,
    /// The stored `analysisOptions` snapshot, `None` when the row predates the
    /// field (same rule as `analysis_key`).
    pub analysis_options: Option<AnalysisOptions>,
    pub counting_policy: Option<CountingPolicy>,
    pub total: LanguageStats,
    pub stars: Option<i64>,
    /// The number of languages in the report, *not* `languages.len()`.
    pub language_count: usize,
    /// The first [`SEO_CARD_LANGUAGES`] languages, in report order.
    pub languages: Vec<LanguageReport>,
}

impl From<&Report> for ReportCard {
    fn from(report: &Report) -> Self {
        Self {
            report_id: Some(report.id.clone()),
            provider: report.repository.provider,
            owner: report.repository.owner.clone(),
            repo: report.repository.name.clone(),
            ref_name: report.ref_name.clone(),
            commit_sha: report.commit_sha.clone(),
            generated_at: report.generated_at,
            duration_ms: report.duration_ms,
            tokei_version: report.tokei_version.clone(),
            analysis_key: Some(report.analysis_key.clone()),
            analysis_options: Some(report.analysis_options.clone()),
            counting_policy: report.counting_policy.clone(),
            total: report.total.clone(),
            stars: report.repository.stars.and_then(|s| i64::try_from(s).ok()),
            language_count: report.languages.len(),
            languages: report
                .languages
                .iter()
                .take(SEO_CARD_LANGUAGES)
                .cloned()
                .collect(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum ReportOrder {
    Recent,
    Popular,
    Monolith,
}

/// The projection itself lives at the top of the file because
/// `latest_report_card` uses it inside `impl Store`, and `macro_rules` is
/// textually scoped.
impl ReportOrder {
    fn card_sql(self) -> &'static str {
        match self {
            Self::Recent => {
                concat!(
                    "WITH ",
                    live_snapshots_cte!(),
                    card_projection!(),
                    r#"
                    FROM (
                        SELECT id, created_at
                        FROM (
                            SELECT DISTINCT ON (provider, owner, repo) id, created_at, total_files
                            FROM "#,
                    eligible_reports!(),
                    r#" reports
                            ORDER BY provider, owner, repo, created_at DESC
                        ) latest
                        WHERE total_files >= $4
                        ORDER BY created_at DESC, id
                        LIMIT $1 OFFSET $2
                    ) page
                    JOIN reports r ON r.id = page.id
                    ORDER BY page.created_at DESC, page.id
                    "#
                )
            }
            Self::Popular => {
                concat!(
                    "WITH ",
                    live_snapshots_cte!(),
                    card_projection!(),
                    r#"
                    FROM (
                        SELECT id, stars, access_count, last_accessed_at, created_at
                        FROM (
                            SELECT DISTINCT ON (provider, owner, repo)
                                id, stars, access_count, last_accessed_at, created_at, total_files
                            FROM "#,
                    eligible_reports!(),
                    r#" reports
                            ORDER BY provider, owner, repo, stars DESC NULLS LAST, access_count DESC, last_accessed_at DESC, created_at DESC
                        ) popular
                        WHERE total_files >= $4
                        ORDER BY stars DESC NULLS LAST, access_count DESC, last_accessed_at DESC, created_at DESC, id
                        LIMIT $1 OFFSET $2
                    ) page
                    JOIN reports r ON r.id = page.id
                    ORDER BY page.stars DESC NULLS LAST, page.access_count DESC, page.last_accessed_at DESC, page.created_at DESC, page.id
                    "#
                )
            }
            Self::Monolith => monolith_card_sql(),
        }
    }
}

/// Code lines from which two same-language repositories within
/// [`MONOLITH_COPY_TOLERANCE`] of each other count as a copy and its source.
/// Only the top of the leaderboard is visible to readers, so the comparison
/// is limited to it.
const MONOLITH_COPY_FLOOR_CODE_LINES: i64 = 1_000_000;
const MONOLITH_COPY_TOLERANCE: f64 = 0.02;

/// A language board lists repositories written substantially in the language:
/// its share of all their code lines must be at least this.
const LANGUAGE_MIN_SHARE_PERCENT: i64 = 30;
/// Drops unstarred uploads (mirrors, dumps, re-imports). Deliberately low: a
/// floor of 10 would empty the boards of small languages.
const LANGUAGE_MIN_STARS: i64 = 1;
/// Far below the monolith floor because boards of small languages hold small
/// repositories; below this, equal sizes are mostly coincidence.
const LANGUAGE_COPY_FLOOR_CODE_LINES: i64 = 10_000;

/// A repository that qualifies for the board of its primary language, before
/// near-copies are removed.
#[derive(Clone, Debug)]
struct BoardCandidate {
    id: String,
    owner: String,
    repo: String,
    primary_language: String,
    top_language: Option<String>,
    total_files: i64,
    total_code: i64,
    total_lines: i64,
    stars: Option<i64>,
    access_count: i64,
    created_at: DateTime<Utc>,
    language_code: i64,
}

/// The order of one language's board.
fn board_order(a: &BoardCandidate, b: &BoardCandidate) -> std::cmp::Ordering {
    (b.language_code, b.total_code, &a.owner, &a.repo).cmp(&(
        a.language_code,
        a.total_code,
        &b.owner,
        &b.repo,
    ))
}

/// Drops every repository that has a better-starred twin: same primary and top
/// language, and code, file count and language code all within
/// [`MONOLITH_COPY_TOLERANCE`]. Total size alone would match unrelated projects
/// at this floor. A dropped repository still counts as a twin of another.
///
/// Rows come back sorted by primary language and code size, so only the
/// neighbours inside the tolerance are compared.
fn without_copies(mut rows: Vec<BoardCandidate>) -> Vec<BoardCandidate> {
    let near =
        |twin: i64, own: i64| (twin - own).abs() as f64 <= own as f64 * MONOLITH_COPY_TOLERANCE;
    let rank = |row: &BoardCandidate| (row.stars.unwrap_or(-1), row.access_count, row.total_code);
    rows.sort_by(|a, b| {
        (&a.primary_language, a.total_code).cmp(&(&b.primary_language, b.total_code))
    });
    let copies: Vec<bool> = rows
        .iter()
        .enumerate()
        .map(|(at, own)| {
            if own.total_code < LANGUAGE_COPY_FLOOR_CODE_LINES {
                return false;
            }
            let in_reach = |twin: &&BoardCandidate| {
                twin.primary_language == own.primary_language
                    && near(twin.total_code, own.total_code)
            };
            let below = rows[..at].iter().rev().take_while(in_reach);
            let above = rows[at + 1..].iter().take_while(in_reach);
            below.chain(above).any(|twin| {
                twin.total_code >= LANGUAGE_COPY_FLOOR_CODE_LINES
                    && twin.top_language == own.top_language
                    && near(twin.total_files, own.total_files)
                    && near(twin.language_code, own.language_code)
                    && (rank(twin), &twin.id) > (rank(own), &own.id)
            })
        })
        .collect();
    let mut copies = copies.into_iter();
    rows.retain(|_| copies.next() != Some(true));
    rows
}

/// The monolith ordering as a `&'static str`, built once: its filters inline
/// the data-format list, which is derived from the Rust constant rather than
/// copied into SQL by hand.
fn monolith_card_sql() -> &'static str {
    static SQL: OnceLock<String> = OnceLock::new();
    SQL.get_or_init(|| {
        format!(
            "{projection}{head}{eligible}{tail}",
            projection = card_projection!(),
            head = concat!(
                r#"
                    FROM (
                        WITH "#,
                live_snapshots_cte!("'github'"),
                r#",
                        per_repository AS (
                            SELECT DISTINCT ON (provider, owner, repo)
                                id, total_code, total_files, top_language, stars, access_count, created_at
                            FROM "#,
            ),
            eligible = eligible_reports!("'github'"),
            tail = r#" reports
                            ORDER BY provider, owner, repo, created_at DESC, id
                        ),
                        codebases AS (
                            SELECT * FROM per_repository
                            WHERE total_files >= $4
                              AND COALESCE(top_language, '') <> ALL({formats}::text[])
                        ),
                        -- Only a codebase at or above the floor can be a copy or
                        -- its source, so the comparison is a self-join of the
                        -- large ones (424 rows squared on the production corpus),
                        -- not a probe of every codebase for each of them.
                        large AS MATERIALIZED (
                            SELECT * FROM codebases WHERE total_code >= {copy_floor}
                        ),
                        -- The row comparison ends in `id`, so no codebase
                        -- matches itself.
                        copies AS (
                            SELECT c.id
                            FROM large c
                            JOIN large o
                              ON o.top_language IS NOT DISTINCT FROM c.top_language
                             AND o.total_code BETWEEN c.total_code * (1 - {tolerance})
                                                 AND c.total_code * (1 + {tolerance})
                             AND (COALESCE(o.stars, -1), o.access_count, o.total_code, o.id)
                                 > (COALESCE(c.stars, -1), c.access_count, c.total_code, c.id)
                        )
                        -- A join rather than `NOT EXISTS`: under `OR`, Postgres
                        -- re-runs an EXISTS subquery for every large codebase
                        -- instead of hashing it once.
                        SELECT c.id, c.total_code, c.created_at
                        FROM codebases c
                        LEFT JOIN copies copy ON copy.id = c.id
                        WHERE c.total_code < {copy_floor} OR copy.id IS NULL
                        ORDER BY total_code DESC, created_at DESC, id
                        LIMIT $1 OFFSET $2
                    ) page
                    JOIN reports r ON r.id = page.id
                    ORDER BY page.total_code DESC, page.created_at DESC, page.id
                    "#
        )
        .replace("{formats}", data_language_array_sql())
        .replace("{copy_floor}", &MONOLITH_COPY_FLOOR_CODE_LINES.to_string())
        .replace("{tolerance}", &format!("{:.4}", MONOLITH_COPY_TOLERANCE))
    })
    .as_str()
}

/// Builds the "read a report and maybe bump its access counter" statement.
///
/// Access counting is throttled to once an hour per report, so on any popular
/// report the `UPDATE ... RETURNING` matches zero rows almost every time and the
/// old code then had to issue a second `SELECT`: two round trips on the hottest
/// read path in the service, for one row.
///
/// A data-modifying CTE collapses that into one. Postgres runs the CTE exactly
/// once and to completion whether or not the outer query reads from it, and every
/// sub-statement sees the same snapshot, so the fallback arm reads the same body
/// the update would have returned. `NOT EXISTS (SELECT 1 FROM touched)` makes the
/// two arms mutually exclusive, so the result is still zero or one row.
///
/// `update_predicate` and `select_predicate` differ only because the cache-key
/// lookup has to resolve the primary key before it can update by it.
fn throttled_fetch_sql(body_expr: &str, update_predicate: &str, select_predicate: &str) -> String {
    format!(
        r#"
        WITH touched AS (
            UPDATE reports
            SET last_accessed_at = NOW(), access_count = access_count + 1
            WHERE {update_predicate}
            AND last_accessed_at < NOW() - INTERVAL '1 hour'
            RETURNING {body_expr} AS body
        )
        SELECT body FROM touched
        UNION ALL
        SELECT {body_expr} AS body
        FROM reports
        WHERE {select_predicate}
        AND NOT EXISTS (SELECT 1 FROM touched)
        "#
    )
}

/// A SQL expression rendering `body` as the JSON `/api/reports/{id}` has always
/// returned: the stored document plus the completion fills that deserializing
/// into `Report` used to materialize for fields carrying `#[serde(default)]`.
///
/// The defaults are serialized from the Rust types rather than hand-written, so
/// they cannot drift away from what deserialization would have produced.
fn normalized_report_body_expr() -> &'static str {
    static EXPR: OnceLock<String> = OnceLock::new();
    EXPR.get_or_init(|| {
        // `analysisOptions` fills must mirror serde exactly: the raw-JSON
        // passthrough this expression serves is pinned field-for-field
        // against the parse-into-Report-and-re-serialize path
        // (`raw_passthrough_matches_the_parsed_path_field_for_field`), so the
        // two can never disagree. When the key is absent, `Report`'s
        // field-level #[serde(default)] runs `AnalysisOptions::default()`;
        // when the key is present but incomplete, the field defaults inside
        // `AnalysisOptions` apply instead. Since the 2026-11 profile
        // unification both flavours fill the canonical exclusion set (before,
        // the incomplete flavour filled `true`) — so pre-toggle rows, whose
        // counts are all-inclusive, now *echo* with the canonical spelling.
        // That echo is display-only: the `options_canonical` trigger keeps
        // such rows out of the canonical SEO selection by comparing the
        // stored (incomplete) JSON against the pinned canonical one, which
        // never matches — the database, not the echo, is the guard.
        let absent = serde_json::to_string(&AnalysisOptions::default()).expect("options serialize");
        let partial = serde_json::to_string(
            &serde_json::from_str::<AnalysisOptions>("{}").expect("empty options deserialize"),
        )
        .expect("options serialize");
        format!(
            r#"(
                jsonb_build_object('analysisKey', '')
                || body
                || jsonb_build_object(
                       'repository',
                       jsonb_build_object('provider', 'github')
                       || COALESCE(body->'repository', '{{}}'::jsonb)
                   )
                || CASE WHEN body ? 'analysisOptions'
                        THEN jsonb_build_object(
                                 'analysisOptions',
                                 '{partial}'::jsonb || (body->'analysisOptions')
                             )
                        ELSE jsonb_build_object('analysisOptions', '{absent}'::jsonb)
                   END
            )::text"#
        )
    })
    .as_str()
}

fn row_to_report_card(row: sqlx::postgres::PgRow) -> anyhow::Result<ReportCard> {
    let provider: String = row.try_get("provider")?;
    let generated_at: String = row.try_get("generated_at")?;
    let duration_ms: String = row.try_get("duration_ms")?;
    let analysis_options: Option<String> = row.try_get("analysis_options")?;
    let counting_policy: Option<String> = row.try_get("counting_policy")?;
    let total: String = row.try_get("total")?;
    let languages: String = row.try_get("languages")?;
    let language_count: Option<i32> = row.try_get("language_count")?;
    let languages: Vec<LanguageReport> = serde_json::from_str(&languages)?;

    Ok(ReportCard {
        report_id: row.try_get("report_id")?,
        provider: provider_from_str(&provider)
            .ok_or_else(|| anyhow::anyhow!("unknown provider in database: {provider}"))?,
        owner: row.try_get("owner")?,
        repo: row.try_get("repo")?,
        ref_name: row.try_get("ref_name")?,
        commit_sha: row.try_get("commit_sha")?,
        generated_at: DateTime::parse_from_rfc3339(&generated_at)?.with_timezone(&Utc),
        duration_ms: duration_ms.parse()?,
        tokei_version: row.try_get("tokei_version")?,
        analysis_key: row.try_get("analysis_key")?,
        // `::text` on a missing jsonb key yields SQL NULL, on an explicit
        // JSON null the text "null"; `Option<AnalysisOptions>` handles both.
        analysis_options: analysis_options
            .map(|json| serde_json::from_str(&json))
            .transpose()?,
        counting_policy: counting_policy
            .map(|json| serde_json::from_str(&json))
            .transpose()?,
        total: serde_json::from_str(&total)?,
        stars: row.try_get("stars").ok().flatten(),
        // Maintained by the reports_materialize_stats trigger, so it is only NULL
        // if a row escaped both the trigger and the backfill. The projected slice
        // is the best available fallback and is exact whenever the report has at
        // most SEO_CARD_LANGUAGES languages.
        language_count: language_count
            .map(|count| count as usize)
            .unwrap_or(languages.len()),
        languages,
    })
}

/// One sitemap row: everything `/api/seo/sitemap` needs, and nothing else.
#[derive(Clone, Debug)]
pub struct SitemapRow {
    pub provider: RepositoryProvider,
    pub owner: String,
    pub repo: String,
    pub lastmod: NaiveDate,
    /// The report's measured totals, from the trigger-maintained stat columns.
    /// The edge sitemap filter drops zero-value entries using these.
    pub total_files: i64,
    pub total_lines: i64,
    pub total_code: i64,
    /// The repository's GitHub star count when it was analyzed. NULL when the
    /// report was stored without one; the sitemap then files it under the
    /// long tail rather than guessing.
    pub stars: Option<i64>,
}

/// One language of the per-language leaderboard index.
#[derive(Clone, Debug)]
pub struct LanguageStat {
    pub language: String,
    pub repositories: i64,
    pub code: i64,
    pub lines: i64,
    /// When the newest report on this language's board was generated.
    pub last_report_at: Option<DateTime<Utc>>,
}

/// The most repositories one language leaderboard lists.
pub const LANGUAGE_LEADERBOARD_LIMIT: i64 = 50;

/// One row of a language leaderboard: a repository whose primary programming
/// language is the page's language.
#[derive(Clone, Debug)]
pub struct LanguageReportRow {
    pub owner: String,
    pub repo: String,
    pub total_files: i64,
    pub total_lines: i64,
    pub total_code: i64,
    /// Code lines in the page's language alone (the rest of the repository may
    /// be written in others).
    pub language_code: i64,
    pub stars: Option<i64>,
    pub top_language: Option<String>,
    pub generated_at: String,
}

/// One "similar repositories" row: repository identity plus the materialized
/// size columns the report-page interlinking module displays.
#[derive(Clone, Debug)]
pub struct RelatedReportRow {
    pub provider: RepositoryProvider,
    pub owner: String,
    pub repo: String,
    pub top_language: Option<String>,
    pub total_code: Option<i64>,
    pub total_lines: Option<i64>,
}

/// One repository in the [`Store::related_candidates`] pool.
#[derive(Clone, Debug)]
pub struct RelatedCandidate {
    pub owner: String,
    pub repo: String,
    pub top_language: Option<String>,
    pub total_code: Option<i64>,
    pub total_lines: Option<i64>,
    pub created_at: DateTime<Utc>,
    /// Whether search engines may index this repository's report page.
    pub indexable: bool,
}

/// Repositories similar to a given one, for the "similar repositories"
/// interlinking module on report pages, ranked from a
/// [`Store::related_candidates`] pool.
///
/// Indexable reports come first, so the module links to pages search engines
/// keep; the rest only fill the list when there are too few. Within each tier
/// similarity is deterministic: same top language first, then closest
/// total code size, then largest, newest, and finally owner/repo name so
/// ties never reorder between requests. When the repository itself has no
/// top language (or no size), the ranking degrades to that same order
/// rather than returning nothing.
///
/// Quality guards against the failure modes seen on real data:
/// - Self-exclusion is case-insensitive (`Facebook/React` vs
///   `facebook/react` are the same repository as far as GitHub is
///   concerned).
/// - Mirrors and renamed copies of the source repo carry an identical
///   `(total_code, total_lines)` signature and are excluded outright.
/// - More generally, at most one repository survives per distinct
///   `(total_code, total_lines)` signature: several repos of exactly the
///   same size add link-farm noise, not variety. The survivor is the one the
///   ranking below puts first.
/// - Size distance is relative (`|ln(code) - ln(source)|`) so a
///   1k-line source is not recommended a 300k-line monolith just because
///   the absolute difference to some tiny repo happened to be smaller.
///
/// Below the tier, this is the ranking the SQL version of this query applied,
/// key for key.
/// The final owner/repo tie-break compares bytes where Postgres used the
/// database collation; it only decides between two repositories of the same
/// language, size signature and creation microsecond.
#[allow(clippy::too_many_arguments)]
pub fn rank_related(
    candidates: &[RelatedCandidate],
    provider: RepositoryProvider,
    owner: &str,
    repo: &str,
    top_language: Option<&str>,
    total_code: i64,
    total_lines: i64,
    limit: i64,
) -> Vec<RelatedReportRow> {
    fn same_name(a: &str, b: &str) -> bool {
        if a.is_ascii() && b.is_ascii() {
            a.eq_ignore_ascii_case(b)
        } else {
            a.to_lowercase() == b.to_lowercase()
        }
    }
    // The two computed keys, once per candidate rather than once per comparison.
    struct Ranked<'a> {
        same_language: bool,
        distance: f64,
        candidate: &'a RelatedCandidate,
    }
    let source_size = (total_code.max(1) as f64).ln();
    let rank = |a: &Ranked, b: &Ranked| {
        let (x, y) = (a.candidate, b.candidate);
        y.indexable
            .cmp(&x.indexable)
            .then_with(|| b.same_language.cmp(&a.same_language))
            .then_with(|| a.distance.total_cmp(&b.distance))
            // `total_lines DESC NULLS LAST`
            .then_with(|| match (x.total_lines, y.total_lines) {
                (Some(a), Some(b)) => b.cmp(&a),
                (a, b) => a.is_none().cmp(&b.is_none()),
            })
            .then_with(|| y.created_at.cmp(&x.created_at))
            .then_with(|| x.owner.cmp(&y.owner))
            .then_with(|| x.repo.cmp(&y.repo))
    };

    let mut survivors: std::collections::HashMap<(Option<i64>, Option<i64>), Ranked> =
        std::collections::HashMap::new();
    for candidate in candidates {
        let is_source = same_name(&candidate.owner, owner) && same_name(&candidate.repo, repo);
        // NULL-safe mirror exclusion: an unknown size never matches.
        let is_mirror =
            candidate.total_code == Some(total_code) && candidate.total_lines == Some(total_lines);
        if is_source || is_mirror {
            continue;
        }
        let ranked = Ranked {
            same_language: top_language.is_some()
                && candidate.top_language.as_deref() == top_language,
            distance: ((candidate.total_code.unwrap_or(0).max(1) as f64).ln() - source_size).abs(),
            candidate,
        };
        match survivors.entry((candidate.total_code, candidate.total_lines)) {
            std::collections::hash_map::Entry::Occupied(mut kept) => {
                if rank(&ranked, kept.get()).is_lt() {
                    kept.insert(ranked);
                }
            }
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert(ranked);
            }
        }
    }
    let mut ranked: Vec<Ranked> = survivors.into_values().collect();
    let limit = limit.clamp(1, 24) as usize;
    if ranked.len() > limit {
        ranked.select_nth_unstable_by(limit - 1, rank);
        ranked.truncate(limit);
    }
    ranked.sort_by(rank);
    ranked
        .into_iter()
        .map(|Ranked { candidate, .. }| RelatedReportRow {
            provider,
            owner: candidate.owner.clone(),
            repo: candidate.repo.clone(),
            top_language: candidate.top_language.clone(),
            total_code: candidate.total_code,
            total_lines: candidate.total_lines,
        })
        .collect()
}

#[derive(Clone, Copy, Debug)]
struct ReportCacheKey<'a> {
    provider: RepositoryProvider,
    owner: &'a str,
    repo: &'a str,
    commit_sha: &'a str,
    tokei_version: &'a str,
}

#[derive(Clone, Copy, Debug)]
pub struct JobKey<'a> {
    pub provider: RepositoryProvider,
    pub owner: &'a str,
    pub repo: &'a str,
    pub commit_sha: &'a str,
    pub tokei_version: &'a str,
    pub source: AnalysisSource,
}

#[derive(Clone, Copy, Debug)]
pub struct CleanupConfig {
    pub job_retention_completed_days: i64,
    pub job_retention_stale_hours: i64,
    pub report_min_retention_days: i64,
    pub report_max_rows: i64,
    pub report_cleanup_batch_size: i64,
}

impl Default for CleanupConfig {
    fn default() -> Self {
        Self {
            job_retention_completed_days: 1,
            job_retention_stale_hours: 6,
            report_min_retention_days: 30,
            report_max_rows: 20_000,
            report_cleanup_batch_size: 1_000,
        }
    }
}

#[cfg(test)]
#[derive(Debug, PartialEq, Eq)]
struct ReportStatColumns {
    total_lines: Option<i64>,
    total_code: Option<i64>,
    total_files: Option<i64>,
    language_count: Option<i32>,
    top_language: Option<String>,
}

#[derive(Default, Debug)]
pub struct CleanupStats {
    pub skipped_locked: bool,
    pub completed_jobs_deleted: u64,
    pub stale_jobs_deleted: u64,
    pub expired_reports_deleted: u64,
    pub cold_reports_deleted: u64,
}

fn row_to_job(row: sqlx::postgres::PgRow) -> anyhow::Result<JobRecord> {
    let id: Uuid = row.try_get("id")?;
    let status: String = row.try_get("status")?;
    let error: Option<String> = row.try_get("error")?;
    let created_at: DateTime<Utc> = row.try_get("created_at")?;
    let updated_at: DateTime<Utc> = row.try_get("updated_at")?;

    Ok(JobRecord {
        id,
        status: status_from_str(&status)?,
        report_id: row.try_get("report_id")?,
        error: error
            .map(|value| serde_json::from_str::<ApiErrorBody>(&value))
            .transpose()?,
        created_at,
        updated_at,
    })
}

/// The outcome of a guarded status transition on a `jobs` row.
///
/// [`JobTransition::Refused`] means the row was not in a state the transition
/// accepts — it had already finished, been reclaimed as abandoned, or never
/// existed — so nothing was written and the row's current state remains
/// authoritative. Callers must not mistake a refusal for success.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobTransition {
    /// The row was in an accepted source state and now carries the new status.
    Applied,
    /// The write was skipped: the row was not in any accepted source state.
    Refused,
}

fn status_to_str(status: &JobStatus) -> &'static str {
    match status {
        JobStatus::Queued => "queued",
        JobStatus::Running => "running",
        JobStatus::Completed => "completed",
        JobStatus::Failed => "failed",
    }
}

fn status_from_str(status: &str) -> anyhow::Result<JobStatus> {
    match status {
        "queued" => Ok(JobStatus::Queued),
        "running" => Ok(JobStatus::Running),
        "completed" => Ok(JobStatus::Completed),
        "failed" => Ok(JobStatus::Failed),
        _ => anyhow::bail!("invalid job status in database: {status}"),
    }
}

pub fn provider_to_str(provider: &RepositoryProvider) -> &'static str {
    match provider {
        RepositoryProvider::GitHub => "github",
        RepositoryProvider::GitLab => "gitlab",
    }
}

pub fn provider_from_str(provider: &str) -> Option<RepositoryProvider> {
    match provider {
        "github" => Some(RepositoryProvider::GitHub),
        "gitlab" => Some(RepositoryProvider::GitLab),
        _ => None,
    }
}

pub fn source_to_str(source: &AnalysisSource) -> &'static str {
    match source {
        AnalysisSource::Web => "web",
        AnalysisSource::Extension => "extension",
        AnalysisSource::GitHubAction => "github_action",
        AnalysisSource::Cli => "cli",
        AnalysisSource::Mcp => "mcp",
        AnalysisSource::Api => "api",
        AnalysisSource::Seed => "seed",
        AnalysisSource::GitHubTrending => "github_trending",
        AnalysisSource::SlocBackfill => "sloc_backfill",
        AnalysisSource::Unknown => "unknown",
    }
}

fn source_from_str(source: &str) -> AnalysisSource {
    match source {
        "web" => AnalysisSource::Web,
        "extension" => AnalysisSource::Extension,
        "github_action" => AnalysisSource::GitHubAction,
        "cli" => AnalysisSource::Cli,
        "mcp" => AnalysisSource::Mcp,
        "api" => AnalysisSource::Api,
        "seed" => AnalysisSource::Seed,
        "github_trending" => AnalysisSource::GitHubTrending,
        "sloc_backfill" => AnalysisSource::SlocBackfill,
        _ => AnalysisSource::Unknown,
    }
}

fn growth_repository_stat(card: &ReportCard) -> GrowthRepositoryStat {
    GrowthRepositoryStat {
        provider: card.provider,
        owner: card.owner.clone(),
        repo: card.repo.clone(),
        public_path: crate::seo::repository_public_path(card.provider, &card.owner, &card.repo),
        // Derived from the row's identity, not the stored body: the body's
        // `htmlUrl` can carry a pre-/post-rename spelling that disagrees with
        // the owner/repo this row (and its page) is filed under.
        html_url: crate::seo::repository_html_url(card.provider, &card.owner, &card.repo),
        ref_name: card.ref_name.clone(),
        generated_at: card.generated_at,
        total: card.total.clone(),
        top_language: card.languages.first().map(|language| language.name.clone()),
    }
}

fn is_active_job_key_conflict(error: &anyhow::Error) -> bool {
    let Some(sqlx::Error::Database(database_error)) = error.downcast_ref::<sqlx::Error>() else {
        return false;
    };

    database_error.code().as_deref() == Some("23505")
        && database_error.constraint() == Some("idx_jobs_active_key_unique")
}

#[cfg(test)]
mod tests {
    use super::{CleanupConfig, JobKey, JobTransition, ReportCard, Store};
    use crate::models::{
        AnalysisOptions, AnalysisSource, ApiErrorBody, JobStatus, LanguageReport, LanguageStats,
        Report, Repository, RepositoryProvider,
    };
    use chrono::{Duration, Utc};
    use sqlx::postgres::PgPoolOptions;
    use std::ops::Deref;
    use uuid::Uuid;

    #[tokio::test]
    async fn cached_report_marks_report_as_cached() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let mut report = test_report("report-cached", &owner, 100);
        report.cached = false;
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();

        let cached = store
            .cached_report(&owner, "count", "abc123", "tokei-test:default")
            .await
            .unwrap()
            .unwrap();

        assert!(cached.cached);
        assert_eq!(cached.total.code, 100);
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn save_report_replaces_existing_cache_record() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        store
            .save_report(
                &test_report("report-upsert-1", &owner, 100),
                AnalysisSource::Unknown,
            )
            .await
            .unwrap();
        store
            .save_report(
                &test_report("report-upsert-2", &owner, 250),
                AnalysisSource::Unknown,
            )
            .await
            .unwrap();

        let cached = store
            .cached_report(&owner, "count", "abc123", "tokei-test:default")
            .await
            .unwrap()
            .unwrap();

        assert_eq!(cached.total.code, 250);
        assert_eq!(cached.id, "report-upsert-2");
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn the_same_report_id_cannot_be_overwritten_with_different_counts() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        store
            .save_report(
                &test_report("fixed-id", &owner, 100),
                AnalysisSource::Unknown,
            )
            .await
            .unwrap();
        assert!(store
            .save_report(
                &test_report("fixed-id", &owner, 250),
                AnalysisSource::Unknown
            )
            .await
            .is_err());
        assert_eq!(
            store.report("fixed-id").await.unwrap().unwrap().total.code,
            100
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn report_returns_by_id_and_tracks_access() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let report = test_report("report-by-id", &owner, 100);
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();
        store
            .force_report_access_metadata(&report.id, Utc::now() - Duration::hours(2), 3)
            .await
            .unwrap();

        let loaded = store.report(&report.id).await.unwrap().unwrap();
        let (_, access_count) = store.report_access_metadata(&report.id).await.unwrap();

        assert_eq!(loaded.id, report.id);
        assert_eq!(access_count, 4);
        store.drop_schema().await;
    }

    /// The CTE that merged the two round trips must not change the throttle:
    /// a read inside the hour returns the body but leaves the counter alone.
    #[tokio::test]
    async fn report_read_within_the_hour_does_not_bump_the_access_count() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let report = test_report("report-throttle-inside", &owner, 100);
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();
        let touched_at = Utc::now() - Duration::minutes(30);
        store
            .force_report_access_metadata(&report.id, touched_at, 5)
            .await
            .unwrap();

        let loaded = store.report(&report.id).await.unwrap().unwrap();
        let json = store.report_json(&report.id).await.unwrap().unwrap();
        let (last_accessed_at, access_count) =
            store.report_access_metadata(&report.id).await.unwrap();

        assert_eq!(loaded.id, report.id);
        assert!(json.contains("report-throttle-inside"));
        assert_eq!(access_count, 5, "still inside the throttle window");
        assert_eq!(
            last_accessed_at.timestamp_millis(),
            touched_at.timestamp_millis(),
            "last_accessed_at must not move either"
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn report_read_after_the_hour_bumps_the_access_count_once() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let report = test_report("report-throttle-outside", &owner, 100);
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();
        store
            .force_report_access_metadata(&report.id, Utc::now() - Duration::hours(2), 5)
            .await
            .unwrap();

        assert!(store.report(&report.id).await.unwrap().is_some());
        let (_, after_first) = store.report_access_metadata(&report.id).await.unwrap();
        // The first read reset the clock, so the immediate second read is throttled.
        assert!(store.report_json(&report.id).await.unwrap().is_some());
        let (_, after_second) = store.report_access_metadata(&report.id).await.unwrap();

        assert_eq!(after_first, 6);
        assert_eq!(after_second, 6);
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn cached_report_lookup_throttles_the_same_way() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let report = test_report("report-throttle-key", &owner, 100);
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();
        store
            .force_report_access_metadata(&report.id, Utc::now() - Duration::minutes(30), 2)
            .await
            .unwrap();

        assert!(store
            .cached_report(&owner, "count", "abc123", "tokei-test:default")
            .await
            .unwrap()
            .is_some());
        let (_, inside) = store.report_access_metadata(&report.id).await.unwrap();

        store
            .force_report_access_metadata(&report.id, Utc::now() - Duration::hours(2), 2)
            .await
            .unwrap();
        assert!(store
            .cached_report(&owner, "count", "abc123", "tokei-test:default")
            .await
            .unwrap()
            .is_some());
        let (_, outside) = store.report_access_metadata(&report.id).await.unwrap();

        assert_eq!(inside, 2, "within the hour: no increment");
        assert_eq!(outside, 3, "after the hour: exactly one increment");
        store.drop_schema().await;
    }

    /// A miss must stay a miss: the CTE's fallback arm cannot invent a row.
    #[tokio::test]
    async fn missing_report_returns_none_from_both_read_paths() {
        let Some(store) = test_store().await else {
            return;
        };

        assert!(store.report("no-such-report").await.unwrap().is_none());
        assert!(store.report_json("no-such-report").await.unwrap().is_none());
        assert!(store
            .cached_report("nobody", "nothing", "deadbeef", "tokei-test:default")
            .await
            .unwrap()
            .is_none());
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn growth_stats_aggregate_public_reports() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let first = test_report("report-growth-1", &owner, 100);
        let mut second = test_report("report-growth-2", &owner, 250);
        second.commit_sha = "def456".to_string();
        store
            .save_report(&first, AnalysisSource::Web)
            .await
            .unwrap();
        store
            .save_report(&second, AnalysisSource::Extension)
            .await
            .unwrap();

        let stats = store.growth_stats().await.unwrap();

        assert_eq!(stats.totals.reports_generated, 2);
        assert_eq!(stats.totals.repositories_analyzed, 1);
        assert_eq!(stats.totals.code_lines_counted, 350);
        assert_eq!(stats.windows.reports_30d, 2);
        assert_eq!(stats.sources.iter().map(|row| row.reports).sum::<i64>(), 2);
        assert!(stats.languages.iter().any(|row| row.language == "Rust"));
        assert_eq!(stats.top_repositories.len(), 1);
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn saved_report_materializes_stat_columns_from_body() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let mut report = test_report("report-stats", &owner, 100);
        report.languages.push(LanguageReport {
            name: "TOML".to_string(),
            stats: LanguageStats {
                files: 2,
                lines: 20,
                code: 15,
                comments: 3,
                blanks: 2,
            },
            children: Vec::new(),
        });
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();

        let columns = store.report_stat_columns(&report.id).await.unwrap();

        assert_eq!(columns.total_lines, Some(report.total.lines as i64));
        assert_eq!(columns.total_code, Some(report.total.code as i64));
        assert_eq!(columns.total_files, Some(report.total.files as i64));
        assert_eq!(columns.language_count, Some(2));
        assert_eq!(columns.top_language.as_deref(), Some("Rust"));
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn upsert_refreshes_stat_columns() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        store
            .save_report(
                &test_report("report-stats-v1", &owner, 100),
                AnalysisSource::Unknown,
            )
            .await
            .unwrap();
        store
            .save_report(
                &test_report("report-stats-v2", &owner, 999),
                AnalysisSource::Unknown,
            )
            .await
            .unwrap();

        let columns = store.report_stat_columns("report-stats-v2").await.unwrap();

        assert_eq!(columns.total_code, Some(999));
        assert_eq!(columns.total_lines, Some(1009));
        store.drop_schema().await;
    }

    /// The rolling-deploy case: a binary that predates these columns writes only
    /// `body`. The trigger has to keep the projection honest anyway, otherwise
    /// `ORDER BY total_lines DESC` silently ranks that row with a stale value.
    #[tokio::test]
    async fn body_only_write_still_refreshes_stat_columns() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let report = test_report("report-stats-legacy-writer", &owner, 100);
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();

        let mut rewritten = test_report("report-stats-legacy-writer", &owner, 4_242);
        rewritten.languages[0].name = "Zig".to_string();
        store
            .force_report_body(&report.id, &serde_json::to_string(&rewritten).unwrap())
            .await
            .unwrap();

        let columns = store.report_stat_columns(&report.id).await.unwrap();

        assert_eq!(columns.total_code, Some(4_242));
        assert_eq!(columns.top_language.as_deref(), Some("Zig"));
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn backfill_fills_rows_whose_stat_columns_are_null() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let report = test_report("report-stats-backfill", &owner, 777);
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();
        store.clear_report_stat_columns(&report.id).await.unwrap();
        assert_eq!(
            store
                .report_stat_columns(&report.id)
                .await
                .unwrap()
                .total_lines,
            None
        );

        let backfilled = store.backfill_report_stats().await.unwrap();

        assert_eq!(backfilled, 1);
        let columns = store.report_stat_columns(&report.id).await.unwrap();
        assert_eq!(columns.total_code, Some(777));
        assert_eq!(columns.language_count, Some(1));
        // Idempotent: a second pass has nothing left to do.
        assert_eq!(store.backfill_report_stats().await.unwrap(), 0);
        store.drop_schema().await;
    }

    /// The access-count touch must not fire the trigger, otherwise every cached
    /// read pays to detoast the report body.
    #[tokio::test]
    async fn access_touch_does_not_fire_the_stat_trigger() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let report = test_report("report-stats-untouched", &owner, 100);
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();
        store.clear_report_stat_columns(&report.id).await.unwrap();

        store
            .force_report_access_metadata(&report.id, Utc::now() - Duration::hours(2), 1)
            .await
            .unwrap();
        assert!(store.report(&report.id).await.unwrap().is_some());

        assert_eq!(
            store
                .report_stat_columns(&report.id)
                .await
                .unwrap()
                .total_lines,
            None,
            "an UPDATE that does not set body must not re-derive the columns"
        );
        store.drop_schema().await;
    }

    /// The SQL-side projection has to agree with what deserializing the whole
    /// report and slicing it in Rust used to produce -- including keeping the
    /// *full* language count next to the truncated language list.
    #[tokio::test]
    async fn projected_card_matches_the_in_memory_projection() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let mut report = test_report("report-card", &owner, 100);
        report.languages = (0..20)
            .map(|index| LanguageReport {
                name: format!("Lang{index:02}"),
                stats: LanguageStats {
                    files: index + 1,
                    lines: (index + 1) * 100,
                    code: (index + 1) * 70,
                    comments: (index + 1) * 20,
                    blanks: (index + 1) * 10,
                },
                children: vec![LanguageReport {
                    name: format!("Child{index:02}"),
                    stats: LanguageStats::default(),
                    children: Vec::new(),
                }],
            })
            .collect();
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();

        let expected = ReportCard::from(&report);
        let cards = store.recent_reports(10, 0).await.unwrap();
        let actual = cards.first().expect("one card");

        assert_eq!(actual.provider, expected.provider);
        assert_eq!(actual.owner, expected.owner);
        assert_eq!(actual.repo, expected.repo);
        assert_eq!(actual.ref_name, expected.ref_name);
        assert_eq!(actual.commit_sha, expected.commit_sha);
        assert_eq!(actual.generated_at, expected.generated_at);
        assert_eq!(actual.duration_ms, expected.duration_ms);
        assert_eq!(actual.tokei_version, expected.tokei_version);
        assert_eq!(actual.analysis_key, expected.analysis_key);
        assert_eq!(actual.analysis_options, expected.analysis_options);
        assert_eq!(
            serde_json::to_value(&actual.total).unwrap(),
            serde_json::to_value(&expected.total).unwrap()
        );
        assert_eq!(
            actual.language_count, 20,
            "full count, not the slice length"
        );
        assert_eq!(actual.languages.len(), super::SEO_CARD_LANGUAGES);
        assert_eq!(
            serde_json::to_value(&actual.languages).unwrap(),
            serde_json::to_value(&expected.languages).unwrap(),
            "SQL-side slice must match iter().take(SEO_CARD_LANGUAGES), children included"
        );
        store.drop_schema().await;
    }

    /// A report with no languages at all must not blow up the `jsonb_agg`
    /// projection, and must come back with an empty list rather than SQL NULL.
    #[tokio::test]
    async fn projected_card_handles_a_report_with_no_languages() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let mut report = test_report("report-card-empty", &owner, 0);
        report.languages = Vec::new();
        report.total = LanguageStats::default();
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();

        assert!(store.recent_reports(10, 0).await.unwrap().is_empty());
        let card = store
            .latest_report_card(RepositoryProvider::GitHub, &owner, "count")
            .await
            .unwrap()
            .unwrap();
        assert!(card.languages.is_empty());
        assert_eq!(card.language_count, 0);
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn public_lists_filter_before_paging_and_rank_by_code() {
        let Some(store) = test_store().await else {
            return;
        };
        let mut code = test_report("code-heavy", "code-heavy", 100);
        code.total.files = 5;
        let mut comments = test_report("comments-heavy", "comments-heavy", 50);
        comments.total.files = 5;
        comments.total.lines = 10_000;
        let mut tiny = test_report("tiny", "tiny", 100_000);
        tiny.total.files = 4;
        for report in [&code, &comments, &tiny] {
            store
                .save_report(report, AnalysisSource::Web)
                .await
                .unwrap();
        }
        let monoliths = store.monolith_reports(1, 0).await.unwrap();
        assert_eq!(monoliths[0].owner, "code-heavy");
        assert_eq!(
            store.monolith_reports(1, 1).await.unwrap()[0].owner,
            "comments-heavy"
        );
        assert!(store.monolith_reports(1, 2).await.unwrap().is_empty());
        for order in [super::ReportOrder::Recent, super::ReportOrder::Popular] {
            let page = store.report_cards(order, 2, 0).await.unwrap();
            assert_eq!(page.len(), 2);
            assert!(page.iter().all(|card| card.total.files >= 5));
        }
        // A newer undersized snapshot must not revive the older eligible one.
        let mut latest = code.clone();
        latest.id = "code-heavy-small".to_string();
        latest.commit_sha = "newer".to_string();
        latest.generated_at += Duration::seconds(1);
        latest.total.files = 1;
        store
            .save_report(&latest, AnalysisSource::Web)
            .await
            .unwrap();
        assert_eq!(store.monolith_reports(10, 0).await.unwrap().len(), 1);
        store.drop_schema().await;
    }

    /// A canonical report with the given star count and per-language code
    /// lines, with totals that agree with the language list.
    fn report_with_languages(
        id: &str,
        owner: &str,
        stars: Option<u64>,
        languages: &[(&str, usize)],
    ) -> Report {
        let code: usize = languages.iter().map(|(_, code)| code).sum();
        let mut report = test_report(id, owner, code);
        report.repository.stars = stars;
        report.languages = languages
            .iter()
            .map(|(name, code)| LanguageReport {
                name: (*name).to_string(),
                stats: LanguageStats {
                    files: 1,
                    lines: code + 1,
                    code: *code,
                    comments: 0,
                    blanks: 1,
                },
                children: Vec::new(),
            })
            .collect();
        report
    }

    async fn popularity_columns(store: &TestStore, id: &str) -> (Option<i64>, Option<String>) {
        sqlx::query_as("SELECT stars::bigint, primary_language FROM reports WHERE id = $1")
            .bind(id)
            .fetch_one(&store.store.pool)
            .await
            .unwrap()
    }

    /// The star count and the primary programming language are materialized
    /// when a report is written, and the backfill restores them for rows that
    /// predate the columns.
    #[tokio::test]
    async fn popularity_columns_follow_the_report_body() {
        let Some(store) = test_store().await else {
            return;
        };
        let reports = [
            report_with_languages(
                "stars-known",
                "known",
                Some(1_200),
                &[("Rust", 90), ("JSON", 40)],
            ),
            // A data format outweighs the programming language: the
            // repository is still filed under the programming language.
            report_with_languages(
                "stars-data-heavy",
                "dataheavy",
                Some(0),
                &[("JSON", 60), ("TypeScript", 30)],
            ),
            // No star count and no programming language: both stay unknown.
            report_with_languages(
                "stars-unknown",
                "unknown",
                None,
                &[("YAML", 50), ("Markdown", 5)],
            ),
        ];
        for report in &reports {
            store
                .save_report(report, AnalysisSource::Web)
                .await
                .unwrap();
        }
        assert_eq!(
            popularity_columns(&store, "stars-known").await,
            (Some(1_200), Some("Rust".to_string()))
        );
        assert_eq!(
            popularity_columns(&store, "stars-data-heavy").await,
            (Some(0), Some("TypeScript".to_string()))
        );
        assert_eq!(
            popularity_columns(&store, "stars-unknown").await,
            (None, None)
        );

        // A malformed star value must not fail the write; it reads as unknown.
        sqlx::query(
            r#"
            INSERT INTO reports (id, provider, owner, repo, commit_sha, tokei_version, body)
            VALUES ('stars-malformed', 'github', 'malformed', 'count', 'abc123', 'tokei-test',
                    '{"repository": {"owner": "malformed", "name": "count", "htmlUrl": "https://github.com/malformed/count", "stars": "12x", "provider": "github"},
                      "refName": "main", "commitSha": "abc123", "generatedAt": "2026-11-24T00:00:00Z", "durationMs": 1, "cached": false,
                      "tokeiVersion": "tokei-test", "analysisOptions": {"ignoredDirs": [], "ignoredLanguages": [], "profile": "default", "includeDocs": false, "includeTests": false, "includeGenerated": false},
                      "languages": [{"name": "Go", "stats": {"files": 5, "lines": 10, "code": 5, "comments": 0, "blanks": 5}, "children": []}],
                      "total": {"files": 5, "lines": 10, "code": 5, "comments": 0, "blanks": 5}}')
            "#,
        )
        .execute(&store.store.pool)
        .await
        .unwrap();
        assert_eq!(
            popularity_columns(&store, "stars-malformed").await,
            (None, Some("Go".to_string()))
        );

        // Rows that predate the columns: both NULL until the backfill runs.
        sqlx::query("UPDATE reports SET stars = NULL, primary_language = NULL")
            .execute(&store.store.pool)
            .await
            .unwrap();
        assert_eq!(
            popularity_columns(&store, "stars-known").await,
            (None, None)
        );
        let visited = store.store.backfill_popularity_columns().await.unwrap();
        assert_eq!(visited, 4, "every row with a NULL column is visited");
        assert_eq!(
            popularity_columns(&store, "stars-known").await,
            (Some(1_200), Some("Rust".to_string()))
        );
        assert_eq!(
            popularity_columns(&store, "stars-data-heavy").await,
            (Some(0), Some("TypeScript".to_string()))
        );
        assert_eq!(
            popularity_columns(&store, "stars-unknown").await,
            (None, None)
        );
        assert_eq!(
            popularity_columns(&store, "stars-malformed").await,
            (None, Some("Go".to_string()))
        );

        // A star count that stays unknown leaves its column NULL, so the next
        // pass selects that row again: NULL cannot tell "no star count" from
        // "not filled yet". Rows with both columns filled are not revisited,
        // and a row an older binary wrote without them is picked up here.
        sqlx::query("UPDATE reports SET stars = 7 WHERE id = 'stars-data-heavy'")
            .execute(&store.store.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE reports SET stars = NULL WHERE id = 'stars-known'")
            .execute(&store.store.pool)
            .await
            .unwrap();
        let visited = store.store.backfill_popularity_columns().await.unwrap();
        assert_eq!(
            visited, 3,
            "the two unknown star counts and the cleared row"
        );
        assert_eq!(
            popularity_columns(&store, "stars-known").await,
            (Some(1_200), Some("Rust".to_string()))
        );
        assert_eq!(
            popularity_columns(&store, "stars-data-heavy").await,
            (Some(7), Some("TypeScript".to_string())),
            "a filled row is not rewritten"
        );
        assert_eq!(
            popularity_columns(&store, "stars-unknown").await,
            (None, None)
        );
        store.drop_schema().await;
    }

    /// /popular follows GitHub stars. Access activity is only the tie-break,
    /// so a repository its own author keeps opening cannot reach the top.
    #[tokio::test]
    async fn popular_ranks_by_stars_and_leaves_unknown_stars_last() {
        let Some(store) = test_store().await else {
            return;
        };
        for (id, owner, stars) in [
            ("popular-self", "self", Some(0)),
            ("popular-known", "known", Some(50)),
            ("popular-starred", "starred", Some(5_000)),
            ("popular-unknown", "unknown", None),
        ] {
            let report = report_with_languages(id, owner, stars, &[("Rust", 100)]);
            store
                .save_report(&report, AnalysisSource::Web)
                .await
                .unwrap();
        }
        // The author's own repository is the most opened by far.
        for (id, access_count) in [
            ("popular-self", 900),
            ("popular-known", 5),
            ("popular-starred", 1),
            ("popular-unknown", 99),
        ] {
            sqlx::query("UPDATE reports SET access_count = $1 WHERE id = $2")
                .bind(access_count)
                .bind(id)
                .execute(&store.store.pool)
                .await
                .unwrap();
        }
        let names: Vec<String> = store
            .popular_reports(10, 0)
            .await
            .unwrap()
            .into_iter()
            .map(|card| card.owner)
            .collect();
        assert_eq!(names, ["starred", "known", "self", "unknown"]);
        store.drop_schema().await;
    }

    /// The Hall of Monoliths lists code: a repository whose largest language
    /// is a data format is out, and of two very large same-language
    /// repositories within two percent of each other only the more starred
    /// one stays. Small look-alikes are left alone.
    #[tokio::test]
    async fn monolith_leaderboard_skips_data_dumps_and_copies() {
        let Some(store) = test_store().await else {
            return;
        };
        let reports = [
            report_with_languages(
                "monolith-kernel",
                "upstream",
                Some(150_000),
                &[("C", 32_000_000), ("C Header", 12_000_000)],
            ),
            // A copy of the kernel at a nearby commit: same top language, within two percent.
            report_with_languages(
                "monolith-copy",
                "mirror",
                Some(5),
                &[("C", 32_100_000), ("C Header", 12_000_000)],
            ),
            // A data dump larger than any of them.
            report_with_languages(
                "monolith-dump",
                "dump",
                Some(9_000),
                &[("JSON", 50_000_000), ("Python", 10)],
            ),
            report_with_languages(
                "monolith-rust",
                "rusty",
                Some(1_000),
                &[("Rust", 30_000_000)],
            ),
            // Two small C repositories one percent apart: both stay.
            report_with_languages("monolith-small-a", "smalla", Some(1), &[("C", 500_000)]),
            report_with_languages("monolith-small-b", "smallb", Some(2), &[("C", 505_000)]),
        ];
        for report in &reports {
            store
                .save_report(report, AnalysisSource::Web)
                .await
                .unwrap();
        }
        let names: Vec<String> = store
            .monolith_reports(10, 0)
            .await
            .unwrap()
            .into_iter()
            .map(|card| card.owner)
            .collect();
        assert_eq!(names, ["upstream", "rusty", "smallb", "smalla"]);

        // When the copy is the better known of the two, it is the one that stays.
        sqlx::query("UPDATE reports SET stars = 900000 WHERE id = 'monolith-copy'")
            .execute(&store.store.pool)
            .await
            .unwrap();
        let names: Vec<String> = store
            .monolith_reports(10, 0)
            .await
            .unwrap()
            .into_iter()
            .map(|card| card.owner)
            .collect();
        assert_eq!(names, ["mirror", "rusty", "smallb", "smalla"]);
        store.drop_schema().await;
    }

    /// A repository belongs to the language that is its largest programming
    /// language, counted once from its newest canonical report.
    #[tokio::test]
    async fn language_leaderboards_group_by_primary_programming_language() {
        let Some(store) = test_store().await else {
            return;
        };
        let reports = [
            report_with_languages(
                "lang-mixed",
                "mixed",
                Some(10),
                &[("JSON", 60), ("TypeScript", 30)],
            ),
            report_with_languages("lang-pure", "pure", Some(20), &[("TypeScript", 80)]),
            report_with_languages("lang-rust", "rusty", Some(30), &[("Rust", 90)]),
            // Data formats only: no programming language, so no leaderboard.
            report_with_languages("lang-data", "dataonly", Some(40), &[("JSON", 100)]),
            report_with_languages("lang-thin", "thin", Some(50), &[("Go", 7)]),
        ];
        for report in &reports {
            store
                .save_report(report, AnalysisSource::Web)
                .await
                .unwrap();
        }
        sqlx::query("UPDATE reports SET total_files = 4 WHERE id = 'lang-thin'")
            .execute(&store.store.pool)
            .await
            .unwrap();
        // A newer snapshot of the Rust repository under another language
        // must not count it twice: only the newest canonical report counts.
        let mut newer =
            report_with_languages("lang-rust-newer", "rusty", Some(31), &[("Rust", 95)]);
        newer.commit_sha = "newer".to_string();
        newer.generated_at += Duration::seconds(1);
        store
            .save_report(&newer, AnalysisSource::Web)
            .await
            .unwrap();

        let index = store.language_index(5, 1).await.unwrap();
        let summary: Vec<(&str, i64, i64)> = index
            .iter()
            .map(|stat| (stat.language.as_str(), stat.repositories, stat.code))
            .collect();
        // Ordered by code lines, so the language with two repositories leads.
        assert_eq!(summary, [("TypeScript", 2, 170), ("Rust", 1, 95)]);

        let index = store.language_index(5, 2).await.unwrap();
        assert_eq!(index.len(), 1);
        assert_eq!(index[0].language, "TypeScript");
        assert!(store.language_index(5, 3).await.unwrap().is_empty());

        let typescript = store.language_reports("TypeScript", 5, 10).await.unwrap();
        let rows: Vec<(String, i64, i64)> = typescript
            .iter()
            .map(|row| (row.owner.clone(), row.total_code, row.language_code))
            .collect();
        // Ordered by code in the language, not by the repository's total.
        assert_eq!(
            rows,
            [("pure".to_string(), 80, 80), ("mixed".to_string(), 90, 30)]
        );
        assert_eq!(typescript[1].stars, Some(10));
        assert_eq!(typescript[1].top_language.as_deref(), Some("JSON"));
        assert!(store
            .language_reports("JSON", 5, 10)
            .await
            .unwrap()
            .is_empty());
        assert!(
            store
                .language_reports("Go", 5, 10)
                .await
                .unwrap()
                .is_empty(),
            "below the indexable file floor"
        );
        assert_eq!(
            store
                .language_reports("TypeScript", 5, 1)
                .await
                .unwrap()
                .len(),
            1
        );
        store.drop_schema().await;
    }

    #[test]
    fn without_copies_drops_only_near_twins() {
        let row = |id: &str, stars, code: i64| super::BoardCandidate {
            id: id.to_string(),
            owner: id.to_string(),
            repo: "r".to_string(),
            primary_language: "Go".to_string(),
            top_language: Some("Go".to_string()),
            total_files: 100,
            total_code: code,
            total_lines: code,
            stars: Some(stars),
            access_count: 0,
            created_at: Utc::now(),
            language_code: code,
        };
        let mut other_language = row("other-language", 1, 20_000);
        other_language.primary_language = "Rust".to_string();
        let mut other_top = row("other-top", 1, 20_000);
        other_top.top_language = None;
        let mut other_files = row("other-files", 1, 20_000);
        other_files.total_files = 50;
        let mut kept: Vec<String> = super::without_copies(vec![
            row("source", 9, 20_000),
            row("copy", 5, 20_300),
            // Too far from the source, but its twin `copy` is dropped too.
            row("copy-of-copy", 2, 20_600),
            row("far", 1, 30_000),
            row("small-a", 2, 9_000),
            row("small-b", 1, 9_000),
            other_language,
            other_top,
            other_files,
        ])
        .into_iter()
        .map(|row| row.id)
        .collect();
        kept.sort();
        assert_eq!(
            kept,
            [
                "far",
                "other-files",
                "other-language",
                "other-top",
                "small-a",
                "small-b",
                "source"
            ]
        );
    }

    #[tokio::test]
    async fn language_boards_skip_minor_shares_unstarred_and_copies() {
        let Some(store) = test_store().await else {
            return;
        };
        let go = |id: &str, owner: &str, stars, code| {
            report_with_languages(id, owner, stars, &[("Go", code)])
        };
        let mut reports = vec![
            go("board-source", "source", Some(900), 40_000),
            go("board-copy", "copy", Some(3), 40_200),
            // The same size by chance: another file count keeps it listed.
            go("board-twin-size", "lookalike", Some(2), 40_100),
            go("board-unstarred", "unstarred", Some(0), 90_000),
            go("board-unknown", "unknown", None, 90_500),
            // Primary language Go, but only a quarter of the code.
            report_with_languages(
                "board-minor",
                "minor",
                Some(50),
                &[("JSON", 300_000), ("Go", 100_000)],
            ),
            // Below the copy floor equal sizes are coincidence.
            go("board-small-a", "smalla", Some(5), 900),
            go("board-small-b", "smallb", Some(4), 900),
            // Was Go, is Rust now: the old report must not list it.
            go("board-moved-old", "moved", Some(70), 70_000),
        ];
        let mut moved =
            report_with_languages("board-moved-new", "moved", Some(70), &[("Rust", 70_000)]);
        moved.commit_sha = "newer".to_string();
        moved.generated_at += Duration::seconds(60);
        reports.push(moved);
        for report in &reports {
            store
                .save_report(report, AnalysisSource::Web)
                .await
                .unwrap();
        }
        sqlx::query("UPDATE reports SET total_files = 50 WHERE id = 'board-twin-size'")
            .execute(&store.store.pool)
            .await
            .unwrap();

        let owners: Vec<String> = store
            .language_reports("Go", 5, 10)
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.owner)
            .collect();
        assert_eq!(owners, ["lookalike", "source", "smalla", "smallb"]);

        let index = store.language_index(5, 1).await.unwrap();
        let go_stat = index.iter().find(|stat| stat.language == "Go").unwrap();
        assert_eq!(go_stat.repositories, 4);
        assert_eq!(go_stat.code, 40_100 + 40_000 + 900 + 900);
        // The newest report on the board, not the newer ones it leaves out.
        let newest = reports[7].generated_at;
        assert_eq!(
            go_stat.last_report_at.map(|at| at.timestamp_micros()),
            Some(newest.timestamp_micros())
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn related_reports_put_indexable_peers_first() {
        let Some(store) = test_store().await else {
            return;
        };
        for report in [
            report_with_languages("peer-near", "near", Some(3), &[("Rust", 1_010)]),
            report_with_languages("peer-far", "far", Some(5_000), &[("Rust", 90_000)]),
        ] {
            store
                .save_report(&report, AnalysisSource::Web)
                .await
                .unwrap();
        }
        let owners: Vec<String> = store
            .related_reports(
                RepositoryProvider::GitHub,
                "me",
                "count",
                Some("Rust"),
                1_000,
                1_010,
                6,
            )
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.owner)
            .collect();
        assert_eq!(owners, ["far", "near"]);
        store.drop_schema().await;
    }

    /// A row written before `analysisKey` / `analysisOptions` existed used to
    /// project both as `None` — the SQL projection refusing to let serde
    /// defaults turn an unknown configuration into "the default one" (SG-04).
    /// The canonical guard goes further: such a row can no longer be *selected*
    /// as a card at all, because the pre-options analyzer counted docs, tests
    /// and generated code, making its numbers the all-inclusive measurement no
    /// matter what a deserialization default would claim. The unknown-stays-
    /// unknown rule itself is still pinned where it remains reachable: the
    /// `/api/reports/{id}` passthrough (`report_legacy.json`).
    #[tokio::test]
    async fn projected_card_marks_legacy_configuration_as_unknown() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        store
            .insert_raw_report(
                "report-card-legacy",
                "github",
                &owner,
                "count",
                "abc123",
                "tokei-test",
                r#"{
                    "id": "report-card-legacy",
                    "repository": {"owner": "LEGACY", "name": "count", "htmlUrl": "https://github.com/octo/count"},
                    "refName": "main",
                    "commitSha": "abc123",
                    "generatedAt": "2024-02-29T11:30:15.123456789Z",
                    "durationMs": 42,
                    "cached": false,
                    "tokeiVersion": "tokei-test",
                    "languages": [],
                    "total": {"files": 0, "lines": 0, "code": 0, "comments": 0, "blanks": 0}
                }"#,
                Utc::now(),
            )
            .await
            .unwrap();

        // Not selectable as the repository's public card, by report or list.
        assert!(store
            .latest_report_card(RepositoryProvider::GitHub, &owner, "count")
            .await
            .unwrap()
            .is_none());
        assert!(store.recent_reports(10, 0).await.unwrap().is_empty());

        // But the row itself is intact and still served by identity: the
        // interactive path deserializes it with serde's defaults, exactly as
        // it always has.
        let report = store.report("report-card-legacy").await.unwrap().unwrap();
        assert_eq!(report.repository.owner, "LEGACY");
        assert_eq!(report.analysis_key, "");
        assert_eq!(report.analysis_options, AnalysisOptions::default());
        store.drop_schema().await;
    }

    /// The golden fixtures pin the endpoint's bytes; this pins the query itself:
    /// one row per GitHub repository, newest first.
    #[tokio::test]
    async fn sitemap_entries_dedupe_by_repository_and_order_by_recency() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        for (index, repo) in ["alpha", "beta", "gamma"].iter().enumerate() {
            for revision in 0..2 {
                let mut report =
                    test_report(&format!("report-sitemap-{repo}-{revision}"), &owner, 100);
                report.repository.name = (*repo).to_string();
                report.commit_sha = format!("sha-{repo}-{revision}");
                report.generated_at =
                    Utc::now() - Duration::days(index as i64) - Duration::hours(revision * 5);
                store
                    .save_report(&report, AnalysisSource::Unknown)
                    .await
                    .unwrap();
            }
        }

        let all = store.sitemap_entries().await.unwrap();

        assert_eq!(all.len(), 3, "one entry per repository, not per report");
        assert_eq!(
            all.iter().map(|row| row.repo.as_str()).collect::<Vec<_>>(),
            ["alpha", "beta", "gamma"],
        );
        assert_eq!(all[0].provider, RepositoryProvider::GitHub);
        assert_eq!(all[0].lastmod, all[0].lastmod.min(Utc::now().date_naive()));
        store.drop_schema().await;
    }

    /// Cross both former inventory caps (500 and 45,000), with one bulk insert.
    #[tokio::test]
    async fn sitemap_entries_are_not_capped_at_45000() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let report = test_report("report-uncapped", &owner, 10);
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();
        sqlx::query(r#"
            INSERT INTO reports (id, provider, owner, repo, commit_sha, tokei_version, body, created_at)
            SELECT 'report-uncapped-' || n, provider, owner, 'repo' || n, commit_sha, tokei_version,
                jsonb_set(jsonb_set(body, '{id}', to_jsonb('report-uncapped-' || n)),
                          '{repository,name}', to_jsonb('repo' || n)), created_at
            FROM reports CROSS JOIN generate_series(1, 45000) AS n WHERE id = $1
        "#)
        .bind(&report.id)
        .execute(&store.pool)
        .await
        .unwrap();

        let full = store.sitemap_entries().await.unwrap();

        assert_eq!(
            full.len(),
            45_001,
            "the sitemap must emit every repository, not only the newest 45,000"
        );
        store.drop_schema().await;
    }

    /// A live differential test against the JSON-expansion queries B6 replaced.
    /// The golden fixture pins one corpus; this re-runs the original SQL on
    /// whatever is in the table and demands the same answer.
    #[tokio::test]
    async fn language_rollup_agrees_with_the_json_expansion_it_replaced() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        for (index, languages) in [
            vec![("Rust", 1_000), ("TOML", 30)],
            vec![("Rust", 250), ("Go", 900), ("Shell", 12)],
            vec![],
            vec![("Go", 5), ("Rust", 5), ("Zig", 5)],
        ]
        .into_iter()
        .enumerate()
        {
            let mut report = test_report(&format!("report-rollup-{index}"), &owner, 100);
            report.repository.name = format!("repo{index}");
            report.languages = languages
                .into_iter()
                .map(|(name, code)| LanguageReport {
                    name: name.to_string(),
                    stats: LanguageStats {
                        files: 1,
                        lines: code + 10,
                        code,
                        comments: 7,
                        blanks: 3,
                    },
                    children: Vec::new(),
                })
                .collect();
            store
                .save_report(&report, AnalysisSource::Unknown)
                .await
                .unwrap();
        }

        let languages = store.growth_languages().await.unwrap();
        let legacy_languages = store.legacy_growth_languages().await.unwrap();
        let totals = store.growth_stats().await.unwrap().totals;
        let legacy_totals = store.legacy_growth_totals().await.unwrap();

        assert_eq!(
            languages
                .iter()
                .map(|row| (row.language.clone(), row.code, row.lines, row.reports))
                .collect::<Vec<_>>(),
            legacy_languages,
        );
        let (
            legacy_reports,
            legacy_repositories,
            legacy_lines,
            legacy_code_lines,
            legacy_languages_detected,
        ) = legacy_totals;

        // The two counters that were always right, because `DISTINCT` absorbed
        // the fan-out, still have to agree with the original query exactly.
        assert_eq!(totals.repositories_analyzed, legacy_repositories);
        assert_eq!(totals.languages_detected, legacy_languages_detected);

        // The other three deliberately no longer agree: the legacy query counted
        // each report once per language. The four reports here hold 2, 3, 0 and 3
        // languages, and a report with no languages still produced one row under
        // the LEFT JOIN -- so the old fan-out factor was 2 + 3 + 1 + 3 = 9.
        assert_eq!(totals.reports_generated, 4);
        assert_eq!(legacy_reports, 9);
        assert_eq!(totals.lines_counted, 4 * 110);
        assert_eq!(legacy_lines, 9 * 110);
        assert_eq!(totals.code_lines_counted, 4 * 100);
        assert_eq!(legacy_code_lines, 9 * 100);
        store.drop_schema().await;
    }

    /// `save_report`'s upsert can change the primary key of an existing row, so
    /// the rollup has to survive both the rename and the language list changing
    /// underneath it.
    #[tokio::test]
    async fn upsert_replaces_stale_language_rows() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let mut first = test_report("report-langs-v1", &owner, 100);
        first.languages = vec![
            LanguageReport {
                name: "Rust".to_string(),
                stats: LanguageStats {
                    files: 1,
                    lines: 110,
                    code: 100,
                    comments: 7,
                    blanks: 3,
                },
                children: Vec::new(),
            },
            LanguageReport {
                name: "Perl".to_string(),
                stats: LanguageStats::default(),
                children: Vec::new(),
            },
        ];
        store
            .save_report(&first, AnalysisSource::Unknown)
            .await
            .unwrap();
        assert_eq!(
            store
                .report_language_names("report-langs-v1")
                .await
                .unwrap(),
            ["Perl", "Rust"]
        );

        // Same cache key, different id and a language dropped.
        let mut second = test_report("report-langs-v2", &owner, 250);
        second.languages = vec![LanguageReport {
            name: "Rust".to_string(),
            stats: LanguageStats {
                files: 1,
                lines: 260,
                code: 250,
                comments: 7,
                blanks: 3,
            },
            children: Vec::new(),
        }];
        store
            .save_report(&second, AnalysisSource::Unknown)
            .await
            .unwrap();

        assert_eq!(
            store
                .report_language_names("report-langs-v2")
                .await
                .unwrap(),
            ["Rust"],
            "Perl must not survive the upsert"
        );
        assert!(
            store
                .report_language_names("report-langs-v1")
                .await
                .unwrap()
                .is_empty(),
            "no rows may be left behind under the previous id"
        );
        assert_eq!(store.orphaned_language_rows().await.unwrap(), 0);
        store.drop_schema().await;
    }

    /// cleanup() deletes reports directly; ON DELETE CASCADE has to take the
    /// rollup rows with them.
    #[tokio::test]
    async fn deleting_a_report_cascades_to_its_language_rows() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        for index in 0..3 {
            let id = format!("report-cascade-{index}");
            let mut report = test_report(&id, &owner, 100 + index);
            report.commit_sha = format!("abc123-{index}");
            store
                .save_report(&report, AnalysisSource::Unknown)
                .await
                .unwrap();
            store
                .force_report_timestamps(
                    &id,
                    Utc::now() - Duration::days(31),
                    Utc::now() - Duration::days(31 + i64::from(2 - index as i32)),
                )
                .await
                .unwrap();
        }
        assert_eq!(store.total_language_rows().await.unwrap(), 3);

        cleanup(
            &store,
            CleanupConfig {
                report_min_retention_days: 30,
                report_max_rows: 1,
                report_cleanup_batch_size: 10,
                ..CleanupConfig::default()
            },
        )
        .await;

        assert!(!store.report_exists("report-cascade-0").await.unwrap());
        assert_eq!(store.orphaned_language_rows().await.unwrap(), 0);
        assert_eq!(
            store.total_language_rows().await.unwrap(),
            1,
            "one row per surviving report"
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn language_backfill_is_batched_and_idempotent() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        for index in 0..3 {
            let mut report = test_report(&format!("report-lang-backfill-{index}"), &owner, 100);
            report.repository.name = format!("repo{index}");
            store
                .save_report(&report, AnalysisSource::Unknown)
                .await
                .unwrap();
        }
        // A report with no languages at all must not keep the backfill looping.
        let mut empty = test_report("report-lang-backfill-empty", &owner, 0);
        empty.repository.name = "empty".to_string();
        empty.languages = Vec::new();
        store
            .save_report(&empty, AnalysisSource::Unknown)
            .await
            .unwrap();

        store.truncate_report_languages().await.unwrap();
        assert_eq!(store.total_language_rows().await.unwrap(), 0);

        assert_eq!(store.backfill_report_languages().await.unwrap(), 3);
        assert_eq!(store.total_language_rows().await.unwrap(), 3);
        assert_eq!(
            store.backfill_report_languages().await.unwrap(),
            0,
            "a second pass must find nothing to do"
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn cleanup_removes_old_jobs() {
        let Some(store) = test_store().await else {
            return;
        };
        let old_completed = Uuid::new_v4();
        let old_running = Uuid::new_v4();
        let recent_completed = Uuid::new_v4();
        store
            .force_job(
                old_completed,
                JobStatus::Completed,
                Utc::now() - Duration::days(8),
            )
            .await
            .unwrap();
        store
            .force_job(
                old_running,
                JobStatus::Running,
                Utc::now() - Duration::hours(25),
            )
            .await
            .unwrap();
        store
            .force_job(recent_completed, JobStatus::Completed, Utc::now())
            .await
            .unwrap();

        let stats = cleanup(&store, CleanupConfig::default()).await;

        assert_eq!(stats.completed_jobs_deleted, 1);
        assert_eq!(stats.stale_jobs_deleted, 1);
        assert!(store.job(old_completed).await.unwrap().is_none());
        assert!(store.job(old_running).await.unwrap().is_none());
        assert!(store.job(recent_completed).await.unwrap().is_some());
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn keyed_job_create_returns_queued_job() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");

        let (job, created) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();

        assert!(created);
        assert_eq!(job.status, JobStatus::Queued);
        assert!(store.job(job.id).await.unwrap().is_some());
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn duplicate_active_key_returns_existing_job() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");

        let (first, first_created) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();
        let (second, second_created) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();

        assert!(first_created);
        assert!(!second_created);
        assert_eq!(second.id, first.id);
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn active_duplicate_race_resolves_to_one_job() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");

        let first = store.create_or_get_active_job(test_job_key(&owner));
        let second = store.create_or_get_active_job(test_job_key(&owner));
        let (first_result, second_result) = tokio::join!(first, second);
        let (first_job, first_created) = first_result.unwrap();
        let (second_job, second_created) = second_result.unwrap();

        assert_eq!(first_job.id, second_job.id);
        assert_ne!(first_created, second_created);
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn completed_keyed_job_does_not_block_new_job() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");

        let (completed, _) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();
        store
            .set_job_completed(completed.id, "report-completed".to_string())
            .await
            .unwrap();
        let (next, created) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();

        assert!(created);
        assert_ne!(next.id, completed.id);
        store.drop_schema().await;
    }

    /// A node that dies mid-job (deploy, OOM) leaves its row `running` with no
    /// heartbeat. It must stop absorbing new requests for its key, and anyone
    /// still polling it must see a failure rather than wait out their deadline.
    #[tokio::test]
    async fn abandoned_active_job_is_failed_and_replaced() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let (orphan, _) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();
        store.set_job_running(orphan.id).await.unwrap();
        sqlx::query("UPDATE jobs SET updated_at = NOW() - INTERVAL '10 minutes' WHERE id = $1")
            .bind(orphan.id)
            .execute(&store.pool)
            .await
            .unwrap();

        let polled = store.job(orphan.id).await.unwrap().unwrap();
        assert_eq!(polled.status, JobStatus::Failed);

        let (next, created) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();
        assert!(created, "a dead worker's job must not absorb new requests");
        assert_ne!(next.id, orphan.id);

        // A job that keeps heartbeating is still shared.
        store.touch_job(next.id).await.unwrap();
        let (again, created) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();
        assert!(!created);
        assert_eq!(again.id, next.id);
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn job_lifecycle_queued_running_completed_transitions_apply() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let (job, _) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();

        assert_eq!(
            store.set_job_running(job.id).await.unwrap(),
            JobTransition::Applied
        );
        assert_eq!(
            store
                .set_job_completed(job.id, "report-done".to_string())
                .await
                .unwrap(),
            JobTransition::Applied
        );

        let finished = store.job(job.id).await.unwrap().unwrap();
        assert_eq!(finished.status, JobStatus::Completed);
        assert_eq!(finished.report_id.as_deref(), Some("report-done"));
        store.drop_schema().await;
    }

    /// A duplicate worker start after completion used to flip the row back to
    /// `running` and NULL out its report id.
    #[tokio::test]
    async fn a_completed_job_cannot_go_back_to_running() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let (job, _) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();
        store.set_job_running(job.id).await.unwrap();
        store
            .set_job_completed(job.id, "report-done".to_string())
            .await
            .unwrap();

        assert_eq!(
            store.set_job_running(job.id).await.unwrap(),
            JobTransition::Refused
        );

        let finished = store.job(job.id).await.unwrap().unwrap();
        assert_eq!(finished.status, JobStatus::Completed);
        assert_eq!(
            finished.report_id.as_deref(),
            Some("report-done"),
            "the completed row must keep its report"
        );
        store.drop_schema().await;
    }

    /// The reclaim race: a stale worker finishing after its job was reclaimed
    /// as abandoned used to flip the failed row back to completed.
    #[tokio::test]
    async fn a_late_completion_cannot_resurrect_a_reclaimed_job() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let (orphan, _) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();
        store.set_job_running(orphan.id).await.unwrap();
        // The owning process dies: no heartbeat for ten minutes.
        sqlx::query("UPDATE jobs SET updated_at = NOW() - INTERVAL '10 minutes' WHERE id = $1")
            .bind(orphan.id)
            .execute(&store.pool)
            .await
            .unwrap();

        // Another request reclaims the key, failing the orphan.
        let (next, created) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();
        assert!(created);
        assert_ne!(next.id, orphan.id);
        assert_eq!(
            store.job(orphan.id).await.unwrap().unwrap().status,
            JobStatus::Failed
        );

        // The dead worker's late completion must be refused, leaving the
        // failure -- not the report -- as the row's outcome.
        assert_eq!(
            store
                .set_job_completed(orphan.id, "late-report".to_string())
                .await
                .unwrap(),
            JobTransition::Refused
        );
        let after = store.job(orphan.id).await.unwrap().unwrap();
        assert_eq!(after.status, JobStatus::Failed);
        assert_eq!(after.report_id, None);
        assert_eq!(after.error.unwrap().code, "internal");
        store.drop_schema().await;
    }

    /// The first terminal outcome wins: neither a second failure nor a late
    /// completion may overwrite it.
    #[tokio::test]
    async fn a_failed_job_keeps_its_first_error() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let (job, _) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();
        assert_eq!(
            store
                .set_job_failed(
                    job.id,
                    ApiErrorBody {
                        request_accepted: None,
                        code: "analysis_failed".to_string(),
                        message: "first error".to_string(),
                    },
                )
                .await
                .unwrap(),
            JobTransition::Applied
        );

        assert_eq!(
            store
                .set_job_failed(
                    job.id,
                    ApiErrorBody {
                        request_accepted: None,
                        code: "internal".to_string(),
                        message: "second error".to_string(),
                    },
                )
                .await
                .unwrap(),
            JobTransition::Refused
        );
        assert_eq!(
            store
                .set_job_completed(job.id, "report-done".to_string())
                .await
                .unwrap(),
            JobTransition::Refused
        );

        let failed = store.job(job.id).await.unwrap().unwrap();
        assert_eq!(failed.status, JobStatus::Failed);
        assert_eq!(failed.report_id, None);
        assert_eq!(failed.error.unwrap().code, "analysis_failed");
        store.drop_schema().await;
    }

    /// The database constraint backs the guarded transitions up: a rogue write
    /// that would complete a row without its report is rejected outright.
    #[tokio::test]
    async fn jobs_pair_each_status_with_its_payload() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let (job, _) = store
            .create_or_get_active_job(test_job_key(&owner))
            .await
            .unwrap();

        let result = sqlx::query("UPDATE jobs SET status = 'completed' WHERE id = $1")
            .bind(job.id)
            .execute(&store.pool)
            .await;
        assert!(result.is_err(), "a completed row must carry a report id");
        assert_eq!(
            store.job(job.id).await.unwrap().unwrap().status,
            JobStatus::Queued
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn cleanup_preserves_reports_younger_than_retention() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let report = test_report("report-young", &owner, 100);
        store
            .save_report(&report, AnalysisSource::Unknown)
            .await
            .unwrap();

        let stats = cleanup(&store, CleanupConfig::default()).await;

        assert_eq!(stats.expired_reports_deleted, 0);
        assert!(store.report_exists(&report.id).await.unwrap());
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn cleanup_evicts_cold_reports_beyond_cap() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        for index in 0..3 {
            let id = format!("report-cold-{index}");
            let mut report = test_report(&id, &owner, 100 + index);
            report.commit_sha = format!("abc123-{index}");
            store
                .save_report(&report, AnalysisSource::Unknown)
                .await
                .unwrap();
            // Distinct ages: report-cold-2 is the newest, the one the
            // repository's page shows, which cleanup never evicts.
            let age = 31 + i64::from(2 - index as i32);
            store
                .force_report_timestamps(
                    &id,
                    Utc::now() - Duration::days(age),
                    Utc::now() - Duration::days(age),
                )
                .await
                .unwrap();
        }

        let stats = cleanup(
            &store,
            CleanupConfig {
                report_min_retention_days: 30,
                report_max_rows: 2,
                report_cleanup_batch_size: 1,
                ..CleanupConfig::default()
            },
        )
        .await;

        assert_eq!(stats.cold_reports_deleted, 1);
        assert!(!store.report_exists("report-cold-0").await.unwrap());
        assert!(store.report_exists("report-cold-1").await.unwrap());
        assert!(store.report_exists("report-cold-2").await.unwrap());
        store.drop_schema().await;
    }

    /// Evicting the report a repository's page shows took the page down; over
    /// the cap, cleanup takes other reports and leaves each displayed one.
    #[tokio::test]
    async fn cleanup_never_evicts_the_report_a_repository_page_shows() {
        let Some(store) = test_store().await else {
            return;
        };
        let lonely = unique_name("lonely");
        let busy = unique_name("busy");
        // The coldest row in the table, but its repository's only report.
        let only = test_report("report-only", &lonely, 100);
        store
            .save_report(&only, AnalysisSource::Unknown)
            .await
            .unwrap();
        store
            .force_report_timestamps(
                "report-only",
                Utc::now() - Duration::days(40),
                Utc::now() - Duration::days(40),
            )
            .await
            .unwrap();
        for (id, age) in [("report-busy-old", 35), ("report-busy-new", 31)] {
            let mut report = test_report(id, &busy, 100);
            report.commit_sha = format!("sha-{id}");
            store
                .save_report(&report, AnalysisSource::Unknown)
                .await
                .unwrap();
            store
                .force_report_timestamps(
                    id,
                    Utc::now() - Duration::days(age),
                    Utc::now() - Duration::days(age),
                )
                .await
                .unwrap();
        }

        let stats = cleanup(
            &store,
            CleanupConfig {
                report_min_retention_days: 30,
                report_max_rows: 1,
                report_cleanup_batch_size: 10,
                ..CleanupConfig::default()
            },
        )
        .await;

        assert_eq!(
            stats.cold_reports_deleted, 1,
            "the cap yields to displayed reports"
        );
        assert!(store.report_exists("report-only").await.unwrap());
        assert!(!store.report_exists("report-busy-old").await.unwrap());
        assert!(store.report_exists("report-busy-new").await.unwrap());
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn growth_stats_snapshot_round_trips() {
        let Some(store) = test_store().await else {
            return;
        };
        assert!(store.stored_growth_stats().await.unwrap().is_none());
        let stats = store.growth_stats().await.unwrap();
        store.save_growth_stats(&stats).await.unwrap();
        let loaded = store.stored_growth_stats().await.unwrap().unwrap();
        assert_eq!(
            serde_json::to_value(&loaded).unwrap(),
            serde_json::to_value(&stats).unwrap()
        );
        store.drop_schema().await;
    }

    /// Both nodes run every background task; `run_if_due` is what makes a pass
    /// happen once per interval for the pair of them.
    #[tokio::test]
    async fn background_passes_run_once_per_interval_across_processes() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let Ok(url) = std::env::var("TEST_DATABASE_URL") else {
            return;
        };
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect(&url)
            .await
            .unwrap();
        let schema = unique_name("test_schema");
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        // search_path in the connect options, not a one-off SET: run_if_due
        // detaches a connection, and the pool's replacement must see the schema.
        let options: sqlx::postgres::PgConnectOptions = url.parse().unwrap();
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .connect_with(options.options([("search_path", schema.as_str())]))
            .await
            .unwrap();
        let store = Store::new(pool);
        store.migrate().await.unwrap();
        // Advisory locks are database-wide, so the task names are unique.
        let task = unique_name("task");
        let hour = std::time::Duration::from_secs(3_600);
        let runs = AtomicUsize::new(0);
        let pass = || async {
            runs.fetch_add(1, Ordering::SeqCst);
            Ok(())
        };

        assert!(store.run_if_due(&task, hour, pass).await.unwrap());
        assert!(
            !store.run_if_due(&task, hour, pass).await.unwrap(),
            "not due again within the interval"
        );

        // Another process mid-pass holds the lock: skip even when due.
        let mut other = admin.acquire().await.unwrap();
        sqlx::query("SELECT pg_advisory_lock(hashtext($1))")
            .bind(&task)
            .execute(&mut *other)
            .await
            .unwrap();
        assert!(!store
            .run_if_due(&task, std::time::Duration::ZERO, pass)
            .await
            .unwrap());
        sqlx::query("SELECT pg_advisory_unlock(hashtext($1))")
            .bind(&task)
            .execute(&mut *other)
            .await
            .unwrap();
        drop(other);

        // A failed pass is not recorded, so the next check retries it.
        let flaky = unique_name("task");
        assert!(store
            .run_if_due(&flaky, hour, || async {
                Err::<(), _>(anyhow::anyhow!("upstream down"))
            })
            .await
            .is_err());
        assert!(store.run_if_due(&flaky, hour, pass).await.unwrap());
        assert_eq!(runs.load(Ordering::SeqCst), 2);

        sqlx::query(&format!("DROP SCHEMA IF EXISTS {schema} CASCADE"))
            .execute(&admin)
            .await
            .unwrap();
    }

    #[test]
    fn row_estimate_is_only_trusted_when_it_is_comfortably_under_the_cap() {
        // Never analyzed: -1 on Postgres 14+, 0 on older versions. Both must fall
        // back, which is why 0 is rejected even though it is a legal row count.
        assert!(!super::row_estimate_is_usable(-1.0, 20_000));
        assert!(!super::row_estimate_is_usable(0.0, 20_000));

        assert!(super::row_estimate_is_usable(1.0, 20_000));
        assert!(super::row_estimate_is_usable(17_999.0, 20_000));

        // Within the margin, or over it: the difference could change how many
        // rows get evicted, so count for real.
        assert!(!super::row_estimate_is_usable(18_000.0, 20_000));
        assert!(!super::row_estimate_is_usable(25_000.0, 20_000));
    }

    /// A freshly created table has never been analyzed, so `reltuples` is -1 and
    /// cleanup has to notice and count for real -- otherwise nothing is ever
    /// evicted from a young deployment.
    #[tokio::test]
    async fn cleanup_falls_back_to_an_exact_count_on_a_never_analyzed_table() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        for index in 0..3 {
            let id = format!("report-estimate-{index}");
            let mut report = test_report(&id, &owner, 100 + index);
            report.commit_sha = format!("abc123-{index}");
            store
                .save_report(&report, AnalysisSource::Unknown)
                .await
                .unwrap();
            store
                .force_report_timestamps(
                    &id,
                    Utc::now() - Duration::days(31),
                    Utc::now() - Duration::days(31 + i64::from(2 - index as i32)),
                )
                .await
                .unwrap();
        }

        assert!(
            store.report_reltuples().await.unwrap() <= 0.0,
            "precondition: the table must not have been analyzed yet"
        );

        let stats = cleanup(
            &store,
            CleanupConfig {
                report_min_retention_days: 30,
                report_max_rows: 2,
                report_cleanup_batch_size: 10,
                ..CleanupConfig::default()
            },
        )
        .await;

        assert_eq!(stats.cold_reports_deleted, 1);
        store.drop_schema().await;
    }

    /// Once analyzed and comfortably under the cap, cleanup takes the estimate and
    /// skips the scan entirely.
    #[tokio::test]
    async fn cleanup_trusts_the_estimate_when_it_is_far_below_the_cap() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        for index in 0..3 {
            let id = format!("report-estimate-low-{index}");
            let mut report = test_report(&id, &owner, 100 + index);
            report.commit_sha = format!("abc123-{index}");
            store
                .save_report(&report, AnalysisSource::Unknown)
                .await
                .unwrap();
            store
                .force_report_timestamps(
                    &id,
                    Utc::now() - Duration::days(31),
                    Utc::now() - Duration::days(31),
                )
                .await
                .unwrap();
        }
        store.analyze_reports().await.unwrap();
        assert_eq!(store.report_reltuples().await.unwrap(), 3.0);

        let stats = cleanup(&store, CleanupConfig::default()).await;

        assert_eq!(stats.cold_reports_deleted, 0);
        assert!(store.report_exists("report-estimate-low-0").await.unwrap());
        store.drop_schema().await;
    }

    /// Near the cap the estimate is not good enough: the exact count is what
    /// decides how many rows go.
    #[tokio::test]
    async fn cleanup_counts_exactly_once_the_estimate_approaches_the_cap() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        for index in 0..4 {
            let id = format!("report-estimate-near-{index}");
            let mut report = test_report(&id, &owner, 100 + index);
            report.commit_sha = format!("abc123-{index}");
            store
                .save_report(&report, AnalysisSource::Unknown)
                .await
                .unwrap();
            store
                .force_report_timestamps(
                    &id,
                    Utc::now() - Duration::days(31),
                    Utc::now() - Duration::days(31 + i64::from(3 - index as i32)),
                )
                .await
                .unwrap();
        }
        store.analyze_reports().await.unwrap();
        assert_eq!(store.report_reltuples().await.unwrap(), 4.0);

        let stats = cleanup(
            &store,
            CleanupConfig {
                report_min_retention_days: 30,
                report_max_rows: 3,
                report_cleanup_batch_size: 10,
                ..CleanupConfig::default()
            },
        )
        .await;

        assert_eq!(stats.cold_reports_deleted, 1, "4 rows, cap of 3");
        assert!(!store.report_exists("report-estimate-near-0").await.unwrap());
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn migration_uses_jsonb_for_structured_payloads() {
        let Some(store) = test_store().await else {
            return;
        };

        assert_eq!(store.column_type("reports", "body").await.unwrap(), "jsonb");
        assert_eq!(store.column_type("jobs", "error").await.unwrap(), "jsonb");
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn migration_adds_nullable_job_key_columns() {
        let Some(store) = test_store().await else {
            return;
        };

        assert_eq!(
            store.column_type("reports", "provider").await.unwrap(),
            "text"
        );
        assert_eq!(store.column_type("jobs", "provider").await.unwrap(), "text");
        assert_eq!(store.column_type("jobs", "owner").await.unwrap(), "text");
        assert_eq!(store.column_type("jobs", "repo").await.unwrap(), "text");
        assert_eq!(
            store.column_type("jobs", "commit_sha").await.unwrap(),
            "text"
        );
        assert_eq!(
            store.column_type("jobs", "tokei_version").await.unwrap(),
            "text"
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn failed_job_roundtrips_jsonb_error() {
        let Some(store) = test_store().await else {
            return;
        };
        let job = store.create_job().await.unwrap();

        store
            .set_job_failed(
                job.id,
                crate::models::ApiErrorBody {
                    request_accepted: None,
                    code: "bad_repo".to_string(),
                    message: "repository is invalid".to_string(),
                },
            )
            .await
            .unwrap();

        let loaded = store.job(job.id).await.unwrap().unwrap();
        let error = loaded.error.unwrap();
        assert_eq!(loaded.status, JobStatus::Failed);
        assert_eq!(error.code, "bad_repo");
        assert_eq!(error.message, "repository is invalid");
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn watch_repo_for_stars_is_idempotent() {
        let Some(store) = test_store().await else {
            return;
        };

        let first = store
            .watch_repo_for_stars(RepositoryProvider::GitHub, "torvalds", "linux")
            .await
            .unwrap();
        let second = store
            .watch_repo_for_stars(RepositoryProvider::GitHub, "torvalds", "linux")
            .await
            .unwrap();

        assert!(first, "the first call should start watching");
        assert!(!second, "the second call should find it already watched");

        let today = Utc::now().date_naive();
        let watched = store.watched_star_repos(today).await.unwrap();
        assert_eq!(
            watched,
            vec![(
                RepositoryProvider::GitHub,
                "torvalds".to_string(),
                "linux".to_string()
            )]
        );

        // Once today's snapshot exists, a restarted task skips the repo.
        store
            .record_star_snapshot(RepositoryProvider::GitHub, "torvalds", "linux", today, 1)
            .await
            .unwrap();
        assert!(store.watched_star_repos(today).await.unwrap().is_empty());
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn record_star_snapshot_upserts_same_day_instead_of_duplicating() {
        let Some(store) = test_store().await else {
            return;
        };
        let today = Utc::now().date_naive();

        store
            .record_star_snapshot(RepositoryProvider::GitHub, "octo", "counts", today, 100)
            .await
            .unwrap();
        // A same-day re-snapshot (e.g. the daily task running twice, or a
        // repeat backfill) must correct the row in place, not add a second
        // one for the same date.
        store
            .record_star_snapshot(RepositoryProvider::GitHub, "octo", "counts", today, 142)
            .await
            .unwrap();

        let history = store
            .star_history(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();

        assert_eq!(history, vec![(today, 142)]);
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn star_history_returns_snapshots_oldest_first() {
        let Some(store) = test_store().await else {
            return;
        };
        let today = Utc::now().date_naive();
        let yesterday = today - Duration::days(1);
        let last_week = today - Duration::days(7);

        // Inserted out of chronological order on purpose, to prove the query
        // orders by date rather than by insertion order.
        store
            .record_star_snapshot(RepositoryProvider::GitHub, "octo", "counts", today, 300)
            .await
            .unwrap();
        store
            .record_star_snapshot(RepositoryProvider::GitHub, "octo", "counts", last_week, 100)
            .await
            .unwrap();
        store
            .record_star_snapshot(RepositoryProvider::GitHub, "octo", "counts", yesterday, 250)
            .await
            .unwrap();

        let history = store
            .star_history(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();

        assert_eq!(
            history,
            vec![(last_week, 100), (yesterday, 250), (today, 300)]
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn star_history_is_scoped_per_repository() {
        let Some(store) = test_store().await else {
            return;
        };
        let today = Utc::now().date_naive();

        store
            .record_star_snapshot(RepositoryProvider::GitHub, "owner-a", "repo", today, 10)
            .await
            .unwrap();
        store
            .record_star_snapshot(RepositoryProvider::GitHub, "owner-b", "repo", today, 20)
            .await
            .unwrap();

        let a = store
            .star_history(RepositoryProvider::GitHub, "owner-a", "repo")
            .await
            .unwrap();
        let b = store
            .star_history(RepositoryProvider::GitHub, "owner-b", "repo")
            .await
            .unwrap();

        assert_eq!(a, vec![(today, 10)]);
        assert_eq!(b, vec![(today, 20)]);
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn star_history_is_empty_for_an_unwatched_repo() {
        let Some(store) = test_store().await else {
            return;
        };
        let history = store
            .star_history(RepositoryProvider::GitHub, "nobody", "watches-this")
            .await
            .unwrap();
        assert!(history.is_empty());
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn start_sloc_backfill_if_needed_is_idempotent() {
        let Some(store) = test_store().await else {
            return;
        };
        store
            .watch_repo_for_stars(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();

        let first = store
            .start_sloc_backfill_if_needed(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                std::time::Duration::from_secs(900),
            )
            .await
            .unwrap();
        let second = store
            .start_sloc_backfill_if_needed(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                std::time::Duration::from_secs(900),
            )
            .await
            .unwrap();

        assert!(first, "the first call should claim the backfill");
        assert!(
            !second,
            "a concurrent second call should find it already claimed"
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn start_sloc_backfill_if_needed_reclaims_an_incomplete_claim_after_the_cooldown() {
        let Some(store) = test_store().await else {
            return;
        };
        store
            .watch_repo_for_stars(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();

        assert!(
            store
                .start_sloc_backfill_if_needed(
                    RepositoryProvider::GitHub,
                    "octo",
                    "counts",
                    std::time::Duration::from_secs(0),
                )
                .await
                .unwrap(),
            "first claim succeeds"
        );
        // A zero cooldown reclaims immediately — the crashed-backfill resume
        // path. NOW() is per-statement, but sleep a beat first so the two
        // transaction timestamps cannot land on the same microsecond.
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        assert!(
            store
                .start_sloc_backfill_if_needed(
                    RepositoryProvider::GitHub,
                    "octo",
                    "counts",
                    std::time::Duration::from_secs(0),
                )
                .await
                .unwrap(),
            "an incomplete claim past the cooldown is re-claimable"
        );

        // Once completed, the same zero cooldown must NOT reclaim: completed
        // repos are the forward sampler's job, not the backfill's.
        store
            .mark_sloc_backfill_completed(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();
        assert!(
            !store
                .start_sloc_backfill_if_needed(
                    RepositoryProvider::GitHub,
                    "octo",
                    "counts",
                    std::time::Duration::from_secs(0),
                )
                .await
                .unwrap(),
            "a completed backfill is never re-claimed"
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn sloc_backfill_in_progress_reflects_started_and_completed_markers() {
        let Some(store) = test_store().await else {
            return;
        };
        store
            .watch_repo_for_stars(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();

        assert!(
            !store
                .sloc_backfill_in_progress(RepositoryProvider::GitHub, "octo", "counts")
                .await
                .unwrap(),
            "not started yet"
        );

        store
            .start_sloc_backfill_if_needed(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                std::time::Duration::from_secs(900),
            )
            .await
            .unwrap();
        assert!(
            store
                .sloc_backfill_in_progress(RepositoryProvider::GitHub, "octo", "counts")
                .await
                .unwrap(),
            "started but not completed"
        );

        store
            .mark_sloc_backfill_completed(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();
        assert!(
            !store
                .sloc_backfill_in_progress(RepositoryProvider::GitHub, "octo", "counts")
                .await
                .unwrap(),
            "completed"
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn start_star_backfill_if_needed_is_idempotent() {
        let Some(store) = test_store().await else {
            return;
        };
        store
            .watch_repo_for_stars(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();

        let first = store
            .start_star_backfill_if_needed(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();
        let second = store
            .start_star_backfill_if_needed(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();

        assert!(first, "the first call should claim the backfill");
        assert!(
            !second,
            "a concurrent second call should find it already claimed"
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn star_backfill_in_progress_reflects_started_and_completed_markers() {
        let Some(store) = test_store().await else {
            return;
        };
        store
            .watch_repo_for_stars(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();

        assert!(
            !store
                .star_backfill_in_progress(RepositoryProvider::GitHub, "octo", "counts")
                .await
                .unwrap(),
            "not started yet"
        );

        store
            .start_star_backfill_if_needed(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();
        assert!(
            store
                .star_backfill_in_progress(RepositoryProvider::GitHub, "octo", "counts")
                .await
                .unwrap(),
            "started but not completed"
        );

        store
            .complete_star_backfill(RepositoryProvider::GitHub, "octo", "counts", &[])
            .await
            .unwrap();
        assert!(
            !store
                .star_backfill_in_progress(RepositoryProvider::GitHub, "octo", "counts")
                .await
                .unwrap(),
            "completed"
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn star_backfill_reclaims_expired_claims_but_never_completed_work() {
        let Some(store) = test_store().await else {
            return;
        };
        let provider = RepositoryProvider::GitHub;
        store
            .watch_repo_for_stars(provider, "octo", "counts")
            .await
            .unwrap();
        assert!(store
            .start_star_backfill_if_needed(provider, "octo", "counts")
            .await
            .unwrap());
        assert!(!store
            .start_star_backfill_if_needed(provider, "octo", "counts")
            .await
            .unwrap());
        sqlx::query(
            "UPDATE star_watch SET star_backfill_started_at = NOW() - INTERVAL '31 minutes'",
        )
        .execute(&store.pool)
        .await
        .unwrap();
        assert!(!store
            .star_backfill_in_progress(provider, "octo", "counts")
            .await
            .unwrap());
        assert!(store
            .start_star_backfill_if_needed(provider, "octo", "counts")
            .await
            .unwrap());
        assert!(store
            .star_backfill_in_progress(provider, "octo", "counts")
            .await
            .unwrap());
        store
            .complete_star_backfill(provider, "octo", "counts", &[])
            .await
            .unwrap();
        sqlx::query(
            "UPDATE star_watch SET star_backfill_started_at = NOW() - INTERVAL '31 minutes'",
        )
        .execute(&store.pool)
        .await
        .unwrap();
        assert!(!store
            .start_star_backfill_if_needed(provider, "octo", "counts")
            .await
            .unwrap());
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn star_backfill_write_failure_remains_incomplete_and_can_be_retried() {
        let Some(store) = test_store().await else {
            return;
        };
        let provider = RepositoryProvider::GitHub;
        store
            .watch_repo_for_stars(provider, "octo", "counts")
            .await
            .unwrap();
        store
            .start_star_backfill_if_needed(provider, "octo", "counts")
            .await
            .unwrap();
        sqlx::query("ALTER TABLE star_snapshots ADD CONSTRAINT fail_second_sample CHECK (star_count <> 101)")
            .execute(&store.pool).await.unwrap();
        let points = vec![
            ("2020-01-01T00:00:00Z".parse().unwrap(), 1),
            ("2021-01-01T00:00:00Z".parse().unwrap(), 101),
        ];
        assert!(store
            .complete_star_backfill(provider, "octo", "counts", &points)
            .await
            .is_err());
        assert!(!store
            .star_history_is_backfilled(provider, "octo", "counts")
            .await
            .unwrap());
        sqlx::query("ALTER TABLE star_snapshots DROP CONSTRAINT fail_second_sample")
            .execute(&store.pool)
            .await
            .unwrap();
        store
            .complete_star_backfill(provider, "octo", "counts", &points)
            .await
            .unwrap();
        assert!(store
            .star_history_is_backfilled(provider, "octo", "counts")
            .await
            .unwrap());
        assert_eq!(
            store
                .star_history(provider, "octo", "counts")
                .await
                .unwrap()
                .len(),
            2
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn star_history_is_backfilled_reflects_completion() {
        let Some(store) = test_store().await else {
            return;
        };
        store
            .watch_repo_for_stars(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();

        assert!(!store
            .star_history_is_backfilled(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap());

        store
            .start_star_backfill_if_needed(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();
        assert!(
            !store
                .star_history_is_backfilled(RepositoryProvider::GitHub, "octo", "counts")
                .await
                .unwrap(),
            "started but not completed yet"
        );

        store
            .complete_star_backfill(RepositoryProvider::GitHub, "octo", "counts", &[])
            .await
            .unwrap();
        assert!(store
            .star_history_is_backfilled(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap());
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn record_sloc_snapshot_upserts_same_day_instead_of_duplicating() {
        let Some(store) = test_store().await else {
            return;
        };
        let today = Utc::now().date_naive();

        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                today,
                1_000,
                "sha1",
                "backfill",
                None,
            )
            .await
            .unwrap();
        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                today,
                1_200,
                "sha2",
                "forward",
                None,
            )
            .await
            .unwrap();

        let history = store
            .sloc_history(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();

        assert_eq!(history, vec![(today, 1_200, "sha2".to_string(), None)]);
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn sloc_history_returns_snapshots_oldest_first() {
        let Some(store) = test_store().await else {
            return;
        };
        let today = Utc::now().date_naive();
        let yesterday = today - Duration::days(1);
        let last_week = today - Duration::days(7);

        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                today,
                3_000,
                "sha-today",
                "forward",
                None,
            )
            .await
            .unwrap();
        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                last_week,
                1_000,
                "sha-lw",
                "backfill",
                None,
            )
            .await
            .unwrap();
        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                yesterday,
                2_000,
                "sha-y",
                "backfill",
                None,
            )
            .await
            .unwrap();

        let history = store
            .sloc_history(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();

        assert_eq!(
            history,
            vec![
                (last_week, 1_000, "sha-lw".to_string(), None),
                (yesterday, 2_000, "sha-y".to_string(), None),
                (today, 3_000, "sha-today".to_string(), None)
            ]
        );
        let summary = store
            .sloc_history_summary(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();
        assert_eq!(summary, Some((last_week, 1_000, today, 3_000, 3)));

        // An empty tree sampled earlier is not where growth starts, and does
        // not count towards the three points a summary needs.
        for (repo, day, code) in [
            ("counts", last_week - Duration::days(7), 0),
            ("young", last_week, 0),
            ("young", yesterday, 10),
            ("young", today, 20),
        ] {
            store
                .record_sloc_snapshot(
                    RepositoryProvider::GitHub,
                    "octo",
                    repo,
                    day,
                    code,
                    "sha-zero",
                    "backfill",
                    None,
                )
                .await
                .unwrap();
        }
        let summary = store
            .sloc_history_summary(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();
        assert_eq!(summary, Some((last_week, 1_000, today, 3_000, 3)));
        assert_eq!(
            store
                .sloc_history_summary(RepositoryProvider::GitHub, "octo", "young")
                .await
                .unwrap(),
            None
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn sloc_history_roundtrips_per_language_code_lines() {
        let Some(store) = test_store().await else {
            return;
        };
        let today = Utc::now().date_naive();
        let yesterday = today - Duration::days(1);

        // A sample recorded with a language breakdown comes back with it; a
        // row recorded without one (pre-column writer) comes back as None.
        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                yesterday,
                1_000,
                "sha-old",
                "backfill",
                Some(std::collections::BTreeMap::from([
                    ("Rust".to_string(), 700),
                    ("TypeScript".to_string(), 300),
                ])),
            )
            .await
            .unwrap();
        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                today,
                1_500,
                "sha-new",
                "forward",
                None,
            )
            .await
            .unwrap();

        let history = store
            .sloc_history(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].0, yesterday);
        assert_eq!(history[0].1, 1_000);
        assert_eq!(history[0].2, "sha-old");
        let languages = history[0]
            .3
            .as_ref()
            .expect("the backfill sample recorded its language breakdown");
        assert_eq!(languages["Rust"], 700);
        assert_eq!(languages["TypeScript"], 300);
        assert!(
            history[1].3.is_none(),
            "a NULL languages column reads back as None"
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn sloc_history_is_empty_for_a_repo_with_no_snapshots() {
        let Some(store) = test_store().await else {
            return;
        };
        let history = store
            .sloc_history(RepositoryProvider::GitHub, "nobody", "watches-this")
            .await
            .unwrap();
        assert!(history.is_empty());
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn superseded_snapshots_are_hidden_until_re_recorded() {
        let Some(store) = test_store().await else {
            return;
        };
        let today = Utc::now().date_naive();
        let last_month = today - Duration::days(30);
        let two_months_ago = today - Duration::days(60);

        for (date, lines, sha) in [
            (two_months_ago, 100, "sha-old"),
            (today - Duration::days(45), 150, "sha-mid"),
            (last_month, 200, "sha-mid2"),
            (today, 400, "sha-now"),
        ] {
            store
                .record_sloc_snapshot(
                    RepositoryProvider::GitHub,
                    "octo",
                    "counts",
                    date,
                    lines,
                    sha,
                    "backfill",
                    None,
                )
                .await
                .unwrap();
        }

        let superseded = store
            .supersede_sloc_snapshots(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                &[today - Duration::days(45), last_month],
            )
            .await
            .unwrap();
        assert_eq!(superseded, 2);

        let history = store
            .sloc_history(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();
        assert_eq!(
            history,
            vec![
                (two_months_ago, 100, "sha-old".to_string(), None),
                (today, 400, "sha-now".to_string(), None)
            ]
        );

        // Re-recording a superseded date revives it: a fresh write always
        // beats a soft delete.
        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                last_month,
                210,
                "sha-mid2",
                "forward",
                None,
            )
            .await
            .unwrap();
        let history = store
            .sloc_history(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();
        assert_eq!(
            history,
            vec![
                (two_months_ago, 100, "sha-old".to_string(), None),
                (last_month, 210, "sha-mid2".to_string(), None),
                (today, 400, "sha-now".to_string(), None)
            ]
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn start_sloc_resample_if_needed_enforces_its_cooldown() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        store
            .watch_repo_for_stars(RepositoryProvider::GitHub, &owner, "count")
            .await
            .unwrap();

        let cooldown = std::time::Duration::from_secs(24 * 60 * 60);
        assert!(
            store
                .start_sloc_resample_if_needed(
                    RepositoryProvider::GitHub,
                    &owner,
                    "count",
                    cooldown
                )
                .await
                .unwrap(),
            "the first claim wins"
        );
        assert!(
            !store
                .start_sloc_resample_if_needed(
                    RepositoryProvider::GitHub,
                    &owner,
                    "count",
                    cooldown
                )
                .await
                .unwrap(),
            "a second claim inside the cooldown is refused"
        );
        assert!(
            !store
                .start_sloc_resample_if_needed(
                    RepositoryProvider::GitHub,
                    "nobody",
                    "watched-this",
                    cooldown
                )
                .await
                .unwrap(),
            "a repo that was never watched claims nothing"
        );

        // Age the marker past the cooldown: the claim becomes eligible again.
        sqlx::query(
            "UPDATE star_watch SET sloc_resample_started_at = NOW() - INTERVAL '25 hours' WHERE owner = $1",
        )
        .bind(&owner)
        .execute(&store.pool)
        .await
        .unwrap();
        assert!(
            store
                .start_sloc_resample_if_needed(
                    RepositoryProvider::GitHub,
                    &owner,
                    "count",
                    cooldown
                )
                .await
                .unwrap(),
            "an aged-out claim can be retaken"
        );
        store.drop_schema().await;
    }

    /// A `test_report` variant for `related_reports` tests: arbitrary repo
    /// name, top language and size, with `total_lines` overridable so a
    /// candidate can share its code count with the source without sharing
    /// the full size signature.
    fn related_repo_report(
        id: &str,
        owner: &str,
        repo: &str,
        language: &str,
        code: usize,
        lines: Option<usize>,
    ) -> Report {
        let mut report = test_report(id, owner, code);
        report.repository.name = repo.to_string();
        let stats = LanguageStats {
            files: 1,
            lines: lines.unwrap_or(code + 10),
            code,
            comments: 7,
            blanks: 3,
        };
        report.languages = vec![LanguageReport {
            name: language.to_string(),
            stats: stats.clone(),
            children: Vec::new(),
        }];
        report.total = stats;
        report
    }

    async fn save_related_repo_report(store: &Store, report: &Report) {
        store
            .save_report(report, AnalysisSource::Unknown)
            .await
            .unwrap();
    }

    /// `rank_related` keeps a top-N selection over cached keys; the reference
    /// sorts everything and recomputes the keys per comparison, the plain
    /// reading of the SQL it replaced. Sizes collide often on purpose, so the
    /// size-signature dedupe and every tie-break get exercised.
    #[test]
    fn rank_related_matches_a_full_sort() {
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let mut next = move |modulo: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % modulo
        };
        let languages = [None, Some("Rust"), Some("Go"), Some("C")];
        let base = chrono::Utc::now();
        let candidates: Vec<super::RelatedCandidate> = (0..3_000)
            .map(|i| super::RelatedCandidate {
                owner: format!("owner{}", next(40)),
                repo: format!("repo{i}"),
                top_language: languages[next(4) as usize].map(str::to_string),
                total_code: (next(10) > 0)
                    .then(|| [0, 1, 999, 1_000, 5_000][next(5) as usize] + next(60) as i64 * 37),
                total_lines: (next(10) > 0).then(|| 2_000 + next(8) as i64),
                created_at: base - Duration::seconds(next(50) as i64),
                indexable: next(2) == 0,
            })
            .collect();
        let reference = |language: Option<&str>, code: i64, lines: i64, limit: usize| {
            let distance = |c: &super::RelatedCandidate| {
                ((c.total_code.unwrap_or(0).max(1) as f64).ln() - (code.max(1) as f64).ln()).abs()
            };
            let same = |c: &super::RelatedCandidate| {
                language.is_some() && c.top_language.as_deref() == language
            };
            let rank = |a: &&super::RelatedCandidate, b: &&super::RelatedCandidate| {
                b.indexable
                    .cmp(&a.indexable)
                    .then_with(|| same(b).cmp(&same(a)))
                    .then_with(|| distance(a).total_cmp(&distance(b)))
                    .then_with(|| match (a.total_lines, b.total_lines) {
                        (Some(x), Some(y)) => y.cmp(&x),
                        (x, y) => x.is_none().cmp(&y.is_none()),
                    })
                    .then_with(|| b.created_at.cmp(&a.created_at))
                    .then_with(|| a.owner.cmp(&b.owner))
                    .then_with(|| a.repo.cmp(&b.repo))
            };
            let mut kept: Vec<&super::RelatedCandidate> = Vec::new();
            for c in candidates.iter().filter(|c| {
                !(c.owner == "owner7" && c.repo.eq_ignore_ascii_case("REPO7"))
                    && !(c.total_code == Some(code) && c.total_lines == Some(lines))
            }) {
                match kept
                    .iter_mut()
                    .find(|k| (k.total_code, k.total_lines) == (c.total_code, c.total_lines))
                {
                    Some(k) => {
                        if rank(&c, k).is_lt() {
                            *k = c
                        }
                    }
                    None => kept.push(c),
                }
            }
            kept.sort_by(rank);
            kept.truncate(limit);
            kept.iter().map(|c| c.repo.clone()).collect::<Vec<_>>()
        };
        for language in languages {
            for (code, lines) in [
                (1_000, 2_003),
                (0, 2_000),
                (5_000 + 37 * 3, 2_001),
                (123_456, 1),
            ] {
                for limit in [1, 6, 24] {
                    let ranked = super::rank_related(
                        &candidates,
                        RepositoryProvider::GitHub,
                        "OWNER7",
                        "repo7",
                        language,
                        code,
                        lines,
                        limit,
                    );
                    let names: Vec<String> = ranked.iter().map(|row| row.repo.clone()).collect();
                    assert_eq!(
                        names,
                        reference(language, code, lines, limit as usize),
                        "{language:?} {code} {lines} {limit}"
                    );
                }
            }
        }
    }

    fn related_full_names(rows: &[super::RelatedReportRow]) -> Vec<String> {
        rows.iter()
            .map(|row| format!("{}/{}", row.owner, row.repo))
            .collect()
    }

    #[tokio::test]
    async fn related_reports_excludes_case_insensitive_self_mirrors_and_duplicate_sizes() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("Example");

        // Source: "Example/Widget", 1_000 code / 1_010 lines, top language Rust.
        save_related_repo_report(
            &store,
            &related_repo_report("rel-src", &owner, "Widget", "Rust", 1_000, None),
        )
        .await;
        // Same repo in a different case but a DIFFERENT size: only the
        // case-insensitive self-exclusion can drop it.
        save_related_repo_report(
            &store,
            &related_repo_report(
                "rel-self-case",
                &owner.to_uppercase(),
                "widget",
                "Rust",
                500,
                None,
            ),
        )
        .await;
        // A different repo with the source's exact (code, lines) signature:
        // a mirror or renamed copy, excluded outright.
        save_related_repo_report(
            &store,
            &related_repo_report("rel-mirror", "someone-else", "clone", "Rust", 1_000, None),
        )
        .await;
        // Only the code count matches (lines differ): NOT a mirror, must stay.
        save_related_repo_report(
            &store,
            &related_repo_report(
                "rel-half-sig",
                "third-party",
                "similar",
                "Rust",
                1_000,
                Some(1_400),
            ),
        )
        .await;
        // Two distinct repos sharing a (2_000, 2_010) signature: only one
        // survives the size-signature dedupe.
        save_related_repo_report(
            &store,
            &related_repo_report("rel-dup-one", "dup-one", "one", "Rust", 2_000, None),
        )
        .await;
        save_related_repo_report(
            &store,
            &related_repo_report("rel-dup-two", "dup-two", "two", "Rust", 2_000, None),
        )
        .await;
        // An unambiguous healthy candidate.
        save_related_repo_report(
            &store,
            &related_repo_report("rel-healthy", "healthy", "neighbour", "Rust", 1_500, None),
        )
        .await;

        let rows = store
            .related_reports(
                RepositoryProvider::GitHub,
                &owner,
                "Widget",
                Some("Rust"),
                1_000,
                1_010,
                6,
            )
            .await
            .unwrap();
        let names = related_full_names(&rows);

        assert!(
            !names
                .iter()
                .any(|name| name.to_lowercase() == format!("{owner}/widget").to_lowercase()),
            "the source itself (in any case) must not be recommended: {names:?}"
        );
        assert!(
            !names.contains(&"someone-else/clone".to_string()),
            "an exact size-signature mirror must be excluded: {names:?}"
        );
        assert_eq!(
            names.iter().filter(|name| name.starts_with("dup-")).count(),
            1,
            "one row per distinct size signature: {names:?}"
        );
        assert_eq!(
            names.len(),
            3,
            "exactly the healthy candidate, the half-signature match and one duplicate survive: {names:?}"
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn related_reports_orders_by_relative_size_distance() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("Example");

        // Source: 1_000 code lines.
        save_related_repo_report(
            &store,
            &related_repo_report("rel-src", &owner, "Widget", "Rust", 1_000, None),
        )
        .await;
        // Absolute distance prefers the tiny repo (|100-1000| = 900 versus
        // |5000-1000| = 4000); relative distance correctly prefers the big
        // one (ratio 5 versus ratio 10).
        save_related_repo_report(
            &store,
            &related_repo_report("rel-tiny", "tiny", "repo", "Rust", 100, None),
        )
        .await;
        save_related_repo_report(
            &store,
            &related_repo_report("rel-big", "big", "repo", "Rust", 5_000, None),
        )
        .await;

        let rows = store
            .related_reports(
                RepositoryProvider::GitHub,
                &owner,
                "Widget",
                Some("Rust"),
                1_000,
                1_010,
                6,
            )
            .await
            .unwrap();
        let names = related_full_names(&rows);

        assert_eq!(
            names,
            vec!["big/repo".to_string(), "tiny/repo".to_string()],
            "ln-based distance ranks the 5x repo ahead of the 10x repo"
        );
        store.drop_schema().await;
    }

    fn history_report(
        id: &str,
        commit_sha: &str,
        code: usize,
        generated_at: chrono::DateTime<Utc>,
    ) -> Report {
        let mut report = test_report(id, "octo", code);
        report.commit_sha = commit_sha.to_string();
        report.ref_name = commit_sha.to_string();
        report.generated_at = generated_at;
        report
    }

    #[tokio::test]
    async fn latest_report_ignores_a_historical_sample_written_after_head() {
        let Some(store) = test_store().await else {
            return;
        };
        let today = Utc::now().date_naive();
        let now = Utc::now();

        // The user's HEAD report, then a suspect-point resample that re-analyzes
        // a years-old commit and is therefore the newest row for the repo.
        store
            .save_report(
                &history_report("head", "sha-head", 365_009, now - Duration::hours(2)),
                AnalysisSource::Web,
            )
            .await
            .unwrap();
        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "count",
                today,
                365_009,
                "sha-head",
                "forward",
                None,
            )
            .await
            .unwrap();
        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "count",
                today - Duration::days(1000),
                17_952,
                "sha-old",
                "resample",
                None,
            )
            .await
            .unwrap();
        store
            .save_report(
                &history_report("old", "sha-old", 17_952, now),
                AnalysisSource::SlocBackfill,
            )
            .await
            .unwrap();

        let latest = store
            .latest_report(RepositoryProvider::GitHub, "octo", "count")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.commit_sha, "sha-head");
        let card = store
            .latest_report_card(RepositoryProvider::GitHub, "octo", "count")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(card.commit_sha, "sha-head");
        let recent = store.recent_reports(10, 0).await.unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].commit_sha, "sha-head");
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn latest_report_accepts_the_forward_samplers_head_analysis() {
        let Some(store) = test_store().await else {
            return;
        };
        let today = Utc::now().date_naive();
        let now = Utc::now();

        // A stale user report, then the forward sampler analyzing a newer HEAD:
        // its report is the current state and must win.
        store
            .save_report(
                &history_report("stale", "sha-stale", 1_000, now - Duration::days(30)),
                AnalysisSource::Web,
            )
            .await
            .unwrap();
        store
            .save_report(
                &history_report("fresh", "sha-fresh", 1_200, now),
                AnalysisSource::SlocBackfill,
            )
            .await
            .unwrap();
        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "count",
                today,
                1_200,
                "sha-fresh",
                "forward",
                None,
            )
            .await
            .unwrap();

        let card = store
            .latest_report_card(RepositoryProvider::GitHub, "octo", "count")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(card.commit_sha, "sha-fresh");
        let related = store
            .related_reports(RepositoryProvider::GitHub, "other", "repo", None, 10, 20, 6)
            .await
            .unwrap();
        assert_eq!(related.len(), 1);
        assert_eq!(related[0].total_code, Some(1_200));
        sqlx::query("UPDATE sloc_snapshots SET superseded_at = NOW()")
            .execute(&store.pool)
            .await
            .unwrap();
        let related = store
            .related_reports(RepositoryProvider::GitHub, "other", "repo", None, 10, 20, 6)
            .await
            .unwrap();
        assert_eq!(related[0].total_code, Some(1_000));
        store.drop_schema().await;
    }

    /// A report under a chosen option set, with the analysis key the analyzer
    /// would have derived for it — so the row's `analysisOptions` body,
    /// `analysisKey` and `tokei_version` column agree the way real rows do.
    fn options_report(
        id: &str,
        owner: &str,
        name: &str,
        commit_sha: &str,
        code: usize,
        generated_at: chrono::DateTime<Utc>,
        options: AnalysisOptions,
    ) -> Report {
        let mut report = test_report(id, owner, code);
        report.repository.name = name.to_string();
        report.repository.html_url = format!("https://github.com/{owner}/{name}");
        report.commit_sha = commit_sha.to_string();
        report.generated_at = generated_at;
        report.analysis_options = options.clone();
        report.analysis_key = crate::analyzer::analysis_key(&options);
        report
    }

    /// The all-inclusive set the web app submits (`App.tsx`'s
    /// `defaultAnalysisOptions`, mirrored by serde's field-level defaults).
    fn include_all_options() -> AnalysisOptions {
        AnalysisOptions {
            ignored_dirs: Vec::new(),
            ignored_languages: Vec::new(),
            profile: crate::models::AnalysisProfile::Default,
            include_docs: true,
            include_tests: true,
            include_generated: true,
            respect_gitattributes: false,
        }
    }

    /// The live incident this guard exists for. `facebook/react`'s indexed
    /// report is the canonical-options ~365K-code row; a visitor's
    /// include-everything analysis then wrote a 698K row that became the
    /// newest, and — because `save_report`'s upsert keeps a row's
    /// `created_at` and the custom row never conflicts with the canonical
    /// one (different analysis key) — re-analyzing did not restore the
    /// public number. The SEO surfaces must keep answering with the canonical
    /// row no matter how much newer the custom one is.
    #[tokio::test]
    async fn seo_latest_ignores_a_custom_options_row_written_after_the_canonical_one() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("facebook");
        let now = Utc::now();

        let canonical = options_report(
            "incident-canonical",
            &owner,
            "react",
            "sha-indexed",
            365_001,
            now - Duration::days(90),
            AnalysisOptions::canonical(),
        );
        store
            .save_report(&canonical, AnalysisSource::Seed)
            .await
            .unwrap();
        store
            .save_report(
                &options_report(
                    "incident-include-all",
                    &owner,
                    "react",
                    "sha-indexed",
                    698_204,
                    now,
                    include_all_options(),
                ),
                AnalysisSource::Web,
            )
            .await
            .unwrap();

        // The public surfaces keep the indexed number...
        let card = store
            .latest_report_card(RepositoryProvider::GitHub, &owner, "react")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(card.commit_sha, "sha-indexed");
        assert_eq!(card.total.code, 365_001);
        assert_eq!(
            card.analysis_options.as_ref(),
            Some(&AnalysisOptions::canonical())
        );
        let recent = store.recent_reports(10, 0).await.unwrap();
        assert_eq!(recent.len(), 1, "one repository, one canonical row");
        assert_eq!(recent[0].total.code, 365_001);
        let sitemap = store.sitemap_entries().await.unwrap();
        assert_eq!(sitemap.len(), 1);
        assert_eq!(sitemap[0].total_code, 365_001);

        // ...while the interactive path (OG share cards) still reports the
        // newest row it has, custom options and all.
        let latest = store
            .latest_report(RepositoryProvider::GitHub, &owner, "react")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.total.code, 698_204);
        store.drop_schema().await;
    }

    /// Rows whose counting configuration is unknown — written before
    /// `analysisOptions` was persisted — cannot stand as the canonical public
    /// report either: the pre-options analyzer had no doc/test/generated
    /// filtering, so their numbers are the all-inclusive measurement in
    /// everything but spelling, and SG-04 forbids presenting an unknown
    /// configuration as the default one. The repository drops out of the SEO
    /// surfaces until a canonical row exists for it.
    #[tokio::test]
    async fn seo_latest_excludes_rows_that_predate_option_tracking() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octocounts");

        store
            .insert_raw_report(
                "legacy-only",
                "github",
                &owner,
                "legacy",
                "1111222233334444aaaa",
                "tokei-test:default",
                r#"{
                    "id": "legacy-only",
                    "repository": {"owner": "octocounts", "name": "legacy", "htmlUrl": "https://github.com/octocounts/legacy"},
                    "refName": "main",
                    "commitSha": "1111222233334444aaaa",
                    "generatedAt": "2024-02-29T11:30:15Z",
                    "durationMs": 1234,
                    "cached": false,
                    "tokeiVersion": "tokei-test",
                    "languages": [],
                    "total": {"files": 1, "lines": 10, "code": 9, "comments": 1, "blanks": 0}
                }"#,
                Utc::now(),
            )
            .await
            .unwrap();

        assert!(
            store
                .latest_report_card(RepositoryProvider::GitHub, &owner, "legacy")
                .await
                .unwrap()
                .is_none(),
            "a legacy row must not be the canonical report"
        );
        assert!(
            store.recent_reports(10, 0).await.unwrap().is_empty(),
            "a legacy-only repository leaves the SEO lists"
        );
        assert!(
            store.sitemap_entries().await.unwrap().is_empty(),
            "a legacy-only repository leaves the sitemap"
        );
        // Still served verbatim by identity, as it always was.
        assert!(
            store
                .latest_report(RepositoryProvider::GitHub, &owner, "legacy")
                .await
                .unwrap()
                .is_some(),
            "the interactive path keeps serving the legacy row"
        );
        store.drop_schema().await;
    }

    /// GitHub treats slug casing as the same repository; the SEO card lookup
    /// agrees, so a wrong-cased request resolves to the stored row (and the
    /// handler turns the row's own spelling into `canonicalSlug`).
    #[tokio::test]
    async fn latest_report_card_resolves_the_key_case_insensitively() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("rust-lang");

        store
            .save_report(
                &options_report(
                    "cased",
                    &owner,
                    "Rust",
                    "sha-cased",
                    2_306_821,
                    Utc::now(),
                    AnalysisOptions::canonical(),
                ),
                AnalysisSource::Seed,
            )
            .await
            .unwrap();

        for (asked_owner, asked_repo) in [
            (&owner, "rust"),
            (&owner.to_uppercase(), "RUST"),
            (&owner, "RuSt"),
        ] {
            let card = store
                .latest_report_card(RepositoryProvider::GitHub, asked_owner, asked_repo)
                .await
                .unwrap()
                .unwrap_or_else(|| panic!("case variant {asked_owner}/{asked_repo} must resolve"));
            assert_eq!(card.repo, "Rust", "the row's own casing wins");
        }
        store.drop_schema().await;
    }

    /// The compare-sitemap existence gate must answer on the same terms the
    /// report lookup serves: only canonical-options rows count. A repository
    /// whose only report is an include-all (web default) analysis stays out of
    /// the sitemap instead of sending crawlers to a /compare page that 404s.
    #[tokio::test]
    async fn repos_with_reports_requires_a_canonical_profile_report() {
        let Some(store) = test_store().await else {
            return;
        };
        let owner = unique_name("octo");
        let now = Utc::now();

        store
            .save_report(
                &options_report(
                    "indexable-canonical",
                    &owner,
                    "canonical-repo",
                    "sha-canonical",
                    10_000,
                    now,
                    AnalysisOptions::canonical(),
                ),
                AnalysisSource::Seed,
            )
            .await
            .unwrap();
        store
            .save_report(
                &options_report(
                    "indexable-include-all",
                    &owner,
                    "include-all-repo",
                    "sha-include-all",
                    20_000,
                    now,
                    include_all_options(),
                ),
                AnalysisSource::Web,
            )
            .await
            .unwrap();

        let wanted = vec![
            (
                RepositoryProvider::GitHub,
                owner.clone(),
                "canonical-repo".to_string(),
            ),
            (
                RepositoryProvider::GitHub,
                owner.clone(),
                "include-all-repo".to_string(),
            ),
            (
                RepositoryProvider::GitHub,
                owner.clone(),
                "never-analyzed".to_string(),
            ),
        ];
        let found = store.repos_with_reports(&wanted).await.unwrap();
        let found_keys: Vec<String> = found
            .iter()
            .map(|(_, found_owner, found_repo)| format!("{found_owner}/{found_repo}"))
            .collect();
        assert_eq!(found_keys, vec![format!("{owner}/canonical-repo")]);
        let sampler = options_report(
            "sampled",
            &owner,
            "sampled",
            "head",
            42,
            now,
            AnalysisOptions::canonical(),
        );
        store
            .save_report(&sampler, AnalysisSource::SlocBackfill)
            .await
            .unwrap();
        let key = (
            RepositoryProvider::GitHub,
            owner.clone(),
            "sampled".to_string(),
        );
        let duplicates = [key.clone(), key.clone()];
        assert!(store
            .repos_with_reports(&duplicates)
            .await
            .unwrap()
            .is_empty());
        let today = now.date_naive();
        for (day, sha) in [(today - Duration::days(1), "head"), (today, "newer")] {
            store
                .record_sloc_snapshot(key.0, &key.1, &key.2, day, 42, sha, "forward", None)
                .await
                .unwrap();
        }
        assert!(store
            .repos_with_reports(&duplicates)
            .await
            .unwrap()
            .is_empty());
        sqlx::query("UPDATE sloc_snapshots SET superseded_at = NOW() WHERE snapshot_date = $1")
            .bind(today)
            .execute(&store.pool)
            .await
            .unwrap();
        assert_eq!(
            store.repos_with_reports(&duplicates).await.unwrap(),
            vec![key]
        );
        store.drop_schema().await;
    }

    /// Rename-follow, end to end at the store layer: canonical report rows,
    /// both histories and the watch state all land under the new slug, the
    /// old slug stops answering, a redirect row is written, and the custom-
    /// options row that must not move does not move.
    #[tokio::test]
    async fn follow_repo_rename_rekeys_reports_history_and_watch_and_records_the_redirect() {
        let Some(store) = test_store().await else {
            return;
        };
        let old_owner = unique_name("facebook");
        let today = Utc::now().date_naive();
        let now = Utc::now();

        store
            .save_report(
                &options_report(
                    "rename-canonical",
                    &old_owner,
                    "react",
                    "sha-head",
                    365_001,
                    now - Duration::days(30),
                    AnalysisOptions::canonical(),
                ),
                AnalysisSource::Seed,
            )
            .await
            .unwrap();
        store
            .save_report(
                &options_report(
                    "rename-custom",
                    &old_owner,
                    "react",
                    "sha-head",
                    698_204,
                    now,
                    include_all_options(),
                ),
                AnalysisSource::Web,
            )
            .await
            .unwrap();
        for (days_ago, lines, sha) in [
            (400, 170_000, "sha-400"),
            (200, 300_000, "sha-200"),
            (0, 365_001, "sha-head"),
        ] {
            store
                .record_sloc_snapshot(
                    RepositoryProvider::GitHub,
                    &old_owner,
                    "react",
                    today - Duration::days(days_ago),
                    lines,
                    sha,
                    "backfill",
                    None,
                )
                .await
                .unwrap();
        }
        store
            .watch_repo_for_stars(RepositoryProvider::GitHub, &old_owner, "react")
            .await
            .unwrap();
        store
            .record_star_snapshot(
                RepositoryProvider::GitHub,
                &old_owner,
                "react",
                today - Duration::days(1),
                230_000,
            )
            .await
            .unwrap();

        let moved = store
            .follow_repo_rename(
                RepositoryProvider::GitHub,
                &old_owner,
                "react",
                "react",
                "react",
            )
            .await
            .unwrap();
        assert!(moved > 0, "reports and history rows must report as moved");

        // The canonical row answers under the new slug, body identity and all.
        let card = store
            .latest_report_card(RepositoryProvider::GitHub, "react", "react")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(card.total.code, 365_001);
        let reloaded = store.report("rename-canonical").await.unwrap().unwrap();
        assert_eq!(reloaded.repository.owner, "react");
        assert_eq!(reloaded.repository.name, "react");
        assert_eq!(
            reloaded.repository.html_url, "https://github.com/react/react",
            "the body's identity must follow the row's new key"
        );

        // Histories and watch state moved with it.
        let sloc = store
            .sloc_history(RepositoryProvider::GitHub, "react", "react")
            .await
            .unwrap();
        assert_eq!(sloc.len(), 3, "every history point survives the fold");
        assert_eq!(sloc.first().map(|(_, lines, ..)| *lines), Some(170_000));
        let stars = store
            .star_history(RepositoryProvider::GitHub, "react", "react")
            .await
            .unwrap();
        assert_eq!(stars.len(), 1);
        assert!(
            !store
                .watch_repo_for_stars(RepositoryProvider::GitHub, "react", "react")
                .await
                .unwrap(),
            "the watch row must already exist under the new key, so this call starts nothing"
        );
        assert!(
            store
                .watched_star_repos(today)
                .await
                .unwrap()
                .iter()
                .any(
                    |(provider, owner, repo)| *provider == RepositoryProvider::GitHub
                        && owner == "react"
                        && repo == "react"
                ),
            "the merged watch row is the only one for the repository"
        );

        // The custom-options row stays filed under the old slug...
        assert_eq!(
            store
                .latest_report(RepositoryProvider::GitHub, &old_owner, "react")
                .await
                .unwrap()
                .unwrap()
                .total
                .code,
            698_204,
            "a custom-options analysis is user data under the slug it was requested with"
        );
        // ...so the old slug no longer publishes a canonical report.
        assert!(store
            .latest_report_card(RepositoryProvider::GitHub, &old_owner, "react")
            .await
            .unwrap()
            .is_none());

        // And the redirect is on record for the API surfaces.
        assert_eq!(
            store
                .redirect_target(RepositoryProvider::GitHub, &old_owner, "react")
                .await
                .unwrap(),
            Some(("react".to_string(), "react".to_string()))
        );

        // Idempotent: nothing is left to move, and the redirect stands.
        assert_eq!(
            store
                .follow_repo_rename(
                    RepositoryProvider::GitHub,
                    &old_owner,
                    "react",
                    "react",
                    "react"
                )
                .await
                .unwrap(),
            0
        );
        store.drop_schema().await;
    }

    /// The merge case the production data actually presents: `react/react`
    /// already has rows and its own sampled history when `facebook/react`'s
    /// rows fold across. Both histories survive under the new key, a same-date
    /// collision keeps the later-written sample, and a report whose
    /// (commit_sha, analysis key) already exists under the new key is left
    /// behind rather than violating the table's uniqueness — the surviving row
    /// is the same analysis of the same commit.
    #[tokio::test]
    async fn follow_repo_rename_merges_into_an_existing_key_without_dropping_history() {
        let Some(store) = test_store().await else {
            return;
        };
        let old_owner = unique_name("facebook");
        let today = Utc::now().date_naive();
        let now = Utc::now();

        // Old slug: a canonical report on sha-shared plus an older one, and
        // snapshots written yesterday.
        for (id, sha, code, at) in [
            (
                "merge-shared",
                "sha-shared",
                365_001,
                now - Duration::days(10),
            ),
            (
                "merge-old-only",
                "sha-old-only",
                200_000,
                now - Duration::days(300),
            ),
        ] {
            store
                .save_report(
                    &options_report(
                        id,
                        &old_owner,
                        "react",
                        sha,
                        code,
                        at,
                        AnalysisOptions::canonical(),
                    ),
                    AnalysisSource::Seed,
                )
                .await
                .unwrap();
        }
        for (days_ago, lines) in [(30, 310_000), (60, 290_000)] {
            store
                .record_sloc_snapshot(
                    RepositoryProvider::GitHub,
                    &old_owner,
                    "react",
                    today - Duration::days(days_ago),
                    lines,
                    &format!("sha-{days_ago}"),
                    "backfill",
                    None,
                )
                .await
                .unwrap();
        }

        // New slug already holds the same commit under the same analysis key,
        // a newer report of its own, and a snapshot on a shared date written
        // *later* than the old slug's.
        store
            .save_report(
                &options_report(
                    "merge-kept",
                    "react",
                    "react",
                    "sha-shared",
                    365_001,
                    now - Duration::days(5),
                    AnalysisOptions::canonical(),
                ),
                AnalysisSource::Seed,
            )
            .await
            .unwrap();
        store
            .save_report(
                &options_report(
                    "merge-new",
                    "react",
                    "react",
                    "sha-new-head",
                    366_500,
                    now,
                    AnalysisOptions::canonical(),
                ),
                AnalysisSource::Seed,
            )
            .await
            .unwrap();
        for (days_ago, lines, sha) in [(30, 312_000, "sha-new-side"), (0, 312_000, "sha-new-head")]
        {
            store
                .record_sloc_snapshot(
                    RepositoryProvider::GitHub,
                    "react",
                    "react",
                    today - Duration::days(days_ago),
                    lines,
                    sha,
                    "forward",
                    None,
                )
                .await
                .unwrap();
        }

        store
            .follow_repo_rename(
                RepositoryProvider::GitHub,
                &old_owner,
                "react",
                "react",
                "react",
            )
            .await
            .unwrap();

        // Merged history: three distinct dates, the shared date carrying the
        // later-written (new-slug) sample.
        let sloc = store
            .sloc_history(RepositoryProvider::GitHub, "react", "react")
            .await
            .unwrap();
        assert_eq!(sloc.len(), 3, "both histories' points survive");
        assert_eq!(sloc[0].1, 290_000, "old-slug-only date survives");
        assert_eq!(
            sloc[1].1, 312_000,
            "shared date keeps the later-written sample"
        );
        assert_eq!(sloc[2].1, 312_000);

        // Reports: the duplicate analysis is gone (the new-key row is the same
        // analysis of the same commit), and the newest canonical row is the
        // merged latest.
        assert!(
            store.report("merge-kept").await.unwrap().is_some(),
            "the pre-existing new-key row survives"
        );
        assert!(
            store.report("merge-shared").await.unwrap().is_none(),
            "the colliding old-key row is deleted, not left publishing under the old slug"
        );
        let card = store
            .latest_report_card(RepositoryProvider::GitHub, "react", "react")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(card.commit_sha, "sha-new-head");
        assert!(
            store
                .latest_report_card(RepositoryProvider::GitHub, &old_owner, "react")
                .await
                .unwrap()
                .is_none(),
            "the fold empties the old slug of canonical rows entirely"
        );
        store.drop_schema().await;
    }

    /// Redirect chains (a repository renamed twice) resolve to the final slug,
    /// capped so a corrupt cycle cannot loop.
    #[tokio::test]
    async fn redirect_target_follows_a_chain_of_renames() {
        let Some(store) = test_store().await else {
            return;
        };
        let first = unique_name("first");
        let second = unique_name("second");

        store
            .save_report(
                &options_report(
                    "chain",
                    &first,
                    "repo",
                    "sha-chain",
                    1_000,
                    Utc::now(),
                    AnalysisOptions::canonical(),
                ),
                AnalysisSource::Seed,
            )
            .await
            .unwrap();
        store
            .follow_repo_rename(RepositoryProvider::GitHub, &first, "repo", &second, "repo")
            .await
            .unwrap();
        store
            .follow_repo_rename(RepositoryProvider::GitHub, &second, "repo", "third", "repo")
            .await
            .unwrap();

        assert_eq!(
            store
                .redirect_target(RepositoryProvider::GitHub, &first, "repo")
                .await
                .unwrap(),
            Some(("third".to_string(), "repo".to_string())),
            "a two-hop chain resolves to the final slug"
        );
        assert_eq!(
            store
                .redirect_target(RepositoryProvider::GitHub, "third", "repo")
                .await
                .unwrap(),
            None,
            "the final slug has no redirect of its own"
        );
        assert_eq!(
            store
                .redirect_target(RepositoryProvider::GitHub, "never", "existed")
                .await
                .unwrap(),
            None
        );
        store.drop_schema().await;
    }

    /// The startup pass folds the curated seed pairs and is idempotent — the
    /// second run is a no-op, which is what makes running it at every boot
    /// safe.
    #[tokio::test]
    async fn migrate_repo_renames_folds_the_seed_pairs_and_is_idempotent() {
        let Some(store) = test_store().await else {
            return;
        };

        store
            .save_report(
                &options_report(
                    "seed-fold",
                    "facebook",
                    "react",
                    "sha-seed",
                    365_001,
                    Utc::now(),
                    AnalysisOptions::canonical(),
                ),
                AnalysisSource::Seed,
            )
            .await
            .unwrap();

        let moved = store.migrate_repo_renames().await.unwrap();
        assert!(moved > 0, "the facebook/react seed pair must fold");
        assert!(
            store
                .latest_report_card(RepositoryProvider::GitHub, "react", "react")
                .await
                .unwrap()
                .is_some(),
            "the folded row answers under the current slug"
        );
        assert_eq!(
            store.migrate_repo_renames().await.unwrap(),
            0,
            "a second pass has nothing left to move"
        );
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn latest_sloc_snapshot_returns_the_newest_live_point() {
        let Some(store) = test_store().await else {
            return;
        };
        let today = Utc::now().date_naive();
        let yesterday = today - Duration::days(1);

        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                yesterday,
                1_000,
                "sha-old",
                "backfill",
                None,
            )
            .await
            .unwrap();
        store
            .record_sloc_snapshot(
                RepositoryProvider::GitHub,
                "octo",
                "counts",
                today,
                1_500,
                "sha-new",
                "forward",
                None,
            )
            .await
            .unwrap();

        let latest = store
            .latest_sloc_snapshot(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();
        assert_eq!(latest, Some((today, 1_500, "sha-new".to_string())));

        // A superseded newest point must not become the "latest" either.
        store
            .supersede_sloc_snapshots(RepositoryProvider::GitHub, "octo", "counts", &[today])
            .await
            .unwrap();
        let latest = store
            .latest_sloc_snapshot(RepositoryProvider::GitHub, "octo", "counts")
            .await
            .unwrap();
        assert_eq!(latest, Some((yesterday, 1_000, "sha-old".to_string())));
        store.drop_schema().await;
    }

    #[tokio::test]
    async fn watched_sloc_repos_lists_only_completed_backfills() {
        let Some(store) = test_store().await else {
            return;
        };
        store
            .watch_repo_for_stars(RepositoryProvider::GitHub, "octo", "done")
            .await
            .unwrap();
        store
            .watch_repo_for_stars(RepositoryProvider::GitHub, "octo", "pending")
            .await
            .unwrap();

        store
            .start_sloc_backfill_if_needed(
                RepositoryProvider::GitHub,
                "octo",
                "done",
                std::time::Duration::from_secs(900),
            )
            .await
            .unwrap();
        store
            .mark_sloc_backfill_completed(RepositoryProvider::GitHub, "octo", "done")
            .await
            .unwrap();
        store
            .start_sloc_backfill_if_needed(
                RepositoryProvider::GitHub,
                "octo",
                "pending",
                std::time::Duration::from_secs(900),
            )
            .await
            .unwrap();

        let repos = store.watched_sloc_repos().await.unwrap();
        assert_eq!(
            repos,
            vec![(
                RepositoryProvider::GitHub,
                "octo".to_string(),
                "done".to_string()
            )]
        );
        store.drop_schema().await;
    }

    async fn test_store() -> Option<TestStore> {
        let database_url = std::env::var("TEST_DATABASE_URL")
            .or_else(|_| std::env::var("DATABASE_URL"))
            .ok()?;
        if !database_url.starts_with("postgres://") && !database_url.starts_with("postgresql://") {
            eprintln!("skipping postgres store test because DATABASE_URL is not postgres");
            return None;
        }
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .connect(&database_url)
            .await
            .unwrap();
        let schema = unique_name("test_schema");
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(&format!("SET search_path TO {schema}"))
            .execute(&pool)
            .await
            .unwrap();
        let store = Store::new(pool);
        store.migrate().await.unwrap();
        Some(TestStore { store, schema })
    }

    #[tokio::test]
    async fn file_snapshots_are_replaced_versioned_and_trimmed() {
        let Some(test) = test_store().await else {
            return;
        };
        let store = &test.store;
        let github = RepositoryProvider::GitHub;
        let load = |repo: &'static str, version: &'static str| async move {
            store
                .file_snapshot(github, "Octo", repo, version)
                .await
                .unwrap()
        };
        for (repo, data) in [("One", "old"), ("one", "newer"), ("two", "12345")] {
            store
                .save_file_snapshot(github, "octo", repo, "v1", data.as_bytes())
                .await
                .unwrap();
        }
        assert_eq!(load("ONE", "v1").await.unwrap(), b"newer");
        assert!(load("one", "v2").await.is_none());

        // Ten bytes in all: the older one goes once they do not fit.
        for (limit, kept) in [(10, true), (9, false)] {
            let mut tx = store.pool.begin().await.unwrap();
            Store::trim_file_snapshots(&mut tx, limit).await.unwrap();
            tx.commit().await.unwrap();
            assert_eq!(load("one", "v1").await.is_some(), kept);
            assert!(load("two", "v1").await.is_some());
        }

        store
            .follow_repo_rename(github, "octo", "two", "octo", "three")
            .await
            .unwrap();
        assert!(load("two", "v1").await.is_none());
        test.drop_schema().await;
    }

    async fn cleanup(store: &Store, config: CleanupConfig) -> super::CleanupStats {
        for _ in 0..10 {
            let stats = store.cleanup(config).await.unwrap();
            if !stats.skipped_locked {
                return stats;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        panic!("cleanup advisory lock stayed busy");
    }

    fn unique_name(prefix: &str) -> String {
        format!("{prefix}_{}", Uuid::new_v4().simple())
    }

    fn test_job_key(owner: &str) -> JobKey<'_> {
        JobKey {
            provider: RepositoryProvider::GitHub,
            owner,
            repo: "count",
            commit_sha: "abc123",
            tokei_version: "tokei-test:default",
            source: AnalysisSource::Unknown,
        }
    }

    struct TestStore {
        store: Store,
        schema: String,
    }

    impl TestStore {
        async fn drop_schema(self) {
            sqlx::query(&format!("DROP SCHEMA IF EXISTS {} CASCADE", self.schema))
                .execute(&self.store.pool)
                .await
                .unwrap();
        }

        async fn column_type(&self, table: &str, column: &str) -> anyhow::Result<String> {
            sqlx::query_scalar(
                r#"
                SELECT data_type
                FROM information_schema.columns
                WHERE table_schema = current_schema()
                AND table_name = $1
                AND column_name = $2
                "#,
            )
            .bind(table)
            .bind(column)
            .fetch_one(&self.store.pool)
            .await
            .map_err(Into::into)
        }
    }

    impl Deref for TestStore {
        type Target = Store;

        fn deref(&self) -> &Self::Target {
            &self.store
        }
    }

    fn test_report(id: &str, owner: &str, code: usize) -> Report {
        Report {
            id: id.to_string(),
            repository: Repository {
                provider: RepositoryProvider::GitHub,
                owner: owner.to_string(),
                name: "count".to_string(),
                html_url: "https://github.com/octo/count".to_string(),
                stars: None,
            },
            ref_name: "main".to_string(),
            commit_sha: "abc123".to_string(),
            generated_at: Utc::now(),
            duration_ms: 42,
            cached: false,
            tokei_version: "tokei-test".to_string(),
            analysis_key: "tokei-test:default".to_string(),
            analysis_options: AnalysisOptions::default(),
            counting_policy: None,
            languages: vec![LanguageReport {
                name: "Rust".to_string(),
                stats: LanguageStats {
                    files: 5,
                    lines: code + 10,
                    code,
                    comments: 7,
                    blanks: 3,
                },
                children: Vec::new(),
            }],
            total: LanguageStats {
                files: 5,
                lines: code + 10,
                code,
                comments: 7,
                blanks: 3,
            },
        }
    }
}
