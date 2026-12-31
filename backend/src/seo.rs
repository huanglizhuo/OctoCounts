use std::{
    sync::{Arc, OnceLock},
    time::Duration,
};

use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use bytes::Bytes;
use chrono::DateTime;
use serde::{Deserialize, Serialize};

use crate::{
    api::AppState,
    cache::{CachedLanguageIndex, CachedRelated, CachedSeoReport},
    error::ApiError,
    models::{
        AnalysisOptions, AnalysisProfile, LanguageReport, LanguageStats, Report, ReportRefKind,
        RepositoryProvider,
    },
    store::{provider_from_str, provider_to_str, rank_related, RelatedReportRow, ReportCard},
};

enum SeoLookupError {
    NotFound,
    Internal(anyhow::Error),
}

fn json_bytes_response(mut headers: HeaderMap, body: Bytes) -> Response {
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    (headers, body).into_response()
}

pub(crate) const MIN_INDEXABLE_REPORT_FILES: usize = 5;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeoReportQuery {
    provider: String,
    owner: String,
    repo: String,
    ref_name: Option<String>,
    ref_kind: Option<ReportRefKind>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageQuery {
    page: Option<i64>,
    limit: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeoReport {
    #[serde(skip_serializing_if = "Option::is_none")]
    report_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    counting_policy: Option<crate::models::CountingPolicy>,
    provider: String,
    owner: String,
    repo: String,
    repo_full_name: String,
    html_url: String,
    public_path: String,
    canonical_url: String,
    title: String,
    description: String,
    citation: String,
    generated_at: String,
    ref_name: String,
    commit_sha: String,
    tokei_version: String,
    /// Stable digest of the normalized effective configuration (engine version
    /// plus SHA-256 of the canonical options JSON, see
    /// `analyzer::analysis_key`). Same repository + same digest reproduces the
    /// same counts. Absent on reports stored before the field existed — see
    /// `analysis_options` for the matching rule.
    #[serde(skip_serializing_if = "Option::is_none")]
    analysis_key: Option<String>,
    /// The analysis configuration snapshot that produced these numbers:
    /// user-supplied ignores plus the docs/tests/generated toggles. Absent on
    /// reports stored before options were persisted; consumers must render
    /// that as "unknown", never as "default configuration".
    #[serde(skip_serializing_if = "Option::is_none")]
    analysis_options: Option<AnalysisOptions>,
    /// URL that reproduces exactly this result: the repository pinned at the
    /// analyzed commit with the options JSON in `?analysis=`, the same scheme
    /// the site's snapshot links use. Only present when the configuration is
    /// known, since without it the URL would not reproduce these numbers.
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot_url: Option<String>,
    /// The slug (`"owner/repo"`) this repository's data is actually filed
    /// under, present only when it differs from the requested one — by casing
    /// (GitHub treats slug casing as the same repository, so a wrong-cased
    /// request still resolves) or by rename (the requested slug is a recorded
    /// predecessor of the current key, e.g. `facebook/react` for
    /// `react/react`). The page's canonical URL, JSON-LD and links must all
    /// follow this spelling; the edge function uses it to 308 the requested
    /// URL so link equity consolidates on one page per repository.
    #[serde(skip_serializing_if = "Option::is_none")]
    canonical_slug: Option<String>,
    duration_ms: u128,
    #[serde(skip_serializing_if = "Option::is_none")]
    stars: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    history_summary: Option<HistorySummary>,
    total: LanguageStats,
    top_language: Option<TopLanguage>,
    /// The report's full language count. `languages` carries only the first
    /// `SEO_CARD_LANGUAGES` entries, so its length undercounts large repos.
    language_count: usize,
    languages: Vec<LanguageReport>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySummary {
    // `first_lines` / `latest_lines` are CODE lines: `sloc_snapshots.total_lines`
    // stores `report.total.code`. The names stay because clients read them.
    first_date: String,
    first_lines: i64,
    latest_date: String,
    latest_lines: i64,
    sample_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopLanguage {
    name: String,
    code: usize,
    percent: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeoList {
    page: i64,
    limit: i64,
    has_next: bool,
    reports: Vec<SeoReport>,
}

impl SeoList {
    fn from_cards(page: i64, limit: i64, cards: Vec<ReportCard>) -> Self {
        Self {
            page,
            limit,
            has_next: cards.len() > limit as usize,
            reports: cards
                .iter()
                .take(limit as usize)
                .map(|card| seo_report(card, None))
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SitemapEntry {
    loc: String,
    lastmod: String,
    /// The report's measured totals, so the edge sitemap filter can drop
    /// zero-value entries (repositories whose analysis found nothing worth
    /// indexing) without another round trip per URL. The consumer reads either
    /// this nested `total` shape — the one the report payloads themselves use —
    /// or the flat `totalFiles`/`totalLines`/`totalCode` spelling.
    total: SitemapTotals,
    /// The repository's star count at analysis time, for the tier split. An
    /// older API node omits the field, which the edge reads as long tail.
    #[serde(skip_serializing_if = "Option::is_none")]
    stars: Option<i64>,
}

/// The subset of [`LanguageStats`] the sitemap consumer filters on.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SitemapTotals {
    pub files: i64,
    pub lines: i64,
    pub code: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedReport {
    provider: String,
    owner: String,
    repo: String,
    repo_full_name: String,
    public_path: String,
    top_language: Option<String>,
    total_code: i64,
    total_lines: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedList {
    reports: Vec<RelatedReport>,
}

/// The report-page interlinking module shows at most this many similar
/// repositories; the store clamps higher requests to this as well.
const RELATED_LIMIT: i64 = 6;

pub async fn related(
    State(state): State<AppState>,
    Query(query): Query<SeoReportQuery>,
) -> Result<Response, ApiError> {
    // `related:v2:` — the v2 ranking (case-insensitive self-exclusion, mirror
    // and size-signature dedupe, relative size distance) must not be served
    // from entries cached under the v1 ordering. `related` depends only on the
    // repository identity (case-insensitive) and ignores `ref_name`/`ref_kind`,
    // so normalize the key to avoid duplicate misses across casing/ref variants.
    let generation = state.caches.generation();
    let cache_key = format!(
        "related:v2:{generation}:{}:{}:{}",
        query.provider.to_ascii_lowercase(),
        query.owner.to_ascii_lowercase(),
        query.repo.to_ascii_lowercase(),
    );
    if let Some(cached) = state.caches.seo_related.get(&cache_key).await {
        return Ok(json_bytes_response(
            related_cache_headers(&cached.cache_tag),
            cached.body,
        ));
    }

    let provider = parse_provider(&query.provider)?;
    // The first miss of a generation builds the candidate pool, and the edge
    // stops waiting after a second (the links are optional). Run it detached
    // so a dropped request still fills the cache for the next render instead
    // of being cancelled with it.
    let (owner, repo) = (query.owner.clone(), query.repo.clone());
    let cached = tokio::spawn(async move {
        let cache = state.caches.seo_related.clone();
        cache
            .try_get_with(cache_key, async move {
                // Same resolver as `report`: a pre-rename slug still gets its
                // (re-keyed) repository's interlinks, filed under the current spelling.
                let Some((card, _canonical_slug)) =
                    resolve_report_card(&state, provider, &owner, &repo, None, None)
                        .await
                        .map_err(SeoLookupError::Internal)?
                else {
                    return Err(SeoLookupError::NotFound);
                };
                let candidates = state
                    .caches
                    .related_candidates
                    .try_get_with(
                        format!("{generation}:{}", provider_to_str(&provider)),
                        async {
                            state
                                .coordinator
                                .store()
                                .related_candidates(provider)
                                .await
                                .map(Arc::new)
                        },
                    )
                    .await
                    .map_err(|error| SeoLookupError::Internal(anyhow::anyhow!("{error:#}")))?;
                let reports: Vec<RelatedReport> = rank_related(
                    &candidates,
                    provider,
                    &card.owner,
                    &card.repo,
                    card.languages
                        .first()
                        .map(|language| language.name.as_str()),
                    card.total.code as i64,
                    // The source's own line total feeds the mirror exclusion: a
                    // copy of this repo matches BOTH its code and line counts exactly.
                    card.total.lines as i64,
                    RELATED_LIMIT,
                )
                .into_iter()
                .map(related_report)
                .collect();
                let list = RelatedList { reports };
                let cache_tag = related_cache_tag(&list);
                let body = Bytes::from(
                    serde_json::to_vec(&list)
                        .map_err(|error| SeoLookupError::Internal(error.into()))?,
                );
                Ok(CachedRelated { body, cache_tag })
            })
            .await
    })
    .await
    .map_err(|error| ApiError::internal(error.into()))?
    .map_err(|error| match error.as_ref() {
        SeoLookupError::NotFound => ApiError::not_found("report_not_found", "report was not found"),
        SeoLookupError::Internal(err) => ApiError::internal(anyhow::anyhow!("{err:#}")),
    })?;

    Ok(json_bytes_response(
        related_cache_headers(&cached.cache_tag),
        cached.body,
    ))
}

fn related_report(row: RelatedReportRow) -> RelatedReport {
    RelatedReport {
        provider: provider_to_str(&row.provider).to_string(),
        repo_full_name: format!("{}/{}", row.owner, row.repo),
        public_path: repository_public_path(row.provider, &row.owner, &row.repo),
        owner: row.owner,
        repo: row.repo,
        top_language: row.top_language,
        total_code: row.total_code.unwrap_or(0),
        total_lines: row.total_lines.unwrap_or(0),
    }
}

pub async fn report(
    State(state): State<AppState>,
    Query(query): Query<SeoReportQuery>,
) -> Result<Response, ApiError> {
    let reference = query.ref_name.as_deref().filter(|value| !value.is_empty());
    let generation = state.caches.generation();
    let cache_key = format!("{generation}:{}", seo_report_cache_key(&query));
    if let Some(cached) = state.caches.seo_report.get(&cache_key).await {
        return Ok(json_bytes_response(
            seo_report_response_headers(
                &cached.public_path,
                cached.total_files,
                cached.stars,
                cached.total_code,
                reference.is_some(),
            ),
            cached.body,
        ));
    }

    let provider = parse_provider(&query.provider)?;
    let cached = state
        .caches
        .seo_report
        .try_get_with(cache_key, async {
            let (resolved, mut history_summary) = tokio::join!(
                resolve_report_card(
                    &state,
                    provider,
                    &query.owner,
                    &query.repo,
                    reference,
                    query.ref_kind,
                ),
                load_history_summary(
                    &state,
                    provider,
                    &query.owner,
                    &query.repo,
                    reference.is_none()
                )
            );
            let Some((card, canonical_slug)) = resolved.map_err(SeoLookupError::Internal)? else {
                return Err(SeoLookupError::NotFound);
            };
            if canonical_slug.is_some() && history_summary.is_none() && reference.is_none() {
                history_summary =
                    load_history_summary(&state, provider, &card.owner, &card.repo, true).await;
            }
            let report = seo_report_with_history(&card, canonical_slug, history_summary);
            let public_path: Arc<str> = Arc::from(report.public_path.as_str());
            let total_files = report.total.files;
            let stars = report.stars;
            let total_code = report.total.code;
            let body = Bytes::from(
                serde_json::to_vec(&report)
                    .map_err(|error| SeoLookupError::Internal(error.into()))?,
            );
            Ok(CachedSeoReport {
                body,
                public_path,
                total_files,
                stars,
                total_code,
            })
        })
        .await
        .map_err(|error| match error.as_ref() {
            SeoLookupError::NotFound => {
                ApiError::not_found("report_not_found", "report was not found")
            }
            SeoLookupError::Internal(err) => ApiError::internal(anyhow::anyhow!("{err:#}")),
        })?;

    Ok(json_bytes_response(
        seo_report_response_headers(
            &cached.public_path,
            cached.total_files,
            cached.stars,
            cached.total_code,
            reference.is_some(),
        ),
        cached.body,
    ))
}

async fn load_history_summary(
    state: &AppState,
    provider: RepositoryProvider,
    owner: &str,
    repo: &str,
    enabled: bool,
) -> Option<HistorySummary> {
    if !enabled {
        return None;
    }
    let query = state
        .coordinator
        .store()
        .sloc_history_summary(provider, owner, repo);
    match tokio::time::timeout(Duration::from_millis(50), query).await {
        Ok(Ok(Some((first_date, first_lines, latest_date, latest_lines, sample_count)))) => {
            Some(HistorySummary {
                first_date: first_date.to_string(),
                first_lines,
                latest_date: latest_date.to_string(),
                latest_lines,
                sample_count,
            })
        }
        Ok(Ok(None)) => None,
        Ok(Err(error)) => {
            tracing::warn!(%error, %owner, %repo, "optional SLOC history summary failed");
            None
        }
        Err(_) => {
            tracing::warn!(%owner, %repo, "optional SLOC history summary exceeded 50ms");
            None
        }
    }
}

/// The report card a request for `owner/repo` should be answered from, and the
/// canonical slug to advertise when it is not the one literally requested.
///
/// The lookup is already case-insensitive at the store level, so the first
/// attempt answers casing variants. When nothing is filed under the requested
/// spelling at all, the recorded redirect chain gets one chance to name the
/// predecessor slug's current key — the pre-rename page must keep answering
/// (with `canonicalSlug` on the payload) rather than 404, because that page is
/// what the index and the audience's links still hold.
async fn resolve_report_card(
    state: &AppState,
    provider: RepositoryProvider,
    owner: &str,
    repo: &str,
    reference: Option<&str>,
    ref_kind: Option<ReportRefKind>,
) -> anyhow::Result<Option<(ReportCard, Option<String>)>> {
    let store = state.coordinator.store();
    let card = match reference {
        Some(reference) => {
            store
                .report_card_at_ref(provider, owner, repo, reference, ref_kind)
                .await?
        }
        None => store.latest_report_card(provider, owner, repo).await?,
    };
    if let Some(card) = card {
        let slug = canonical_slug_if_differs(owner, repo, &card);
        return Ok(Some((card, slug)));
    }

    let Some((new_owner, new_repo)) = store.redirect_target(provider, owner, repo).await? else {
        return Ok(None);
    };
    let card = match reference {
        Some(reference) => {
            store
                .report_card_at_ref(provider, &new_owner, &new_repo, reference, ref_kind)
                .await?
        }
        None => {
            store
                .latest_report_card(provider, &new_owner, &new_repo)
                .await?
        }
    };
    let Some(card) = card else {
        return Ok(None);
    };
    let slug = canonical_slug_if_differs(owner, repo, &card);
    Ok(Some((card, slug)))
}

/// `"owner/repo"` of the row's own key, when it is not byte-for-byte the
/// requested spelling. Exact comparison, not case-insensitive: the whole point
/// is to tell the caller a different spelling is canonical.
fn canonical_slug_if_differs(owner: &str, repo: &str, card: &ReportCard) -> Option<String> {
    (card.owner != owner || card.repo != repo).then(|| format!("{}/{}", card.owner, card.repo))
}

/// `GET /api/seo/redirect` — where a repository's page lives now.
///
/// Answers from the recorded redirect chain first (renames: `facebook/react`
/// → `react/react`), then from the case-insensitive report lookup (casing
/// variants: `huanglizhuo/octocounts` → `huanglizhuo/OctoCounts`), so the
/// edge function can issue one 308 per unknown slug without shipping a
/// hardcoded map. `404` when the slug is neither redirected nor stored — no
/// report exists to redirect *to*.
pub async fn redirect(
    State(state): State<AppState>,
    Query(query): Query<SeoReportQuery>,
) -> Result<(HeaderMap, Json<SeoRedirect>), ApiError> {
    // `ref_name` is accepted (shared query shape) and ignored: a redirect is a
    // property of the repository, not of a ref.
    let provider = parse_provider(&query.provider)?;
    let store = state.coordinator.store();

    let slug = if let Some((owner, repo)) = store
        .redirect_target(provider, &query.owner, &query.repo)
        .await
        .map_err(ApiError::internal)?
    {
        Some(format!("{owner}/{repo}"))
    } else {
        store
            .latest_report_card(provider, &query.owner, &query.repo)
            .await
            .map_err(ApiError::internal)?
            .and_then(|card| canonical_slug_if_differs(&query.owner, &query.repo, &card))
    };

    let Some(redirect_slug) = slug else {
        return Err(ApiError::not_found(
            "redirect_not_found",
            "no redirect is recorded for this repository",
        ));
    };

    Ok((
        redirect_cache_headers(),
        Json(SeoRedirect { redirect_slug }),
    ))
}

/// The `GET /api/seo/redirect` payload: exactly one field, kept tiny because
/// the edge function calls it per unknown slug.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeoRedirect {
    redirect_slug: String,
}

fn redirect_cache_headers() -> HeaderMap {
    // Redirects only ever grow (a fold never un-records), so a long shared
    // cache lifetime is safe and keeps the edge's per-slug checks cheap.
    cache_headers("public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400")
}

pub async fn recent(
    State(state): State<AppState>,
    Query(query): Query<PageQuery>,
) -> Result<Response, ApiError> {
    let (page, limit, offset) = pagination(query);
    let generation = state.caches.generation();
    let cache_key = format!("{generation}:{}", list_cache_key(page, limit));
    let body = state
        .caches
        .seo_recent
        .try_get_with(cache_key, async {
            let reports = state
                .coordinator
                .store()
                .recent_reports(limit + 1, offset)
                .await?;
            let list = SeoList::from_cards(page, limit, reports);
            anyhow::Ok(Bytes::from(serde_json::to_vec(&list)?))
        })
        .await
        .map_err(|error| ApiError::internal(anyhow::anyhow!("{error:#}")))?;

    Ok(json_bytes_response(recent_cache_headers(), body))
}

pub async fn popular(
    State(state): State<AppState>,
    Query(query): Query<PageQuery>,
) -> Result<Response, ApiError> {
    let (page, limit, offset) = pagination(query);
    let generation = state.caches.generation();
    let cache_key = format!("{generation}:{}", list_cache_key(page, limit));
    let body = state
        .caches
        .seo_popular
        .try_get_with(cache_key, async {
            let reports = state
                .coordinator
                .store()
                .popular_reports(limit + 1, offset)
                .await?;
            let list = SeoList::from_cards(page, limit, reports);
            anyhow::Ok(Bytes::from(serde_json::to_vec(&list)?))
        })
        .await
        .map_err(|error| ApiError::internal(anyhow::anyhow!("{error:#}")))?;

    Ok(json_bytes_response(popular_cache_headers(), body))
}

pub async fn monoliths(
    State(state): State<AppState>,
    Query(query): Query<PageQuery>,
) -> Result<Response, ApiError> {
    let (page, limit, offset) = pagination(query);
    let generation = state.caches.generation();
    let cache_key = format!("{generation}:{}", list_cache_key(page, limit));
    let body = state
        .caches
        .seo_monoliths
        .try_get_with(cache_key, async {
            let reports = state
                .coordinator
                .store()
                .monolith_reports(limit + 1, offset)
                .await?;
            let list = SeoList::from_cards(page, limit, reports);
            anyhow::Ok(Bytes::from(serde_json::to_vec(&list)?))
        })
        .await
        .map_err(|error| ApiError::internal(anyhow::anyhow!("{error:#}")))?;

    Ok(json_bytes_response(monoliths_cache_headers(), body))
}

const SITEMAP_PAGE_SIZE: usize = 10_000;
const ROTATING_LINKS: usize = 64;

/// A repository's report joins the core sitemap shard when the repository had
/// at least this many GitHub stars when it was last analyzed; every other
/// report goes to the long-tail shard. The split gives search engines, and
/// Search Console's per-sitemap reports, a set of repositories with plausible
/// search demand instead of one undifferentiated list of ten thousand URLs.
/// Stars are a snapshot, not a live count.
pub const CORE_SITEMAP_MIN_STARS: i64 = 1_000;
/// Minimum counted code lines for a repository to join the core sitemap shard,
/// filtering out near-empty shells and doc-only placeholder repos even when starred.
pub const CORE_SITEMAP_MIN_CODE_LINES: i64 = 500;

/// Repositories in the curated `/compare/*` registry, mirrored from
/// `frontend/functions/compare-registry.js` (kept inside `backend/src/` so the
/// Docker build context stays scoped to `backend/`). Can be extended at runtime
/// via the comma-separated `CURATED_COMPARE_REPOS` environment variable.
fn curated_compare_repos() -> &'static std::collections::HashSet<String> {
    static SET: OnceLock<std::collections::HashSet<String>> = OnceLock::new();
    SET.get_or_init(|| {
        let mut set: std::collections::HashSet<String> = include_str!("curated_compare_repos.txt")
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with('#'))
            .map(str::to_ascii_lowercase)
            .collect();
        if let Ok(extra) = std::env::var("CURATED_COMPARE_REPOS") {
            for item in extra.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                set.insert(item.to_ascii_lowercase());
            }
        }
        set
    })
}

pub(crate) fn is_curated_compare_repo(owner: &str, repo: &str) -> bool {
    curated_compare_repos().contains(&format!("{owner}/{repo}").to_ascii_lowercase())
}

fn github_slug_from_public_path(public_path: &str) -> Option<(&str, &str)> {
    let rest = public_path.strip_prefix("/github/")?;
    let (owner, repo) = rest.split_once('/')?;
    (!owner.is_empty() && !repo.is_empty() && !repo.contains('/')).then_some((owner, repo))
}

/// Aligned with the edge's `isLowStarTail` rule (`frontend/functions/[[path]].js`):
/// a GitHub report joins the core tier when it meets both the star and code-line
/// floors, OR when it anchors the curated `/compare/*` registry.
pub(crate) fn is_core_report(owner: &str, repo: &str, stars: Option<i64>, total_code: i64) -> bool {
    (stars.is_some_and(|stars| stars >= CORE_SITEMAP_MIN_STARS)
        && total_code >= CORE_SITEMAP_MIN_CODE_LINES)
        || is_curated_compare_repo(owner, repo)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SitemapTier {
    Core,
    Tail,
}

/// One report sitemap file the edge serves.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SitemapShard {
    pub tier: SitemapTier,
    /// 1-based, within the tier.
    pub page: usize,
    /// The newest report date in the shard; the edge raises it to its own
    /// template date.
    pub lastmod: String,
    pub urls: usize,
}

pub struct SitemapInventory {
    // Keep the original API response, including its recency ordering.
    raw: Vec<SitemapEntry>,
    raw_json: OnceLock<Bytes>,
    eligible: std::collections::BTreeMap<String, usize>,
    core: Vec<usize>,
    tail: Vec<usize>,
    shards: Vec<SitemapShard>,
}

impl SitemapInventory {
    fn new(raw: Vec<SitemapEntry>) -> Self {
        let mut eligible = std::collections::BTreeMap::new();
        let mut seen = std::collections::HashSet::new();
        for (index, row) in raw.iter().enumerate() {
            let key = row.loc.to_ascii_lowercase();
            if seen.insert(key.clone()) && row.total.files >= MIN_INDEXABLE_REPORT_FILES as i64 {
                eligible.insert(key, index);
            }
        }
        let ordered: Vec<usize> = eligible.values().copied().collect();
        let (core, tail): (Vec<usize>, Vec<usize>) = ordered.iter().copied().partition(|&i| {
            let entry = &raw[i];
            match entry
                .loc
                .strip_prefix("https://octocounts.com")
                .and_then(github_slug_from_public_path)
            {
                Some((owner, repo)) => is_core_report(owner, repo, entry.stars, entry.total.code),
                None => {
                    entry
                        .stars
                        .is_some_and(|stars| stars >= CORE_SITEMAP_MIN_STARS)
                        && entry.total.code >= CORE_SITEMAP_MIN_CODE_LINES
                }
            }
        });
        let mut shards = Vec::new();
        for (tier, members) in [(SitemapTier::Core, &core), (SitemapTier::Tail, &tail)] {
            for (page, chunk) in members.chunks(SITEMAP_PAGE_SIZE).enumerate() {
                let lastmod = chunk
                    .iter()
                    .filter_map(|&i| raw[i].lastmod.parse::<chrono::NaiveDate>().ok())
                    .max()
                    .map(|date| date.to_string())
                    .unwrap_or_default();
                shards.push(SitemapShard {
                    tier,
                    page: page + 1,
                    lastmod,
                    urls: chunk.len(),
                });
            }
        }
        Self {
            raw,
            raw_json: OnceLock::new(),
            eligible,
            core,
            tail,
            shards,
        }
    }

    fn raw_json_bytes(&self) -> Bytes {
        self.raw_json
            .get_or_init(|| Bytes::from(serde_json::to_vec(&self.raw).unwrap_or_default()))
            .clone()
    }

    /// One sitemap file. `None` selects the legacy single list, which
    /// predates the tiers; a tier selects that tier's list. The legacy list
    /// serves the core tier: a sitemap index some engine still holds from
    /// before the split keeps resolving `/sitemap-reports-N.xml` against it,
    /// and those flat files must never answer with the tail's noindex URLs.
    fn page(&self, tier: Option<SitemapTier>, page: usize) -> &[usize] {
        let members = match tier {
            Some(SitemapTier::Tail) => &self.tail,
            None | Some(SitemapTier::Core) => &self.core,
        };
        page.checked_sub(1)
            .and_then(|p| p.checked_mul(SITEMAP_PAGE_SIZE))
            .and_then(|start| members.get(start..))
            .map(|tail| &tail[..tail.len().min(SITEMAP_PAGE_SIZE)])
            .unwrap_or_default()
    }

    fn rotating(&self, day: u64) -> Vec<&SitemapEntry> {
        let count = self.core.len();
        if count == 0 {
            return Vec::new();
        }
        let start = (day % count as u64) as usize * ROTATING_LINKS % count;
        (0..count.min(ROTATING_LINKS))
            .map(|i| &self.raw[self.core[(start + i) % count]])
            .collect()
    }
}

#[derive(Deserialize, Default)]
pub struct SitemapQuery {
    view: Option<String>,
    page: Option<usize>,
    day: Option<u64>,
    repos: Option<String>,
    tier: Option<SitemapTier>,
}

pub async fn sitemap(
    State(state): State<AppState>,
    Query(query): Query<SitemapQuery>,
) -> Result<axum::response::Response, ApiError> {
    let generation = state.caches.generation();
    let cache_key = format!("{generation}:sitemap");
    let inventory = state
        .caches
        .seo_sitemap
        .try_get_with(cache_key, async {
            let entries: Vec<SitemapEntry> = state
                .coordinator
                .store()
                .sitemap_entries()
                .await?
                .into_iter()
                // The site only serves /github/* report pages: the edge function and
                // the SPA have no /gitlab route, so publishing a GitLab URL here would
                // put a 404 in the sitemap. Filter until a GitLab route exists.
                .filter(|row| row.provider == RepositoryProvider::GitHub)
                .map(|row| SitemapEntry {
                    loc: format!(
                        "https://octocounts.com{}",
                        repository_public_path(row.provider, &row.owner, &row.repo)
                    ),
                    lastmod: row.lastmod.to_string(),
                    total: SitemapTotals {
                        files: row.total_files,
                        lines: row.total_lines,
                        code: row.total_code,
                    },
                    stars: row.stars,
                })
                .collect();
            anyhow::Ok(Arc::new(SitemapInventory::new(entries)))
        })
        .await
        .map_err(|error| ApiError::internal(anyhow::anyhow!("{error:#}")))?;
    let headers = sitemap_cache_headers();
    #[derive(Serialize)]
    struct View<'a> {
        entries: Vec<&'a SitemapEntry>,
        #[serde(skip_serializing_if = "Option::is_none")]
        shards: Option<&'a [SitemapShard]>,
    }
    let payload = match query.view.as_deref() {
        None => return Ok(json_bytes_response(headers, inventory.raw_json_bytes())),
        Some("page") if query.page.is_some_and(|page| page > 0) => {
            let entries: Vec<_> = inventory
                .page(query.tier, query.page.unwrap())
                .iter()
                .map(|&i| &inventory.raw[i])
                .collect();
            View {
                entries,
                shards: None,
            }
        }
        Some("rotating") if query.day.is_some() => View {
            entries: inventory.rotating(query.day.unwrap()),
            shards: None,
        },
        Some("index") => {
            let entries: Vec<_> = query
                .repos
                .as_deref()
                .unwrap_or_default()
                .split(',')
                .take(512)
                .filter_map(|slug| {
                    inventory.eligible.get(&format!(
                        "https://octocounts.com/github/{}",
                        slug.to_ascii_lowercase()
                    ))
                })
                .map(|&i| &inventory.raw[i])
                .collect();
            View {
                entries,
                shards: Some(&inventory.shards),
            }
        }
        _ => {
            return Err(ApiError::new(
                axum::http::StatusCode::BAD_REQUEST,
                "invalid_sitemap_view",
                "Invalid sitemap view or parameters",
            ))
        }
    };
    Ok((headers, Json(payload)).into_response())
}

#[cfg(test)]
#[test]
fn sitemap_shards_cover_eligible_urls_once() {
    let mut entries: Vec<_> = (0..=SITEMAP_PAGE_SIZE)
        .rev()
        .map(|i| SitemapEntry {
            loc: format!("https://octocounts.com/github/owner/repo-{i:05}"),
            lastmod: if i == SITEMAP_PAGE_SIZE {
                "2026-11-19"
            } else {
                "2026-10-01"
            }
            .into(),
            total: SitemapTotals {
                files: 5,
                lines: 1_200,
                code: 1_000,
            },
            // Every second report comes from a well-starred repository, so the
            // core and tail shards interleave in the raw ordering.
            stars: (i % 2 == 0).then_some(CORE_SITEMAP_MIN_STARS),
        })
        .collect();
    let mut duplicate = entries[0].clone();
    duplicate.loc.make_ascii_uppercase();
    entries.push(duplicate);
    let mut thin = entries[0].clone();
    thin.loc.push_str("-thin");
    thin.total.files = 1;
    entries.push(thin);
    let inventory = SitemapInventory::new(entries);
    let eligible = SITEMAP_PAGE_SIZE + 1;
    // The legacy single list serves the core tier only: the flat
    // /sitemap-reports-N.xml files an older sitemap index still names must
    // never answer with a tail noindex URL.
    assert_eq!(
        inventory.page(None, 1),
        inventory.page(Some(SitemapTier::Core), 1)
    );
    assert_eq!(inventory.page(None, 1).len(), eligible.div_ceil(2));
    assert!(inventory.page(None, 2).is_empty());
    assert!(inventory.page(None, usize::MAX).is_empty());
    let ordered: Vec<usize> = inventory.eligible.values().copied().collect();
    assert_eq!(ordered.len(), eligible);
    assert!(ordered
        .windows(2)
        .all(|pair| inventory.raw[pair[0]].loc < inventory.raw[pair[1]].loc));
    assert_eq!(
        inventory.rotating(1)[0].loc,
        inventory.raw[inventory.core[64]].loc
    );
    let rotating = inventory.rotating(1);
    assert_eq!(rotating.len(), ROTATING_LINKS);
    assert!(
        rotating
            .iter()
            .all(|entry| entry.stars.is_some_and(|s| s >= CORE_SITEMAP_MIN_STARS)),
        "rotating hub links must only point to core reports"
    );

    // Tiers: every eligible report lands in exactly one tier, core first.
    let core = inventory.page(Some(SitemapTier::Core), 1);
    let tail = inventory.page(Some(SitemapTier::Tail), 1);
    assert_eq!(core.len() + tail.len(), eligible);
    assert!(core.iter().all(|&i| inventory.raw[i]
        .stars
        .is_some_and(|s| s >= CORE_SITEMAP_MIN_STARS)));
    assert!(tail.iter().all(|&i| inventory.raw[i].stars.is_none()));
    let mut covered: Vec<usize> = core.iter().chain(tail).copied().collect();
    covered.sort_unstable();
    let mut every = ordered;
    every.sort_unstable();
    assert_eq!(covered, every);
    assert_eq!(
        inventory.shards,
        [
            SitemapShard {
                tier: SitemapTier::Core,
                page: 1,
                lastmod: "2026-11-19".into(),
                urls: eligible.div_ceil(2)
            },
            SitemapShard {
                tier: SitemapTier::Tail,
                page: 1,
                lastmod: "2026-10-01".into(),
                urls: eligible / 2
            },
        ]
    );
    assert!(
        inventory
            .shards
            .iter()
            .map(|shard| shard.urls)
            .sum::<usize>()
            == eligible
    );
}

/// Below the star floor, below the code-line floor, or with no star count, a report is long tail
/// unless it belongs to the curated `/compare/*` registry.
#[test]
fn sitemap_tier_follows_the_star_floor() {
    let entry = |owner: &str, name: &str, stars: Option<i64>, code: i64| SitemapEntry {
        loc: format!("https://octocounts.com/github/{owner}/{name}"),
        lastmod: "2026-11-01".into(),
        total: SitemapTotals {
            files: 9,
            lines: code + 100,
            code,
        },
        stars,
    };
    let inventory = SitemapInventory::new(vec![
        entry(
            "o",
            "at-floor",
            Some(CORE_SITEMAP_MIN_STARS),
            CORE_SITEMAP_MIN_CODE_LINES,
        ),
        entry(
            "o",
            "below-floor",
            Some(CORE_SITEMAP_MIN_STARS - 1),
            CORE_SITEMAP_MIN_CODE_LINES,
        ),
        entry("o", "no-count", None, CORE_SITEMAP_MIN_CODE_LINES),
        entry(
            "o",
            "low-code",
            Some(50_000),
            CORE_SITEMAP_MIN_CODE_LINES - 1,
        ),
        entry(
            "o",
            "huge",
            Some(i64::MAX),
            CORE_SITEMAP_MIN_CODE_LINES * 10,
        ),
        // Curated compare repo below code/star floor still joins core.
        entry("Laravel", "Laravel", None, 100),
    ]);
    assert_eq!(inventory.core.len(), 3);
    assert_eq!(inventory.tail.len(), 3);
    assert_eq!(
        inventory
            .shards
            .iter()
            .map(|shard| (shard.tier, shard.urls))
            .collect::<Vec<_>>(),
        [(SitemapTier::Core, 3), (SitemapTier::Tail, 3)]
    );
    // Rotating links only include core reports.
    let rotating: Vec<&str> = inventory
        .rotating(0)
        .iter()
        .map(|e| e.loc.as_str())
        .collect();
    assert_eq!(rotating.len(), 3);
    assert!(rotating.contains(&"https://octocounts.com/github/Laravel/Laravel"));
    assert!(rotating.contains(&"https://octocounts.com/github/o/at-floor"));
    assert!(rotating.contains(&"https://octocounts.com/github/o/huge"));

    // Tail-only inventory produces no rotating hub links.
    let tail_only = SitemapInventory::new(vec![entry("o", "no-count", None, 1_000)]);
    assert!(tail_only.rotating(0).is_empty());
}

#[test]
fn language_slugs_are_url_safe_and_stable() {
    assert_eq!(language_slug("Rust"), "rust");
    assert_eq!(language_slug("TypeScript"), "typescript");
    assert_eq!(language_slug("C++"), "cpp");
    assert_eq!(language_slug("C#"), "c-sharp");
    assert_eq!(language_slug("F#"), "f-sharp");
    assert_eq!(language_slug("Objective-C"), "objective-c");
    assert_eq!(language_slug("Objective-C++"), "objective-cpp");
    assert_eq!(language_slug("Visual Basic .NET"), "visual-basic-net");
    assert_eq!(language_slug("PO File"), "po-file");
    assert_eq!(language_slug(".NET Resource"), "net-resource");
    assert_eq!(language_slug("C"), "c");
    assert!(language_slug(&"x".repeat(80)).len() <= 48);
    assert!(language_slug("日本語").is_empty());
}

pub(crate) fn parse_provider(value: &str) -> Result<RepositoryProvider, ApiError> {
    provider_from_str(value).ok_or_else(|| {
        ApiError::new(
            axum::http::StatusCode::BAD_REQUEST,
            "invalid_provider",
            "provider must be github or gitlab",
        )
    })
}

/// A language gets a leaderboard only when at least this many repositories
/// have it as their primary programming language.
pub const LANGUAGE_MIN_REPOSITORIES: i64 = 10;
/// The index stops here so the hub page stays a page.
const LANGUAGE_INDEX_LIMIT: usize = 120;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageSummary {
    pub language: String,
    pub slug: String,
    pub repositories: i64,
    pub code: i64,
    pub lines: i64,
    /// Newest report generation time on this language's board (ISO 8601).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_report_at: Option<String>,
}

/// `GET /api/seo/languages`: the languages that have a leaderboard.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageIndex {
    pub languages: Vec<LanguageSummary>,
    pub min_repositories: i64,
    pub leaderboard_size: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageLeaderboardEntry {
    pub repo_full_name: String,
    pub public_path: String,
    pub canonical_url: String,
    pub total: SitemapTotals,
    /// Code lines in this page's language alone.
    pub language_code: i64,
    /// `language_code` as a share of the repository's code lines, 0–100.
    pub language_share: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stars: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_language: Option<String>,
    pub generated_at: String,
}

/// `GET /api/seo/language/:slug`: one language's leaderboard.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguagePage {
    pub language: String,
    pub slug: String,
    pub repositories: i64,
    pub code: i64,
    pub reports: Vec<LanguageLeaderboardEntry>,
}

/// URL path segment for a line-counter language name. Lowercase, digits and hyphens;
/// the `#`/`++` families get the spelling people search for.
pub fn language_slug(name: &str) -> String {
    let lower = name.trim().to_lowercase();
    let spelled = match lower.as_str() {
        "c++" => Some("cpp"),
        "c#" => Some("c-sharp"),
        "f#" => Some("f-sharp"),
        "objective-c++" => Some("objective-cpp"),
        _ => None,
    };
    if let Some(slug) = spelled {
        return slug.to_string();
    }
    if lower.is_empty() {
        return String::new();
    }
    let mut slug: String = lower
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
        .collect();
    let significant = slug.trim_end_matches('-').len();
    slug.truncate(significant);
    let mut compact = String::with_capacity(slug.len());
    for ch in slug.trim_start_matches('-').chars() {
        if ch != '-' || !compact.ends_with('-') {
            compact.push(ch);
        }
    }
    let shortened: String = compact.chars().take(48).collect();
    shortened.trim_end_matches('-').to_string()
}

/// `true` for a slug this module can have produced; anything else never
/// matches a language and is not worth a database lookup.
pub(crate) fn is_language_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 48
        && slug
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
        && !slug.starts_with('-')
        && !slug.ends_with('-')
}

async fn load_language_index(state: &AppState) -> anyhow::Result<LanguageIndex> {
    let stats = state
        .coordinator
        .store()
        .language_index(MIN_INDEXABLE_REPORT_FILES as i64, LANGUAGE_MIN_REPOSITORIES)
        .await?;
    // Two names can collapse to one slug ("C Sharp" and "C#"); the language
    // with more code keeps it and the other has no page rather than a shared one.
    let mut languages = Vec::new();
    let mut taken = std::collections::HashSet::new();
    for stat in stats {
        if languages.len() == LANGUAGE_INDEX_LIMIT {
            break;
        }
        let slug = language_slug(&stat.language);
        if slug.is_empty() || !taken.insert(slug.clone()) {
            continue;
        }
        languages.push(LanguageSummary {
            language: stat.language,
            slug,
            repositories: stat.repositories,
            code: stat.code,
            lines: stat.lines,
            last_report_at: stat.last_report_at.map(|at| at.to_rfc3339()),
        });
    }
    Ok(LanguageIndex {
        min_repositories: LANGUAGE_MIN_REPOSITORIES,
        leaderboard_size: crate::store::LANGUAGE_LEADERBOARD_LIMIT,
        languages,
    })
}

pub(crate) async fn cached_language_index(
    state: &AppState,
) -> Result<Arc<CachedLanguageIndex>, ApiError> {
    let generation = state.caches.generation();
    let cache_key = format!("{generation}:index");
    state
        .caches
        .seo_languages
        .try_get_with(cache_key, async {
            let index = load_language_index(state).await?;
            let body = Bytes::from(serde_json::to_vec(&index)?);
            anyhow::Ok(Arc::new(CachedLanguageIndex { index, body }))
        })
        .await
        .map_err(|error| ApiError::internal(anyhow::anyhow!("{error:#}")))
}

pub async fn languages(State(state): State<AppState>) -> Result<Response, ApiError> {
    let cached = cached_language_index(&state).await?;
    Ok(json_bytes_response(
        language_cache_headers(),
        cached.body.clone(),
    ))
}

pub async fn language(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Response, ApiError> {
    if !is_language_slug(&slug) {
        return Err(ApiError::not_found(
            "language_not_found",
            "no language leaderboard has this name",
        ));
    }
    let generation = state.caches.generation();
    let cache_key = format!("{generation}:{slug}");
    if let Some(body) = state.caches.seo_language.get(&cache_key).await {
        return Ok(json_bytes_response(language_cache_headers(), body));
    }
    let cached_index = cached_language_index(&state).await?;
    let Some(summary) = cached_index
        .index
        .languages
        .iter()
        .find(|entry| entry.slug == slug)
        .cloned()
    else {
        return Err(ApiError::not_found(
            "language_not_found",
            "no language leaderboard has this name",
        ));
    };
    let body = state
        .caches
        .seo_language
        .try_get_with(cache_key, async {
            let rows = state
                .coordinator
                .store()
                .language_reports(
                    &summary.language,
                    MIN_INDEXABLE_REPORT_FILES as i64,
                    crate::store::LANGUAGE_LEADERBOARD_LIMIT,
                )
                .await?;
            let reports = rows
                .into_iter()
                .map(|row| {
                    let public_path =
                        repository_public_path(RepositoryProvider::GitHub, &row.owner, &row.repo);
                    let canonical_url = format!("https://octocounts.com{public_path}");
                    anyhow::Ok(LanguageLeaderboardEntry {
                        repo_full_name: format!("{}/{}", row.owner, row.repo),
                        public_path,
                        canonical_url,
                        total: SitemapTotals {
                            files: row.total_files,
                            lines: row.total_lines,
                            code: row.total_code,
                        },
                        language_code: row.language_code,
                        language_share: if row.total_code > 0 {
                            row.language_code as f64 / row.total_code as f64 * 100.0
                        } else {
                            0.0
                        },
                        stars: row.stars,
                        top_language: row.top_language,
                        generated_at: DateTime::parse_from_rfc3339(&row.generated_at)?.to_rfc3339(),
                    })
                })
                .collect::<anyhow::Result<Vec<_>>>()?;
            let page = LanguagePage {
                language: summary.language,
                slug,
                repositories: summary.repositories,
                code: summary.code,
                reports,
            };
            anyhow::Ok(Bytes::from(serde_json::to_vec(&page)?))
        })
        .await
        .map_err(|error| ApiError::internal(anyhow::anyhow!("{error:#}")))?;
    Ok(json_bytes_response(language_cache_headers(), body))
}

fn language_cache_headers() -> HeaderMap {
    cache_headers("public, max-age=300, s-maxage=900, stale-while-revalidate=3600")
}

#[derive(Debug, Deserialize)]
pub struct ReposIndexableRequest {
    /// Repositories to check, most naturally taken from the compare registry.
    pub repos: Vec<RepoPair>,
}

#[derive(Debug, Deserialize)]
pub struct RepoPair {
    pub owner: String,
    pub repo: String,
    /// Optional; defaults to github, which is the only provider whose report
    /// pages the site serves.
    pub provider: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct IndexedRepo {
    pub provider: String,
    pub owner: String,
    pub repo: String,
}

/// `POST /api/seo/repos-indexable` — which of the requested repositories have
/// at least one cached report. The Pages Function's /sitemap.xml used to ask
/// this one report fetch at a time (~200 subrequests per cold sitemap against
/// a Workers budget that starts at 50 on the free plan); now it asks once.
pub async fn repos_indexable(
    State(state): State<AppState>,
    Json(request): Json<ReposIndexableRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if request.repos.len() > 1_000 {
        return Err(ApiError::new(
            axum::http::StatusCode::BAD_REQUEST,
            "too_many_repos",
            "at most 1000 repositories per request",
        ));
    }

    let wanted = request
        .repos
        .iter()
        .map(|pair| {
            Ok((
                parse_provider(pair.provider.as_deref().unwrap_or("github"))?,
                pair.owner.clone(),
                pair.repo.clone(),
            ))
        })
        .collect::<Result<Vec<_>, ApiError>>()?;

    let found = state
        .coordinator
        .store()
        .repos_with_reports(&wanted)
        .await
        .map_err(ApiError::internal)?;

    let repos: Vec<IndexedRepo> = found
        .into_iter()
        .map(|(provider, owner, repo)| IndexedRepo {
            provider: provider_to_str(&provider).to_string(),
            owner,
            repo,
        })
        .collect();

    Ok(Json(serde_json::json!({ "repos": repos })))
}

fn pagination(query: PageQuery) -> (i64, i64, i64) {
    let page = query.page.unwrap_or(1).max(1);
    let limit = query.limit.unwrap_or(24).clamp(1, 100);
    let offset = (page - 1) * limit;
    (page, limit, offset)
}

fn seo_report_cache_key(query: &SeoReportQuery) -> String {
    // The owner/repo keep their requested spelling (only the provider is
    // folded): `canonicalSlug` is a function of how the request was spelled,
    // so `react/React` and `react/react` must not share a cache entry even
    // though they resolve to the same row.
    format!(
        "{}:{}:{}:{}:{}",
        query.provider.to_ascii_lowercase(),
        query.owner,
        query.repo,
        match query.ref_kind {
            Some(ReportRefKind::Tree) => "tree",
            Some(ReportRefKind::Commit) => "commit",
            None => "auto",
        },
        query.ref_name.as_deref().unwrap_or_default()
    )
}

fn list_cache_key(page: i64, limit: i64) -> String {
    format!("page={page}:limit={limit}")
}

fn recent_cache_headers() -> HeaderMap {
    cache_headers("public, max-age=60, s-maxage=60, stale-while-revalidate=120")
}

fn popular_cache_headers() -> HeaderMap {
    cache_headers("public, max-age=300, s-maxage=300, stale-while-revalidate=1800")
}

fn monoliths_cache_headers() -> HeaderMap {
    cache_headers("public, max-age=900, s-maxage=900, stale-while-revalidate=3600")
}

fn sitemap_cache_headers() -> HeaderMap {
    cache_headers("public, max-age=900, s-maxage=900, stale-while-revalidate=3600")
}

fn related_cache_tag(list: &RelatedList) -> HeaderValue {
    let tags = list
        .reports
        .iter()
        .map(|r| crate::edge_cache::repo_tag(&r.provider, &r.owner, &r.repo))
        .collect::<Vec<_>>()
        .join(",");
    HeaderValue::from_str(&tags).expect("hex cache tags")
}

fn related_cache_headers(cache_tag: &HeaderValue) -> HeaderMap {
    let mut headers =
        cache_headers("public, max-age=60, s-maxage=21600, stale-while-revalidate=3600");
    headers.insert("cache-tag", cache_tag.clone());
    headers
}

fn seo_report_cache_headers() -> HeaderMap {
    cache_headers("public, max-age=60, s-maxage=604800, stale-while-revalidate=3600")
}

/// Cache policy plus the search-index directive. This JSON is the machine
/// reading of a repository's public report page, so it names that page as its
/// canonical and a search engine that crawls the API consolidates there
/// instead of filing a JSON URL. Three cases have no page to point at: a
/// report below the indexable floor (its HTML route answers 404), a
/// ref-scoped lookup (the tree and root URLs may or may not share a
/// canonical), and a GitLab report (the site serves no `/gitlab/*` route).
/// All three carry `noindex`. A fourth case sits between them: the long
/// tail — a report whose repository is below the core sitemap tier's star or
/// code floor, published only as a noindex URL. Its JSON carries
/// `noindex, follow`, mirroring the page it would otherwise name: out of the
/// index, with the page's links still crawlable.
fn seo_report_response_headers(
    public_path: &str,
    total_files: usize,
    stars: Option<i64>,
    total_code: usize,
    ref_scoped: bool,
) -> HeaderMap {
    let mut headers = seo_report_cache_headers();
    let indexable = !ref_scoped && total_files >= MIN_INDEXABLE_REPORT_FILES;
    let core = match github_slug_from_public_path(public_path) {
        Some((owner, repo)) => is_core_report(owner, repo, stars, total_code as i64),
        None => {
            stars.is_some_and(|stars| stars >= CORE_SITEMAP_MIN_STARS)
                && total_code >= CORE_SITEMAP_MIN_CODE_LINES as usize
        }
    };
    match crate::index_policy::report_canonical_link(public_path, indexable && core) {
        Some(link) => {
            headers.insert(header::LINK, link);
        }
        None if indexable && public_path.starts_with("/github/") => {
            headers.insert(
                crate::index_policy::X_ROBOTS_TAG.clone(),
                HeaderValue::from_static("noindex, follow"),
            );
        }
        None => {
            crate::index_policy::set_noindex(&mut headers);
        }
    }
    headers
}

pub(crate) fn cache_headers(cache_control: &'static str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    headers
}

/// The repository's home URL, rebuilt from the same identity that builds
/// [`repository_public_path`].
///
/// The stored body also carries an `htmlUrl`, but its provenance is the GitHub
/// API object the analysis happened to hit: for a repository analyzed under a
/// pre-rename name (the live `facebook/react` pages, whose repository GitHub
/// now answers as `react/react`) it disagrees with the owner/repo the row —
/// and therefore the page, its canonical URL and its JSON-LD — is filed under.
/// Deriving from the row's own identity at render time makes every existing
/// row self-consistent without a migration, and can never disagree with
/// `publicPath`.
pub(crate) fn repository_html_url(provider: RepositoryProvider, owner: &str, repo: &str) -> String {
    match provider {
        RepositoryProvider::GitHub => format!("https://github.com/{owner}/{repo}"),
        // GitLab owners are nested group paths, so the separators survive as-is.
        RepositoryProvider::GitLab => format!("https://gitlab.com/{owner}/{repo}"),
    }
}

/// Builds the public report payload. `canonical_slug` is `None` on the list
/// endpoints (requested and stored slugs are the same row by construction) and
/// set by `report` whenever the request's spelling differs from the row's.
fn seo_report(card: &ReportCard, canonical_slug: Option<String>) -> SeoReport {
    seo_report_with_history(card, canonical_slug, None)
}

fn seo_report_with_history(
    card: &ReportCard,
    canonical_slug: Option<String>,
    history_summary: Option<HistorySummary>,
) -> SeoReport {
    let public_path = repository_public_path(card.provider, &card.owner, &card.repo);
    let canonical_url = format!("https://octocounts.com{public_path}");
    let repo_full_name = format!("{}/{}", card.owner, card.repo);
    let top_language = top_language(card);
    let language_phrase = primary_language_phrase(card);
    let configuration = configuration_summary(card.analysis_options.as_ref());
    let title = format!(
        "{}: {} lines of code | OctoCounts",
        repo_full_name,
        format_number(card.total.code)
    );
    let description = format!(
        "{} has {} lines of code across {} files and {} languages{}.",
        repo_full_name,
        format_number(card.total.code),
        format_number(card.total.files),
        format_number(card.language_count),
        if language_phrase.is_empty() {
            String::new()
        } else {
            format!("; {language_phrase}")
        }
    );
    let citation = format!(
        "As of {} (commit {}), {} contains {} total lines: {} code, {} comments, {} blank, across {} files in {} languages{}.{} Counted with {} via OctoCounts.",
        card.generated_at.date_naive(),
        card.commit_sha.chars().take(12).collect::<String>(),
        repo_full_name,
        format_number(card.total.lines),
        format_number(card.total.code),
        format_number(card.total.comments),
        format_number(card.total.blanks),
        format_number(card.total.files),
        format_number(card.language_count),
        if language_phrase.is_empty() { String::new() } else { format!(" ({language_phrase})") },
        configuration,
        card.tokei_version
    );

    let snapshot_url = card
        .analysis_options
        .as_ref()
        .and_then(|options| snapshot_url(&canonical_url, &card.commit_sha, options))
        .map(|url| match &card.report_id {
            Some(id) => format!("{url}&reportId={}", urlencoding::encode(id)),
            None => url,
        });

    SeoReport {
        report_id: card.report_id.clone(),
        counting_policy: card.counting_policy.clone(),
        provider: provider_to_str(&card.provider).to_string(),
        owner: card.owner.clone(),
        repo: card.repo.clone(),
        repo_full_name,
        html_url: repository_html_url(card.provider, &card.owner, &card.repo),
        public_path,
        canonical_url,
        title,
        description,
        citation,
        generated_at: card.generated_at.to_rfc3339(),
        ref_name: card.ref_name.clone(),
        commit_sha: card.commit_sha.clone(),
        tokei_version: card.tokei_version.clone(),
        analysis_key: card.analysis_key.clone(),
        analysis_options: card.analysis_options.clone(),
        snapshot_url,
        canonical_slug,
        duration_ms: card.duration_ms,
        stars: card.stars,
        history_summary,
        total: card.total.clone(),
        top_language,
        language_count: card.language_count,
        languages: card.languages.clone(),
    }
}

/// One-line summary of the counting configuration for citation prose. Mirrors
/// the phrasing the client-side citation builder uses so both say the same
/// thing, and makes the unknown case explicit instead of calling it "default".
fn configuration_summary(options: Option<&AnalysisOptions>) -> String {
    let Some(options) = options else {
        return " Configuration unknown; this report predates option tracking.".to_string();
    };
    // Every public report page uses the canonical options, so they are named
    // as such rather than listed as a "custom" deviation from the app default.
    if *options == AnalysisOptions::canonical() {
        return " Canonical public options (tests, docs and generated files excluded).".to_string();
    }
    let mut parts: Vec<String> = Vec::new();
    if !options.include_tests {
        parts.push("tests excluded".to_string());
    }
    if !options.include_docs {
        parts.push("docs excluded".to_string());
    }
    if !options.include_generated {
        parts.push("generated excluded".to_string());
    }
    match options.profile {
        AnalysisProfile::Default => {}
        AnalysisProfile::SourceOnly => parts.push("profile: source-only".to_string()),
        AnalysisProfile::Production => parts.push("profile: production".to_string()),
    }
    parts.extend(
        options
            .ignored_dirs
            .iter()
            .map(|dir| format!("ignoring {dir}")),
    );
    parts.extend(
        options
            .ignored_languages
            .iter()
            .map(|language| format!("ignoring {language}")),
    );
    if parts.is_empty() {
        " Default configuration.".to_string()
    } else {
        format!(" Custom configuration ({}).", parts.join(", "))
    }
}

/// The reproducible snapshot URL: repository pinned at the analyzed commit
/// with the options JSON in `?analysis=`, matching the site's snapshot link
/// scheme (`/github/{owner}/{repo}/commit/{sha}?analysis=...`).
fn snapshot_url(
    canonical_url: &str,
    commit_sha: &str,
    options: &AnalysisOptions,
) -> Option<String> {
    let options_json = serde_json::to_string(options).ok()?;
    Some(format!(
        "{canonical_url}/commit/{commit_sha}?analysis={}",
        urlencoding::encode(&options_json)
    ))
}

/// Data and prose formats by line-counter display name (GitHub Linguist's "data" and
/// "prose" types). They stay in every count and table; they are only skipped
/// when naming a report's top programming language. Mirrored by
/// DATA_AND_PROSE_LANGUAGES in frontend/functions/report-copy.js (seo.test.mjs
/// asserts the two lists match).
pub(crate) const DATA_AND_PROSE_LANGUAGES: &[&str] = &[
    "AsciiDoc",
    "Diff",
    "Generic config",
    "INI",
    "JSON",
    "Markdown",
    "Org",
    "PO File",
    "Plain Text",
    "ReStructuredText",
    "SVG",
    "TOML",
    "Unreal Markdown",
    "XML",
    "YAML",
];

/// "top language: Go 98.5%", or "top programming language: TypeScript 25.3%"
/// when data or prose formats hold a larger share; empty when nothing was
/// counted. Same rule as primaryLanguagePhrase in report-copy.js, including
/// first-wins ties.
fn primary_language_phrase(card: &ReportCard) -> String {
    fn first_largest<'a>(
        best: Option<&'a LanguageReport>,
        language: &'a LanguageReport,
    ) -> Option<&'a LanguageReport> {
        match best {
            Some(best) if language.stats.code <= best.stats.code => Some(best),
            _ => Some(language),
        }
    }
    let largest = card.languages.iter().fold(None, first_largest);
    let programming = card
        .languages
        .iter()
        .filter(|language| {
            !DATA_AND_PROSE_LANGUAGES.contains(&language.name.as_str()) && language.stats.code > 0
        })
        .fold(None, first_largest);
    let Some(pick) = programming.or(largest) else {
        return String::new();
    };
    let percent = if card.total.code == 0 {
        0.0
    } else {
        (pick.stats.code as f64 / card.total.code as f64) * 100.0
    };
    let outweighed =
        programming.is_some() && largest.is_some_and(|top| top.stats.code > pick.stats.code);
    format!(
        "{}: {} {:.1}%",
        if outweighed {
            "top programming language"
        } else {
            "top language"
        },
        pick.name,
        percent
    )
}

fn top_language(card: &ReportCard) -> Option<TopLanguage> {
    let language = card.languages.first()?;
    let percent = if card.total.code == 0 {
        0.0
    } else {
        (language.stats.code as f64 / card.total.code as f64) * 100.0
    };
    Some(TopLanguage {
        name: language.name.clone(),
        code: language.stats.code,
        percent,
    })
}

pub(crate) fn public_path(report: &Report) -> String {
    repository_public_path(
        report.repository.provider,
        &report.repository.owner,
        &report.repository.name,
    )
}

/// The canonical site path for a repository. Kept free of `Report` so the sitemap
/// can build it from four columns instead of a deserialized report body.
pub(crate) fn repository_public_path(
    provider: RepositoryProvider,
    owner: &str,
    repo: &str,
) -> String {
    match provider {
        RepositoryProvider::GitHub => {
            format!("/github/{}/{}", encode_segment(owner), encode_segment(repo))
        }
        // GitLab owners are nested group paths, so the separators have to survive
        // encoding.
        RepositoryProvider::GitLab => format!(
            "/gitlab/{}/{}",
            owner
                .split('/')
                .map(encode_segment)
                .collect::<Vec<_>>()
                .join("/"),
            encode_segment(repo)
        ),
    }
}

fn encode_segment(value: &str) -> String {
    urlencoding::encode(value).replace("%2F", "/")
}

fn format_number(value: usize) -> String {
    let raw = value.to_string();
    let mut out = String::with_capacity(raw.len() + raw.len() / 3);
    for (index, ch) in raw.chars().rev().enumerate() {
        if index > 0 && index % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out.chars().rev().collect()
}

#[cfg(test)]
mod tests {
    use super::{
        configuration_summary, primary_language_phrase, repository_html_url, seo_report,
        seo_report_response_headers, seo_report_with_history, snapshot_url, HistorySummary,
        ReportCard, CORE_SITEMAP_MIN_CODE_LINES, CORE_SITEMAP_MIN_STARS,
        MIN_INDEXABLE_REPORT_FILES,
    };
    use crate::models::{AnalysisOptions, AnalysisProfile, LanguageReport, LanguageStats};
    use chrono::{TimeZone, Utc};

    /// The all-inclusive counting configuration a real analysis request gets
    /// when the client sends options explicitly (serde's field defaults).
    /// `AnalysisOptions::default()` — the derived Rust default — has the three
    /// booleans at `false`; that flavour only appears on rows written from
    /// struct-literal code, so tests that mean "what a user sees" build the
    /// options explicitly.
    fn default_options() -> AnalysisOptions {
        AnalysisOptions {
            ignored_dirs: Vec::new(),
            ignored_languages: Vec::new(),
            profile: AnalysisProfile::Default,
            include_docs: true,
            include_tests: true,
            include_generated: true,
            respect_gitattributes: false,
        }
    }

    fn card(options: Option<AnalysisOptions>) -> ReportCard {
        ReportCard {
            report_id: None,
            counting_policy: None,
            provider: crate::models::RepositoryProvider::GitHub,
            owner: "rust-lang".to_string(),
            repo: "rust".to_string(),
            ref_name: "main".to_string(),
            commit_sha: "9f8e7d6c5b4a39281706".to_string(),
            generated_at: Utc.with_ymd_and_hms(2024, 3, 14, 9, 30, 15).unwrap(),
            duration_ms: 91_234,
            tokei_version: "tokei-14.0.0".to_string(),
            analysis_key: options.as_ref().map(|_| "tokei-14.0.0:default".to_string()),
            analysis_options: options,
            stars: Some(95_000),
            total: LanguageStats {
                files: 16_346,
                lines: 2_846_077,
                code: 2_306_821,
                comments: 329_546,
                blanks: 209_710,
            },
            language_count: 15,
            languages: vec![LanguageReport {
                name: "Rust".to_string(),
                stats: LanguageStats {
                    files: 12_345,
                    lines: 1_523_166,
                    code: 1_234_567,
                    comments: 176_366,
                    blanks: 112_233,
                },
                children: Vec::new(),
            }],
        }
    }

    #[test]
    fn history_summary_is_exposed_only_when_supplied() {
        let without_history = serde_json::to_value(seo_report(&card(None), None)).unwrap();
        assert!(without_history.get("historySummary").is_none());

        let report = seo_report_with_history(
            &card(None),
            None,
            Some(HistorySummary {
                first_date: "2020-01-01".to_string(),
                first_lines: 1_000,
                latest_date: "2026-12-01".to_string(),
                latest_lines: 2_000,
                sample_count: 13,
            }),
        );
        let json = serde_json::to_value(report).unwrap();
        assert_eq!(json["historySummary"]["firstDate"], "2020-01-01");
        assert_eq!(json["historySummary"]["latestLines"], 2_000);
        assert_eq!(json["historySummary"]["sampleCount"], 13);
    }

    #[test]
    fn known_configuration_is_exposed_with_a_reproducible_snapshot_url() {
        let report = seo_report(&card(Some(default_options())), None);
        let json = serde_json::to_value(&report).unwrap();

        assert_eq!(json["analysisKey"], "tokei-14.0.0:default");
        assert_eq!(
            json["analysisOptions"],
            serde_json::json!({
                "ignoredDirs": [],
                "ignoredLanguages": [],
                "profile": "default",
                "includeDocs": true,
                "includeTests": true,
                "includeGenerated": true,
            })
        );
        assert_eq!(
            json["snapshotUrl"],
            "https://octocounts.com/github/rust-lang/rust/commit/9f8e7d6c5b4a39281706?analysis=%7B%22ignoredDirs%22%3A%5B%5D%2C%22ignoredLanguages%22%3A%5B%5D%2C%22profile%22%3A%22default%22%2C%22includeDocs%22%3Atrue%2C%22includeTests%22%3Atrue%2C%22includeGenerated%22%3Atrue%7D"
        );
        assert!(json["citation"]
            .as_str()
            .unwrap()
            .contains("Default configuration."));
    }

    /// The unknown-configuration case must omit the fields entirely (the
    /// golden fixtures and consumers key off their absence) and must not call
    /// the configuration "default".
    #[test]
    fn unknown_configuration_omits_fields_and_marks_the_citation() {
        let report = seo_report(&card(None), None);
        let json = serde_json::to_value(&report).unwrap();

        assert!(json.get("analysisKey").is_none());
        assert!(json.get("analysisOptions").is_none());
        assert!(json.get("snapshotUrl").is_none());
        let citation = json["citation"].as_str().unwrap();
        assert!(citation.contains("Configuration unknown"));
        assert!(!citation.contains("Default configuration"));
    }

    #[test]
    fn non_default_configuration_is_summarized_in_the_citation() {
        let options = AnalysisOptions {
            ignored_dirs: vec!["examples".to_string()],
            ignored_languages: vec!["CSS".to_string()],
            profile: AnalysisProfile::SourceOnly,
            include_docs: false,
            include_tests: false,
            include_generated: true,
            respect_gitattributes: false,
        };
        let summary = configuration_summary(Some(&options));
        assert_eq!(
            summary,
            " Custom configuration (tests excluded, docs excluded, profile: source-only, ignoring examples, ignoring CSS)."
        );
        assert_eq!(
            configuration_summary(None),
            " Configuration unknown; this report predates option tracking."
        );
        assert_eq!(
            configuration_summary(Some(&default_options())),
            " Default configuration."
        );
    }

    /// Public report pages use the canonical options: the citation names them
    /// instead of calling them "custom", the description names the largest
    /// programming language rather than a data format, and the full language
    /// count travels with the truncated language list.
    #[test]
    fn canonical_reports_name_their_options_and_top_programming_language() {
        assert_eq!(
            configuration_summary(Some(&AnalysisOptions::canonical())),
            " Canonical public options (tests, docs and generated files excluded)."
        );
        let language = |name: &str, code: usize| LanguageReport {
            name: name.to_string(),
            stats: LanguageStats {
                code,
                ..LanguageStats::default()
            },
            children: Vec::new(),
        };
        let mut card = card(Some(AnalysisOptions::canonical()));
        card.total.code = 100;
        card.languages = vec![
            language("JSON", 60),
            language("TypeScript", 30),
            language("YAML", 10),
        ];
        let json = serde_json::to_value(seo_report(&card, None)).unwrap();
        assert_eq!(
            json["description"],
            "rust-lang/rust has 100 lines of code across 16,346 files and 15 languages; top programming language: TypeScript 30.0%."
        );
        assert!(json["citation"].as_str().unwrap().contains(
            "(top programming language: TypeScript 30.0%). Canonical public options (tests, docs and generated files excluded)."
        ));
        assert_eq!(json["languageCount"], 15);
        assert_eq!(
            json["topLanguage"]["name"], "JSON",
            "the structured field keeps its meaning"
        );

        card.languages = vec![language("Markdown", 0)];
        assert_eq!(
            primary_language_phrase(&card),
            "top language: Markdown 0.0%"
        );
        card.languages.clear();
        assert_eq!(primary_language_phrase(&card), "");
    }

    #[test]
    fn snapshot_url_uses_the_commit_pin_scheme() {
        let options = AnalysisOptions {
            ignored_dirs: vec!["examples".to_string()],
            ..AnalysisOptions::default()
        };
        let url = snapshot_url("https://octocounts.com/github/o/r", "abc123", &options).unwrap();
        assert!(url.starts_with("https://octocounts.com/github/o/r/commit/abc123?analysis="));
        assert!(url.contains("%22ignoredDirs%22%3A%5B%22examples%22%5D"));
    }

    /// The live-site regression this module exists to prevent: `facebook/react`
    /// rows analyzed back when GitHub still answered that slug directly carry a
    /// stored `htmlUrl` of `https://github.com/react/react` (the repository's
    /// post-rename spelling) while the row — and therefore the page, its
    /// canonical URL and its JSON-LD `codeRepository`/`isBasedOn` — is filed
    /// under `facebook/react`. `htmlUrl` must render from the row's own
    /// identity, so the page's outbound links can never name a different
    /// repository than the page itself.
    #[test]
    fn html_url_is_derived_from_the_identity_the_page_is_filed_under() {
        let mut poisoned = card(Some(default_options()));
        poisoned.owner = "facebook".to_string();
        poisoned.repo = "react".to_string();

        let report = seo_report(&poisoned, None);
        let json = serde_json::to_value(&report).unwrap();

        assert_eq!(json["htmlUrl"], "https://github.com/facebook/react");
        assert_eq!(json["repoFullName"], "facebook/react");
        assert_eq!(json["publicPath"], "/github/facebook/react");
    }

    /// Same rule for the legacy GitLab rows: the URL is rebuilt from the nested
    /// group path the row is filed under, matching what the old `web_url`
    /// carried for every row that was ever stored.
    #[test]
    fn gitlab_html_url_is_rebuilt_from_the_nested_group_path() {
        assert_eq!(
            repository_html_url(
                crate::models::RepositoryProvider::GitLab,
                "gitlab-org/ci-cd",
                "gitlab-runner"
            ),
            "https://gitlab.com/gitlab-org/ci-cd/gitlab-runner"
        );
        assert_eq!(
            repository_html_url(
                crate::models::RepositoryProvider::GitHub,
                "huanglizhuo",
                "OctoCounts"
            ),
            "https://github.com/huanglizhuo/OctoCounts"
        );
    }

    /// The report JSON's index directive follows the sitemap tier: a core
    /// report names its HTML page as canonical; a long-tail report — no star
    /// count, below the star floor, or below the code-line floor — carries
    /// `noindex, follow`, mirroring the noindex URL the page itself is
    /// published as while leaving its links crawlable; and a thin or
    /// ref-scoped report keeps plain `noindex`, because its HTML route
    /// answers 404 or has no canonical to name.
    #[test]
    fn report_headers_follow_the_sitemap_tier() {
        use crate::index_policy::X_ROBOTS_TAG;
        use axum::http::header;

        let headers = |stars: Option<i64>, code: usize| {
            seo_report_response_headers(
                "/github/octo/count",
                MIN_INDEXABLE_REPORT_FILES,
                stars,
                code,
                false,
            )
        };

        // At or above both floors: the JSON names its HTML page as canonical.
        let canonical = headers(
            Some(CORE_SITEMAP_MIN_STARS),
            CORE_SITEMAP_MIN_CODE_LINES as usize,
        );
        assert_eq!(
            canonical
                .get(header::LINK)
                .and_then(|value| value.to_str().ok()),
            Some("<https://octocounts.com/github/octo/count>; rel=\"canonical\"")
        );
        assert!(canonical.get(&X_ROBOTS_TAG).is_none());

        // Long tail: starless, low-star, or thin-code.
        for (stars, code) in [
            (None, CORE_SITEMAP_MIN_CODE_LINES as usize),
            (
                Some(CORE_SITEMAP_MIN_STARS - 1),
                CORE_SITEMAP_MIN_CODE_LINES as usize,
            ),
            (
                Some(CORE_SITEMAP_MIN_STARS),
                CORE_SITEMAP_MIN_CODE_LINES as usize - 1,
            ),
        ] {
            let tail = headers(stars, code);
            assert_eq!(
                tail.get(&X_ROBOTS_TAG)
                    .and_then(|value| value.to_str().ok()),
                Some("noindex, follow"),
                "stars = {stars:?}, code = {code}"
            );
            assert!(tail.get(header::LINK).is_none());
        }

        // Below the file floor or ref-scoped: plain noindex.
        for (files, ref_scoped) in [
            (MIN_INDEXABLE_REPORT_FILES - 1, false),
            (MIN_INDEXABLE_REPORT_FILES, true),
        ] {
            let thin = seo_report_response_headers(
                "/github/octo/count",
                files,
                Some(CORE_SITEMAP_MIN_STARS),
                CORE_SITEMAP_MIN_CODE_LINES as usize,
                ref_scoped,
            );
            assert_eq!(
                thin.get(&X_ROBOTS_TAG)
                    .and_then(|value| value.to_str().ok()),
                Some("noindex"),
                "files = {files}, ref_scoped = {ref_scoped}"
            );
            assert!(thin.get(header::LINK).is_none());
        }

        // Curated compare repo below code/star floors stays canonical (core).
        let curated = seo_report_response_headers(
            "/github/laravel/laravel",
            MIN_INDEXABLE_REPORT_FILES,
            None,
            100,
            false,
        );
        assert_eq!(
            curated
                .get(header::LINK)
                .and_then(|value| value.to_str().ok()),
            Some("<https://octocounts.com/github/laravel/laravel>; rel=\"canonical\"")
        );
        assert!(curated.get(&X_ROBOTS_TAG).is_none());

        // GitLab rows have no HTML page on the site, so they stay noindex
        // whatever their tier.
        let gitlab = seo_report_response_headers(
            "/gitlab/octo/count",
            MIN_INDEXABLE_REPORT_FILES,
            Some(CORE_SITEMAP_MIN_STARS),
            CORE_SITEMAP_MIN_CODE_LINES as usize,
            false,
        );
        assert_eq!(
            gitlab
                .get(&X_ROBOTS_TAG)
                .and_then(|value| value.to_str().ok()),
            Some("noindex")
        );
        assert!(gitlab.get(header::LINK).is_none());
    }
}
