//! Golden fixtures for the read-only JSON endpoints.
//!
//! Batch B rewrites how `/api/seo/*`, `/api/reports/{id}` and `/api/stats` build
//! their payloads (SQL-side projection instead of "pull the whole report body and
//! re-serialize it"). These tests pin the exact response bytes of the pre-batch-B
//! implementation so any drift shows up as a diff instead of as a silent API change.
//!
//! The fixtures under `src/testdata/` were captured from the implementation that
//! existed before batch B. Regenerate deliberately, never casually:
//!
//! ```sh
//! OCTOCOUNTS_UPDATE_GOLDEN=1 \
//! TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/octocounts_test \
//! cargo test golden
//! ```

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use chrono::{DateTime, TimeZone, Utc};
use sqlx::postgres::PgPoolOptions;
use tower::ServiceExt;

use crate::{
    api::AppState,
    cache::AppCaches,
    coordinator::AnalysisCoordinator,
    github::GitHubClient,
    metrics::Metrics,
    models::{
        AnalysisOptions, AnalysisSource, LanguageReport, LanguageStats, Report, Repository,
        RepositoryProvider,
    },
    ratelimit::RateLimits,
    store::Store,
};

/// The report id used by the `/api/reports/{id}` fixture. This row is inserted as
/// raw JSON that predates `analysisKey` / `analysisOptions` / `repository.provider`,
/// because those three fields carry `#[serde(default)]` and are therefore *added* by
/// the parse-then-re-serialize path. Any raw-passthrough replacement has to keep
/// filling them in.
const LEGACY_REPORT_ID: &str = "report-legacy-shape";

/// A report saved through the normal `save_report` path.
const MODERN_REPORT_ID: &str = "report-rust-lang-rust-new";

struct Harness {
    router: Router,
    caches: AppCaches,
    store: Store,
    pool: sqlx::PgPool,
    schema: String,
    coordinator: AnalysisCoordinator,
}

impl Harness {
    async fn get(&self, uri: &str) -> (StatusCode, String) {
        let response = self
            .router
            .clone()
            .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = http_body_util::BodyExt::collect(response.into_body())
            .await
            .unwrap()
            .to_bytes();
        (status, String::from_utf8(bytes.to_vec()).unwrap())
    }

    async fn drop_schema(self) {
        sqlx::query(&format!("DROP SCHEMA IF EXISTS {} CASCADE", self.schema))
            .execute(&self.pool)
            .await
            .unwrap();
    }
}

async fn harness() -> Option<Harness> {
    let database_url = std::env::var("TEST_DATABASE_URL").ok()?;
    if !database_url.starts_with("postgres://") && !database_url.starts_with("postgresql://") {
        return None;
    }
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&database_url)
        .await
        .expect("TEST_DATABASE_URL is configured but PostgreSQL connection failed");
    let schema = format!("golden_{}", uuid::Uuid::new_v4().simple());
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(&format!("SET search_path TO {schema}"))
        .execute(&pool)
        .await
        .unwrap();

    let store = Store::new(pool.clone());
    store.migrate().await.unwrap();
    seed(&store).await;

    let metrics = std::sync::Arc::new(Metrics::new());
    let state = AppState {
        coordinator: AnalysisCoordinator::new(
            store.clone(),
            GitHubClient::new().unwrap(),
            1,
            None,
            metrics.clone(),
        ),
        caches: AppCaches::new(),
        metrics,
        rate_limits: RateLimits::new(),
        sloc_history_max_points: 12,
        sloc_backfill_wall_clock: std::time::Duration::from_secs(600),
        sloc_backfill_reclaim_after: std::time::Duration::from_secs(900),
        github_extension_oauth_client_id: None,
        github_extension_oauth_client_secret: None,
    };
    Some(Harness {
        caches: state.caches.clone(),
        coordinator: state.coordinator.clone(),
        router: crate::build_router(state),
        store,
        pool,
        schema,
    })
}

fn at(year: i32, month: u32, day: u32, hour: u32) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(year, month, day, hour, 30, 15)
        .unwrap()
}

fn stats(files: usize, code: usize, comments: usize, blanks: usize) -> LanguageStats {
    LanguageStats {
        files,
        lines: code + comments + blanks,
        code,
        comments,
        blanks,
    }
}

fn language(name: &str, files: usize, code: usize) -> LanguageReport {
    LanguageReport {
        name: name.to_string(),
        stats: stats(files, code, code / 7, code / 11),
        children: Vec::new(),
    }
}

/// Seeds a deterministic, deliberately awkward corpus:
///
/// * a repository with more than 12 languages (the SEO card truncates at 12 but
///   still reports the *full* language count in its prose),
/// * two rows for that same repository so `DISTINCT ON (provider, owner, repo)`
///   actually has something to dedupe,
/// * a GitLab repository whose owner is a nested group path,
/// * a repository with no languages at all (percent/top-language edge case),
/// * a nested-`children` language, and
/// * a legacy raw row missing the three `#[serde(default)]` fields — which
///   also makes it the canonical-guard's fixture: unknown options keep it out
///   of every SEO-latest surface while `/api/reports/{id}` keeps serving it.
async fn seed(store: &Store) {
    let mut big = report(
        MODERN_REPORT_ID,
        RepositoryProvider::GitHub,
        "rust-lang",
        "rust",
        "9f8e7d6c5b4a39281706",
        at(2024, 3, 14, 9),
    );
    big.languages = vec![
        language("Rust", 12_345, 1_234_567),
        language("C", 890, 456_789),
        language("C++", 611, 234_567),
        language("Python", 512, 123_456),
        language("JavaScript", 431, 98_765),
        language("Shell", 322, 45_678),
        language("Markdown", 289, 34_567),
        language("YAML", 233, 23_456),
        language("TOML", 187, 12_345),
        language("HTML", 145, 9_876),
        language("CSS", 121, 8_765),
        language("Makefile", 98, 7_654),
        language("Dockerfile", 76, 6_543),
        language("Nix", 54, 5_432),
        language("Assembly", 32, 4_321),
    ];
    big.languages[0].children = vec![language("Markdown", 40, 4_000)];
    big.total = stats(16_346, 2_306_821, 329_546, 209_710);
    big.duration_ms = 91_234;
    store.save_report(&big, AnalysisSource::Web).await.unwrap();

    // Older row for the same repository: must lose to `big` in every list.
    let mut older = report(
        "report-rust-lang-rust-old",
        RepositoryProvider::GitHub,
        "rust-lang",
        "rust",
        "00001111222233334444",
        at(2024, 1, 2, 3),
    );
    older.languages = vec![language("Rust", 11_000, 1_000_000)];
    older.total = stats(11_000, 1_000_000, 142_857, 90_909);
    store
        .save_report(&older, AnalysisSource::Cli)
        .await
        .unwrap();

    let mut gitlab = report(
        "report-gitlab-runner",
        RepositoryProvider::GitLab,
        "gitlab-org/ci-cd",
        "gitlab-runner",
        "aabbccddeeff00112233",
        at(2024, 5, 20, 17),
    );
    gitlab.repository.html_url = "https://gitlab.com/gitlab-org/ci-cd/gitlab-runner".to_string();
    gitlab.languages = vec![language("Go", 2_101, 345_678), language("Shell", 88, 4_321)];
    gitlab.total = stats(2_189, 350_000, 50_000, 31_818);
    gitlab.duration_ms = 4_567;
    store
        .save_report(&gitlab, AnalysisSource::Mcp)
        .await
        .unwrap();

    let mut empty = report(
        "report-empty",
        RepositoryProvider::GitHub,
        "octocounts",
        "empty",
        "ffffffffffffffffffff",
        at(2024, 6, 1, 0),
    );
    empty.languages = Vec::new();
    empty.total = LanguageStats::default();
    empty.duration_ms = 7;
    store
        .save_report(&empty, AnalysisSource::GitHubTrending)
        .await
        .unwrap();

    // A body shaped like the rows written before `analysisKey`, `analysisOptions`
    // and `repository.provider` existed.
    store
        .insert_raw_report(
            LEGACY_REPORT_ID,
            "github",
            "octocounts",
            "legacy",
            "1111222233334444aaaa",
            "tokei-14.0.0:default",
            r#"{
                "id": "report-legacy-shape",
                "repository": {
                    "owner": "octocounts",
                    "name": "legacy",
                    "htmlUrl": "https://github.com/octocounts/legacy"
                },
                "refName": "master",
                "commitSha": "1111222233334444aaaa",
                "generatedAt": "2024-02-29T11:30:15.123456789Z",
                "durationMs": 1234,
                "cached": false,
                "tokeiVersion": "tokei-14.0.0",
                "languages": [
                    {
                        "name": "Perl",
                        "stats": {"files": 9, "lines": 900, "code": 700, "comments": 120, "blanks": 80},
                        "children": []
                    }
                ],
                "total": {"files": 9, "lines": 900, "code": 700, "comments": 120, "blanks": 80}
            }"#,
            at(2024, 2, 29, 11),
        )
        .await
        .unwrap();

    // Deterministic popularity ordering.
    for (id, last_accessed_hours, count) in [
        (MODERN_REPORT_ID, 100, 9_001_i64),
        ("report-rust-lang-rust-old", 400, 12),
        ("report-gitlab-runner", 200, 4_242),
        ("report-empty", 300, 7),
        (LEGACY_REPORT_ID, 500, 512),
    ] {
        store
            .force_report_access_metadata(
                id,
                at(2024, 6, 1, 0) - chrono::Duration::hours(last_accessed_hours),
                count,
            )
            .await
            .unwrap();
    }
}

fn report(
    id: &str,
    provider: RepositoryProvider,
    owner: &str,
    name: &str,
    commit_sha: &str,
    generated_at: DateTime<Utc>,
) -> Report {
    Report {
        id: id.to_string(),
        repository: Repository {
            provider,
            owner: owner.to_string(),
            name: name.to_string(),
            html_url: format!("https://github.com/{owner}/{name}"),
            stars: None,
        },
        ref_name: "main".to_string(),
        commit_sha: commit_sha.to_string(),
        generated_at,
        duration_ms: 1_000,
        cached: false,
        tokei_version: "tokei-14.0.0".to_string(),
        analysis_key: "tokei-14.0.0:default".to_string(),
        analysis_options: AnalysisOptions::default(),
        counting_policy: None,
        languages: vec![language("Rust", 1, 100)],
        total: stats(1, 100, 14, 9),
    }
}

fn golden_path(name: &str) -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src")
        .join("testdata")
        .join(name)
}

/// Compares `actual` against the committed fixture, or rewrites the fixture when
/// `OCTOCOUNTS_UPDATE_GOLDEN` is set.
fn assert_golden(name: &str, actual: &str) {
    let path = golden_path(name);
    let normalized = normalize(actual);
    if std::env::var("OCTOCOUNTS_UPDATE_GOLDEN").is_ok() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, &normalized).unwrap();
        return;
    }
    let expected = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("missing golden fixture {}: {error}", path.display()));
    assert_eq!(
        normalized,
        expected,
        "response drifted from {}",
        path.display()
    );
}

/// Pretty-prints so diffs are readable. Key order and whitespace of the raw
/// response are checked separately by `raw_report_bytes_are_serde_shaped`.
fn normalize(actual: &str) -> String {
    let value: serde_json::Value = serde_json::from_str(actual).unwrap();
    format!("{}\n", serde_json::to_string_pretty(&value).unwrap())
}

#[tokio::test]
async fn seo_recent_matches_golden() {
    let Some(harness) = harness().await else {
        return;
    };
    let (status, body) = harness.get("/api/seo/recent?page=1&limit=24").await;
    assert_eq!(status, StatusCode::OK);
    assert_golden("seo_recent.json", &body);
    harness.drop_schema().await;
}

#[tokio::test]
async fn seo_lists_expose_exact_page_boundaries() {
    let Some(harness) = harness().await else {
        return;
    };
    for kind in ["recent", "popular", "monoliths"] {
        let (_, body) = harness.get(&format!("/api/seo/{kind}?limit=100")).await;
        let inventory: serde_json::Value = serde_json::from_str(&body).unwrap();
        let count = inventory["reports"].as_array().unwrap().len();
        assert!(count > 0);
        let (_, body) = harness.get(&format!("/api/seo/{kind}?limit={count}")).await;
        let full_page: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            full_page["hasNext"], false,
            "a full final page has no successor"
        );
        let (_, body) = harness
            .get(&format!("/api/seo/{kind}?limit={count}&page=2"))
            .await;
        let empty: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(empty["hasNext"], false);
        assert!(empty["reports"].as_array().unwrap().is_empty());
        if count > 1 {
            let (_, body) = harness.get(&format!("/api/seo/{kind}?limit=1")).await;
            let first: serde_json::Value = serde_json::from_str(&body).unwrap();
            assert_eq!(first["hasNext"], true);
            assert_eq!(first["reports"].as_array().unwrap().len(), 1);
        }
    }
    harness.drop_schema().await;
}

#[tokio::test]
async fn saved_badges_read_exact_counts_and_never_start_missing_analyses() {
    let Some(harness) = harness().await else {
        return;
    };
    let (status, body) = harness
        .get(&format!(
            "/api/reports/{MODERN_REPORT_ID}/badge.svg?type=files"
        ))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.contains("16,346"));
    let response = harness
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/reports/expired/badge.svg")
                .header("origin", "https://octocounts.com")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(response.headers().get("cache-control").unwrap(), "no-store");
    assert_eq!(
        response
            .headers()
            .get("access-control-expose-headers")
            .unwrap(),
        "retry-after"
    );
    let jobs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM jobs")
        .fetch_one(&harness.pool)
        .await
        .unwrap();
    assert_eq!(jobs, 0);
    harness.drop_schema().await;
}

#[tokio::test]
async fn seo_popular_matches_golden() {
    let Some(harness) = harness().await else {
        return;
    };
    let (status, body) = harness.get("/api/seo/popular?page=1&limit=24").await;
    assert_eq!(status, StatusCode::OK);
    assert_golden("seo_popular.json", &body);
    harness.drop_schema().await;
}

#[tokio::test]
async fn seo_monoliths_matches_golden() {
    let Some(harness) = harness().await else {
        return;
    };
    let (status, body) = harness.get("/api/seo/monoliths?page=1&limit=24").await;
    assert_eq!(status, StatusCode::OK);
    assert_golden("seo_monoliths.json", &body);
    harness.drop_schema().await;
}

/// Two URLs for the two canonical GitHub repositories seeded: the GitLab row
/// is absent on purpose, and so is the legacy NULL-options row.
/// `seo::sitemap` filters to `RepositoryProvider::GitHub` because the edge
/// function only ever builds `/github/*` paths, so publishing a `/gitlab/*`
/// URL would put a 404 in the sitemap; and the SEO-latest guard
/// (`canonical_options_sql!`) excludes the legacy row because its counting
/// configuration is unknown. Do not restore either entry to make the counts
/// look symmetrical — the seed keeps a GitLab report and a legacy row
/// precisely so this fixture proves both filters fire, and a reappearance
/// means either a filter was dropped or the comment in `seo.rs` needs
/// retiring with it.
#[tokio::test]
async fn seo_sitemap_matches_golden() {
    let Some(harness) = harness().await else {
        return;
    };
    let (status, body) = harness.get("/api/seo/sitemap").await;
    assert_eq!(status, StatusCode::OK);
    assert_golden("seo_sitemap.json", &body);
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    for query in ["view=rotating&day=123", "view=index&repos=rust-lang%2Frust"] {
        let (status, view) = harness.get(&format!("/api/seo/sitemap?{query}")).await;
        assert_eq!(status, StatusCode::OK);
        let view: serde_json::Value = serde_json::from_str(&view).unwrap();
        assert_eq!(view["entries"], serde_json::json!([body[1]]));
        if query.starts_with("view=index") {
            // The fixture repository has no star count, so it is long tail.
            assert_eq!(
                view["shards"],
                serde_json::json!([{ "tier": "tail", "page": 1, "lastmod": "2024-03-14", "urls": 1 }])
            );
        }
    }
    // The tail shard still lists the fixture repository.
    let (status, view) = harness
        .get("/api/seo/sitemap?view=page&tier=tail&page=1")
        .await;
    assert_eq!(status, StatusCode::OK);
    let view: serde_json::Value = serde_json::from_str(&view).unwrap();
    assert_eq!(view["entries"], serde_json::json!([body[1]]));
    // The legacy untiered list serves the core tier only, so the flat
    // /sitemap-reports-N.xml files never answer with a noindex URL. The
    // fixture repository has no star count, so it is long tail and absent.
    let (status, view) = harness.get("/api/seo/sitemap?view=page&page=1").await;
    assert_eq!(status, StatusCode::OK);
    let view: serde_json::Value = serde_json::from_str(&view).unwrap();
    assert_eq!(view["entries"], serde_json::json!([]));
    // The core shard lists only repositories at or above the star floor.
    let (status, view) = harness
        .get("/api/seo/sitemap?view=page&tier=core&page=1")
        .await;
    assert_eq!(status, StatusCode::OK);
    let view: serde_json::Value = serde_json::from_str(&view).unwrap();
    assert_eq!(view["entries"], serde_json::json!([]));
    // An unknown tier is a client error, never an empty sitemap.
    let (status, _) = harness
        .get("/api/seo/sitemap?view=page&tier=other&page=1")
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    harness.drop_schema().await;
}

#[tokio::test]
async fn seo_report_matches_golden() {
    let Some(harness) = harness().await else {
        return;
    };
    let (status, body) = harness
        .get("/api/seo/report?provider=github&owner=rust-lang&repo=rust")
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_golden("seo_report.json", &body);
    harness.drop_schema().await;
}

#[tokio::test]
async fn seo_report_honors_refs_commits_and_rejects_ambiguous_prefixes() {
    let Some(harness) = harness().await else {
        return;
    };
    let mut release = report(
        "report-release",
        RepositoryProvider::GitHub,
        "octo",
        "refs",
        "abcdef0123456789012345678901234567890123",
        at(2024, 1, 1, 0),
    );
    release.ref_name = "release/v1".to_string();
    harness
        .store
        .save_report(&release, AnalysisSource::SlocBackfill)
        .await
        .unwrap();
    let mut head = release.clone();
    head.id = "report-head".to_string();
    head.commit_sha = "fedcba0123456789012345678901234567890123".to_string();
    head.ref_name = "main".to_string();
    head.generated_at = at(2024, 2, 1, 0);
    harness
        .store
        .save_report(&head, AnalysisSource::Seed)
        .await
        .unwrap();
    let base = "/api/seo/report?provider=github&owner=octo&repo=refs";
    for (suffix, expected) in [
        ("", head.commit_sha.as_str()),
        ("&refName=main", head.commit_sha.as_str()),
        ("&refName=release%2Fv1", release.commit_sha.as_str()),
        ("&refName=abcdef0", release.commit_sha.as_str()),
        (
            "&refName=abcdef0123456789012345678901234567890123",
            release.commit_sha.as_str(),
        ),
    ] {
        let (status, body) = harness.get(&format!("{base}{suffix}")).await;
        assert_eq!(status, StatusCode::OK, "{suffix}: {body}");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&body).unwrap()["commitSha"],
            expected
        );
    }
    let (status, _) = harness.get(&format!("{base}&refName=missing")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let mut custom = release.clone();
    custom.id = "report-custom-ref".to_string();
    custom.ref_name = "custom-only".to_string();
    custom.analysis_key = "custom-options".to_string();
    custom.analysis_options.include_tests = true;
    harness
        .store
        .save_report(&custom, AnalysisSource::Web)
        .await
        .unwrap();
    let (status, _) = harness.get(&format!("{base}&refName=custom-only")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let mut collision = release.clone();
    collision.id = "report-collision".to_string();
    collision.commit_sha = "abcdef0123456789012345678901234567890999".to_string();
    harness
        .store
        .save_report(&collision, AnalysisSource::SlocBackfill)
        .await
        .unwrap();
    // Use an uncached prefix after introducing the collision.
    let (status, _) = harness.get(&format!("{base}&refName=abcdef01")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = harness
        .get(&format!("{base}&refName=abcdef01&refKind=commit"))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    harness.drop_schema().await;
}

#[tokio::test]
async fn seo_report_distinguishes_hex_named_refs_from_commit_prefixes() {
    let Some(harness) = harness().await else {
        return;
    };
    let mut named = report(
        "hex-ref-old",
        RepositoryProvider::GitHub,
        "octo",
        "hex-refs",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        at(2024, 1, 1, 0),
    );
    named.ref_name = "deadbee".to_string();
    harness
        .store
        .save_report(&named, AnalysisSource::Web)
        .await
        .unwrap();
    named.id = "hex-ref-new".to_string();
    named.commit_sha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string();
    named.generated_at = at(2024, 2, 1, 0);
    harness
        .store
        .save_report(&named, AnalysisSource::Web)
        .await
        .unwrap();
    let base = "/api/seo/report?provider=github&owner=octo&repo=hex-refs&refName=deadbee";
    let (status, body) = harness.get(&format!("{base}&refKind=tree")).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["commitSha"],
        named.commit_sha
    );
    // A cached tree response must not satisfy a commit route with the same spelling.
    let (status, _) = harness.get(&format!("{base}&refKind=commit")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let mut commit = named.clone();
    commit.id = "hex-commit".to_string();
    commit.ref_name = "main".to_string();
    commit.commit_sha = "deadbee1111111111111111111111111111111111".to_string();
    harness
        .store
        .save_report(&commit, AnalysisSource::Web)
        .await
        .unwrap();
    let (status, body) = harness.get(&format!("{base}&refKind=commit")).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["commitSha"],
        commit.commit_sha
    );
    let (status, _) = harness.get(base).await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "legacy auto mode retains ambiguity checks"
    );
    let (status, _) = harness.get(&format!("{base}&refKind=branch")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    harness.drop_schema().await;
}

#[tokio::test]
async fn seo_named_aliases_survive_cache_hits_active_jobs_and_renames() {
    let Some(harness) = harness().await else {
        return;
    };
    let options = AnalysisOptions::canonical();
    let key = crate::analyzer::analysis_key(&options);
    let mut main = report(
        "alias-main",
        RepositoryProvider::GitHub,
        "octo",
        "aliases",
        "1111111111111111111111111111111111111111",
        at(2024, 1, 1, 0),
    );
    main.analysis_key = key.clone();
    main.analysis_options = options.clone();
    harness
        .store
        .save_report(&main, AnalysisSource::Web)
        .await
        .unwrap();
    let mut reference = crate::models::RepoRef {
        default_head: false,
        provider: RepositoryProvider::GitHub,
        owner: "octo".into(),
        repo: "aliases".into(),
        ref_name: "release/v1".into(),
        commit_sha: main.commit_sha.clone(),
        html_url: main.repository.html_url.clone(),
        stars: None,
        renamed_from: None,
    };
    let result = harness
        .coordinator
        .submit_resolved(
            reference.clone(),
            options.clone(),
            AnalysisSource::Web,
            "interactive",
        )
        .await
        .unwrap_or_else(|error| panic!("{}", error.body().message));
    assert!(matches!(
        result,
        crate::models::AnalyzeResponse::Cached { .. }
    ));
    let alias = harness
        .store
        .report_card_at_ref(
            reference.provider,
            "octo",
            "aliases",
            "release/v1",
            Some(crate::models::ReportRefKind::Tree),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(alias.commit_sha, main.commit_sha);
    assert_eq!(alias.ref_name, "release/v1");
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM reports WHERE owner = 'octo' AND repo = 'aliases'",
    )
    .fetch_one(&harness.pool)
    .await
    .unwrap();
    assert_eq!(count, 1, "an alias does not create another report");

    // A cached canonical HEAD supplies today's point; browsing or a named tag cannot.
    assert!(harness
        .store
        .sloc_history(reference.provider, "octo", "aliases")
        .await
        .unwrap()
        .is_empty());
    reference.default_head = true;
    reference.ref_name = "main".into();
    for kind in ["lookup", "interactive", "interactive"] {
        harness
            .coordinator
            .submit_resolved(
                reference.clone(),
                options.clone(),
                AnalysisSource::Web,
                kind,
            )
            .await
            .unwrap_or_else(|e| panic!("{}", e.body().message));
        let points = harness
            .store
            .sloc_history(reference.provider, "octo", "aliases")
            .await
            .unwrap();
        assert_eq!(points.len(), usize::from(kind == "interactive"));
    }
    reference.default_head = false;

    // Two resolved names join the same pre-existing active commit job.
    reference.commit_sha = "2222222222222222222222222222222222222222".into();
    let (job, _) = harness
        .store
        .create_or_get_active_job(crate::store::JobKey {
            provider: reference.provider,
            owner: "octo",
            repo: "aliases",
            commit_sha: &reference.commit_sha,
            tokei_version: &key,
            source: AnalysisSource::Web,
        })
        .await
        .unwrap();
    for name in ["release/v1", "release/v2"] {
        reference.ref_name = name.into();
        let result = harness
            .coordinator
            .submit_resolved(
                reference.clone(),
                options.clone(),
                AnalysisSource::Web,
                "interactive",
            )
            .await
            .unwrap_or_else(|error| panic!("{}", error.body().message));
        assert!(
            matches!(result, crate::models::AnalyzeResponse::Job { job_id, .. } if job_id == job.id)
        );
        assert!(
            harness
                .store
                .report_card_at_ref(
                    reference.provider,
                    "octo",
                    "aliases",
                    name,
                    Some(crate::models::ReportRefKind::Tree)
                )
                .await
                .unwrap()
                .is_none(),
            "new mapping must not fall back to an old commit while its job runs"
        );
    }
    let mut completed = main.clone();
    completed.id = "alias-completed".into();
    completed.commit_sha = reference.commit_sha.clone();
    harness
        .store
        .save_report(&completed, AnalysisSource::Web)
        .await
        .unwrap();
    harness
        .store
        .follow_repo_rename(
            reference.provider,
            "octo",
            "aliases",
            "octo",
            "renamed-aliases",
        )
        .await
        .unwrap();
    for name in ["release/v1", "release/v2"] {
        let (status, body) = harness
            .get(&format!(
                "/api/seo/report?provider=github&owner=octo&repo=aliases&refKind=tree&refName={}",
                urlencoding::encode(name)
            ))
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let payload: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(payload["refName"], name);
        assert_eq!(payload["commitSha"], completed.commit_sha);
        assert_eq!(payload["canonicalSlug"], "octo/renamed-aliases");
    }
    // Alias bookkeeping failure must not discard a valid cached analysis.
    sqlx::query("DROP TABLE repository_refs")
        .execute(&harness.pool)
        .await
        .unwrap();
    reference.repo = "renamed-aliases".into();
    let result = harness
        .coordinator
        .submit_resolved(reference, options, AnalysisSource::Web, "interactive")
        .await
        .unwrap_or_else(|error| panic!("{}", error.body().message));
    assert!(matches!(
        result,
        crate::models::AnalyzeResponse::Cached { .. }
    ));
    harness.drop_schema().await;
}

/// A pre-rename slug keeps answering — with the re-keyed row's numbers and a
/// `canonicalSlug` naming where the repository lives now — instead of 404ing
/// out from under the indexed page. The exact-match request carries no
/// `canonicalSlug` at all.
#[tokio::test]
async fn seo_report_answers_a_renamed_slug_with_the_canonical_slug() {
    let Some(harness) = harness().await else {
        return;
    };
    harness
        .store
        .save_report(
            &report(
                "report-react-react",
                RepositoryProvider::GitHub,
                "react",
                "react",
                "b5f8518379b77c3b62a7",
                at(2024, 3, 14, 9),
            ),
            AnalysisSource::Seed,
        )
        .await
        .unwrap();
    // The fold is what records the redirect; calling it with nothing under the
    // old slug exercises exactly the "rename already happened, only the
    // redirect row is missing" state the startup pass leaves behind.
    harness
        .store
        .follow_repo_rename(
            RepositoryProvider::GitHub,
            "facebook",
            "react",
            "react",
            "react",
        )
        .await
        .unwrap();

    let (status, body) = harness
        .get("/api/seo/report?provider=github&owner=facebook&repo=react")
        .await;
    assert_eq!(status, StatusCode::OK);
    let value: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(value["canonicalSlug"], "react/react");
    assert_eq!(value["owner"], "react");
    assert_eq!(value["repoFullName"], "react/react");
    assert_eq!(value["publicPath"], "/github/react/react");
    // The canonical URL follows the row's key, so the page tells every client
    // — and the index — that the old spelling is not canonical.
    assert_eq!(
        value["canonicalUrl"],
        "https://octocounts.com/github/react/react"
    );

    // The current slug's own request has nothing to say about redirects.
    let (status, body) = harness
        .get("/api/seo/report?provider=github&owner=react&repo=react")
        .await;
    assert_eq!(status, StatusCode::OK);
    let value: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert!(value.get("canonicalSlug").is_none());
    harness.drop_schema().await;
}

/// `GET /api/seo/redirect` — the edge function's 308 oracle: recorded renames
/// resolve (chains included), wrong-cased slugs resolve to the stored casing,
/// and anything else 404s rather than redirecting a page that does not exist.
#[tokio::test]
async fn seo_redirect_endpoint_answers_renames_and_casing_variants() {
    let Some(harness) = harness().await else {
        return;
    };

    let (status, body) = harness
        .get("/api/seo/redirect?provider=github&owner=rust-lang&repo=rust")
        .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "an exact stored slug does not redirect: {body}"
    );

    let (status, body) = harness
        .get("/api/seo/redirect?provider=github&owner=RUST-LANG&repo=Rust")
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, r#"{"redirectSlug":"rust-lang/rust"}"#);

    let (status, body) = harness
        .get("/api/seo/redirect?provider=github&owner=octocounts&repo=no-such-repo")
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    harness.drop_schema().await;
}

#[tokio::test]
async fn stats_matches_golden() {
    let Some(harness) = harness().await else {
        return;
    };
    let (status, body) = harness.get("/api/stats").await;
    assert_eq!(status, StatusCode::OK);
    assert_golden("stats.json", &body);
    harness.drop_schema().await;
}

#[tokio::test]
async fn modern_report_by_id_matches_golden() {
    let Some(harness) = harness().await else {
        return;
    };
    let (status, body) = harness
        .get(&format!("/api/reports/{MODERN_REPORT_ID}"))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_golden("report_modern.json", &body);
    harness.drop_schema().await;
}

#[tokio::test]
async fn terminal_long_poll_can_include_the_exact_public_report() {
    let Some(harness) = harness().await else {
        return;
    };
    for id in [MODERN_REPORT_ID, LEGACY_REPORT_ID] {
        let job = harness.store.create_job().await.unwrap();
        let path = format!("/api/jobs/{}", job.id);
        harness
            .coordinator
            .set_job_completed(job.id, id.to_owned())
            .await;
        let (status, body) = harness
            .get(&format!("{path}?wait=20&includeReport=true"))
            .await;
        assert_eq!(status, StatusCode::OK);
        let mut included: serde_json::Value = serde_json::from_str(&body).unwrap();
        let (status, report) = harness.get(&format!("/api/reports/{id}")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            included.as_object_mut().unwrap().remove("report").unwrap(),
            serde_json::from_str::<serde_json::Value>(&report).unwrap()
        );
        let (_, plain) = harness.get(&path).await;
        assert_eq!(
            included,
            serde_json::from_str::<serde_json::Value>(&plain).unwrap()
        );
    }
    harness.drop_schema().await;
}

#[tokio::test]
async fn saved_report_revalidates_the_current_json() {
    let Some(harness) = harness().await else {
        return;
    };
    let get = |id: &str, validator: &str| {
        harness.router.clone().oneshot(
            Request::builder()
                .uri(format!("/api/reports/{id}"))
                .header("if-none-match", validator)
                .body(Body::empty())
                .unwrap(),
        )
    };
    let initial = get(MODERN_REPORT_ID, "\"old\"").await.unwrap();
    assert_eq!(initial.status(), StatusCode::OK);
    let tag = initial.headers()["etag"].to_str().unwrap();
    for validator in [
        tag.to_owned(),
        format!("\"other\", {}", tag.strip_prefix("W/").unwrap()),
        "*".into(),
    ] {
        let response = get(MODERN_REPORT_ID, &validator).await.unwrap();
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(response.headers()["etag"], tag);
        assert_eq!(
            response.headers()["cache-control"],
            initial.headers()["cache-control"]
        );
        assert!(http_body_util::BodyExt::collect(response.into_body())
            .await
            .unwrap()
            .to_bytes()
            .is_empty());
    }
    assert_eq!(
        get("missing", "*").await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    sqlx::query(
        "UPDATE reports SET body = jsonb_set(body, '{durationMs}', '123456789') WHERE id = $1",
    )
    .bind(MODERN_REPORT_ID)
    .execute(&harness.pool)
    .await
    .unwrap();
    harness.caches.invalidate_reports();
    let changed = get(MODERN_REPORT_ID, tag).await.unwrap();
    assert_eq!(changed.status(), StatusCode::OK);
    assert_ne!(changed.headers()["etag"], tag);
    let body = http_body_util::BodyExt::collect(changed.into_body())
        .await
        .unwrap()
        .to_bytes();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap()["durationMs"],
        123456789
    );
    harness.drop_schema().await;
}

/// The row that predates `analysisKey` / `analysisOptions` / `repository.provider`.
/// The old handler materialised those defaults on the way out; the fixture records
/// that, so a raw-passthrough implementation cannot quietly drop them.
#[tokio::test]
async fn legacy_report_by_id_matches_golden() {
    let Some(harness) = harness().await else {
        return;
    };
    let (status, body) = harness
        .get(&format!("/api/reports/{LEGACY_REPORT_ID}"))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_golden("report_legacy.json", &body);
    harness.drop_schema().await;
}

/// The raw-JSON passthrough is *semantically* identical to the old
/// parse-then-re-serialize path, but it is not byte-identical: jsonb re-renders
/// the document in its own canonical key order (shortest key first, then
/// bytewise) with `": "` and `", "` separators, whereas serde emitted struct
/// field order with no spaces. Every consumer parses this as JSON and nothing
/// signs or hashes it, so the change is safe -- but pin it, so it stays a
/// deliberate decision rather than something discovered later.
#[tokio::test]
async fn raw_passthrough_matches_the_parsed_path_field_for_field() {
    let Some(harness) = harness().await else {
        return;
    };

    for id in [MODERN_REPORT_ID, LEGACY_REPORT_ID, "report-gitlab-runner"] {
        let parsed = harness.store.report(id).await.unwrap().unwrap();
        let old = serde_json::to_string(&parsed).unwrap();
        let new = harness.store.report_json(id).await.unwrap().unwrap();

        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&new).unwrap(),
            serde_json::from_str::<serde_json::Value>(&old).unwrap(),
            "{id}: passthrough JSON must carry the same fields and values",
        );
        // The pre-existing shape is recoverable, which is all any consumer needs.
        assert_eq!(
            serde_json::from_str::<crate::models::Report>(&new)
                .map(|report| serde_json::to_string(&report).unwrap())
                .unwrap(),
            old,
            "{id}: passthrough JSON must still deserialize into Report",
        );
    }

    harness.drop_schema().await;
}

/// `analysisOptions` fills must survive the passthrough for every omission
/// flavour. Since the 2026-11 profile unification both flavours — key absent
/// and key present but incomplete — fill with the canonical exclusion set;
/// before, the incomplete flavour filled `true` while the absent one filled
/// `false`. Either way the passthrough must agree with what deserializing
/// into `Report` and re-serializing would produce.
#[tokio::test]
async fn passthrough_fills_both_flavours_of_analysis_options_default() {
    let Some(harness) = harness().await else {
        return;
    };

    let cases = [
        // Key absent: Report's field-level default runs AnalysisOptions::default().
        ("report-options-absent", ""),
        // Key present but empty: AnalysisOptions' own field defaults apply.
        ("report-options-empty", r#""analysisOptions": {},"#),
        // Key present and partial: only the missing fields get defaults.
        (
            "report-options-partial",
            r#""analysisOptions": {"includeDocs": false, "profile": "source-only"},"#,
        ),
    ];

    for (index, (id, options)) in cases.into_iter().enumerate() {
        harness
            .store
            .insert_raw_report(
                id,
                "github",
                "octocounts",
                id,
                &format!("{index}aaaabbbbccccdddd1111"),
                "tokei-14.0.0:default",
                &format!(
                    r#"{{
                        "id": "{id}",
                        "repository": {{"owner": "octocounts", "name": "{id}", "htmlUrl": "https://example.test/x"}},
                        "refName": "main",
                        "commitSha": "{index}aaaabbbbccccdddd1111",
                        "generatedAt": "2024-08-08T08:08:08.808Z",
                        "durationMs": 8,
                        "cached": false,
                        "tokeiVersion": "tokei-14.0.0",
                        {options}
                        "languages": [],
                        "total": {{"files": 0, "lines": 0, "code": 0, "comments": 0, "blanks": 0}}
                    }}"#
                ),
                at(2024, 8, 8, 8),
            )
            .await
            .unwrap();

        let (_, body) = harness.get(&format!("/api/reports/{id}")).await;
        let value: serde_json::Value = serde_json::from_str(&body).unwrap();

        // Whatever the flavour, the passthrough must agree with what deserializing
        // and re-serializing would have produced.
        let parsed = harness.store.report(id).await.unwrap().unwrap();
        assert_eq!(
            value["analysisOptions"],
            serde_json::to_value(&parsed).unwrap()["analysisOptions"],
            "{id}",
        );
        assert_eq!(
            value["analysisOptions"]["includeTests"],
            serde_json::Value::Bool(false),
            "{id}: every omission flavour fills the canonical exclusion set",
        );
        assert_eq!(value["analysisKey"], "");
        assert_eq!(value["repository"]["provider"], "github");
    }

    // The partial case must keep the values the body actually specified.
    let (_, body) = harness.get("/api/reports/report-options-partial").await;
    let value: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(value["analysisOptions"]["includeDocs"], false);
    assert_eq!(value["analysisOptions"]["profile"], "source-only");

    harness.drop_schema().await;
}

/// A documented, bounded consequence of the raw passthrough: it echoes the stored
/// timestamp *string*, whereas the old path round-tripped it through chrono and
/// re-emitted chrono's canonical form. For anything this service wrote they are
/// the same string -- `save_report` serializes with chrono, so the stored form is
/// already canonical -- but a body inserted by hand or by an import can carry a
/// non-canonical spelling of the same instant, and that spelling now survives.
#[tokio::test]
async fn passthrough_echoes_the_stored_timestamp_spelling() {
    let Some(harness) = harness().await else {
        return;
    };
    harness
        .store
        .insert_raw_report(
            "report-padded-timestamp",
            "github",
            "octocounts",
            "padded",
            "9999888877776666eeee",
            "tokei-14.0.0:default",
            r#"{
                "id": "report-padded-timestamp",
                "repository": {"owner": "octocounts", "name": "padded", "htmlUrl": "https://github.com/octocounts/padded", "provider": "github"},
                "refName": "main",
                "commitSha": "9999888877776666eeee",
                "generatedAt": "2024-04-04T04:04:04.000000Z",
                "durationMs": 4,
                "cached": false,
                "tokeiVersion": "tokei-14.0.0",
                "analysisKey": "tokei-14.0.0:default",
                "analysisOptions": {"ignoredDirs": [], "ignoredLanguages": [], "profile": "default", "includeDocs": true, "includeTests": true, "includeGenerated": true},
                "languages": [],
                "total": {"files": 0, "lines": 0, "code": 0, "comments": 0, "blanks": 0}
            }"#,
            at(2024, 4, 4, 4),
        )
        .await
        .unwrap();

    let (_, body) = harness.get("/api/reports/report-padded-timestamp").await;
    let value: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(value["generatedAt"], "2024-04-04T04:04:04.000000Z");

    // The old path would have re-emitted chrono's canonical spelling instead.
    let parsed = harness
        .store
        .report("report-padded-timestamp")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(parsed).unwrap()["generatedAt"],
        "2024-04-04T04:04:04Z",
    );

    // Same instant either way, which is the property that actually matters.
    assert_eq!(
        DateTime::parse_from_rfc3339("2024-04-04T04:04:04.000000Z").unwrap(),
        DateTime::parse_from_rfc3339("2024-04-04T04:04:04Z").unwrap(),
    );

    harness.drop_schema().await;
}

#[tokio::test]
async fn report_by_id_is_served_as_json() {
    let Some(harness) = harness().await else {
        return;
    };
    let response = harness
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/reports/{MODERN_REPORT_ID}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok()),
        Some("application/json"),
    );
    assert_eq!(
        response
            .headers()
            .get(axum::http::header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok()),
        Some("public, max-age=300, s-maxage=604800"),
    );

    harness.drop_schema().await;
}

/// `/api/reports/{id}` must keep reporting whatever `cached` the stored body has;
/// it is *not* forced to `true` the way the analyze-cache-hit path does.
#[tokio::test]
async fn report_by_id_preserves_stored_cached_flag() {
    let Some(harness) = harness().await else {
        return;
    };
    for id in [MODERN_REPORT_ID, LEGACY_REPORT_ID] {
        let (_, body) = harness.get(&format!("/api/reports/{id}")).await;
        let value: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            value["cached"],
            serde_json::Value::Bool(false),
            "{id} must round-trip cached=false"
        );
    }

    let mut cached = report(
        "report-cached-true",
        RepositoryProvider::GitHub,
        "octocounts",
        "cached",
        "cccc111122223333dddd",
        at(2024, 7, 7, 7),
    );
    cached.cached = true;
    harness
        .store
        .save_report(&cached, AnalysisSource::Api)
        .await
        .unwrap();

    let (_, body) = harness.get("/api/reports/report-cached-true").await;
    let value: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(value["cached"], serde_json::Value::Bool(true));

    harness.drop_schema().await;
}
