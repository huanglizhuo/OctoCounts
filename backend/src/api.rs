use std::{sync::Arc, time::Duration};

use axum::{
    extract::{ConnectInfo, Extension, Path, Query, RawQuery, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use bytes::Bytes;
use uuid::Uuid;

use crate::{
    cache::{AppCaches, CachedReportJson},
    coordinator::{job_is_finished, AnalysisCoordinator},
    error::ApiError,
    metrics::Metrics,
    models::{AnalyzeRequest, AnalyzeResponse, JobRecord, JobStatus, RepositoryProvider},
    ratelimit::{client_ip, RateLimits},
};

#[derive(Clone)]
pub struct AppState {
    pub coordinator: AnalysisCoordinator,
    pub caches: AppCaches,
    pub metrics: Arc<Metrics>,
    pub rate_limits: RateLimits,
    /// How many historical commits `repo_history::ensure_repo_history` samples
    /// per repo for the SLOC backfill. See `Config::sloc_history_max_points`.
    pub sloc_history_max_points: u64,
    /// Wall-clock budget for one SLOC backfill run; an exhausted budget leaves
    /// the backfill resumable rather than completed. See
    /// `Config::sloc_backfill_wall_clock_seconds`.
    pub sloc_backfill_wall_clock: Duration,
    /// How long an incomplete SLOC backfill claim must age before it can be
    /// re-claimed (the resume path). Must exceed the wall-clock budget so a
    /// running backfill is never double-claimed. See
    /// `Config::sloc_backfill_reclaim_after_seconds`.
    pub sloc_backfill_reclaim_after: Duration,
    /// See `Config::github_extension_oauth_client_id` /
    /// `github_extension_oauth_client_secret` — threaded onto `AppState`
    /// directly rather than carrying the whole `Config` so `oauth.rs` doesn't
    /// need a dependency on it, same as `sloc_history_max_samples` above.
    pub github_extension_oauth_client_id: Option<String>,
    pub github_extension_oauth_client_secret: Option<String>,
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzeQuery {
    #[serde(default)]
    cache_only: bool,
}

pub async fn analyze(
    State(state): State<AppState>,
    connect_info: Option<Extension<ConnectInfo<std::net::SocketAddr>>>,
    headers: HeaderMap,
    Query(query): Query<AnalyzeQuery>,
    RawQuery(raw_query): RawQuery,
    Json(request): Json<AnalyzeRequest>,
) -> Result<Json<AnalyzeResponse>, ApiError> {
    // Per-IP token buckets. `connect_info` is absent only in tests driving the
    // handler without the connect-info make service; those skip limiting.
    if let Some(ip) = client_ip(
        &headers,
        connect_info.map(|Extension(ConnectInfo(addr))| addr),
    ) {
        if let Err(seconds) = state.rate_limits.analyze.check(&ip) {
            return Err(ApiError::rate_limited(seconds));
        }
        // Forced ref lookups bypass the GitHub metadata cache.
        if request.force_refresh {
            if let Err(seconds) = state.rate_limits.force_refresh.check(&ip) {
                return Err(ApiError::rate_limited(seconds));
            }
        }
    }
    let response = state.coordinator.submit(request, query.cache_only).await?;
    Ok(Json(match requested_wait(raw_query.as_deref()) {
        Some(wait) => {
            finished_within(&state.coordinator, response, wait.min(MAX_ANALYZE_WAIT)).await
        }
        None => response,
    }))
}

/// The longest `POST /api/analyze?wait=` is held for its own job.
const MAX_ANALYZE_WAIT: Duration = Duration::from_secs(5);

/// Answers with the report instead of the job when the job finishes within
/// `wait`, saving the client a poll and a fetch. The job was accepted either
/// way, so anything that goes wrong here leaves the caller to poll it.
async fn finished_within(
    coordinator: &AnalysisCoordinator,
    response: AnalyzeResponse,
    wait: Duration,
) -> AnalyzeResponse {
    let AnalyzeResponse::Job { job_id, status } = response else {
        return response;
    };
    let job = coordinator
        .await_job(job_id, wait, |job| job_is_finished(job.status))
        .await;
    let Ok(Some(job)) = job else {
        return AnalyzeResponse::Job { job_id, status };
    };
    if job.status == JobStatus::Completed {
        if let Some(report_id) = job.report_id {
            match coordinator.store().report(&report_id).await {
                Ok(Some(report)) => return AnalyzeResponse::Cached { report_id, report },
                Ok(None) => {}
                Err(error) => tracing::warn!(%error, "could not load the finished report"),
            }
        }
    }
    AnalyzeResponse::Job {
        job_id,
        status: job.status,
    }
}

/// The longest `?wait=` this endpoint honours. Comfortably under the idle
/// timeouts of the proxies in front of it, and short enough that a client that
/// disappears mid-poll frees the request soon after.
const MAX_JOB_WAIT_SECONDS: u64 = 25;

/// Reports a job's state, optionally waiting for it to change first.
///
/// Without `?wait=` this is the same single read it has always been, down to the
/// error mapping and the `no-store` header — the web app, the browser extension,
/// the CLI and the MCP server all poll this endpoint and none of them know about
/// `wait`.
///
/// With `?wait=<seconds>` it returns as soon as the job's status differs from
/// what the first read saw (or immediately, if that read already found the job
/// finished), and otherwise when the wait runs out. Either way the body is the
/// current record, so a caller that ignores the difference still behaves
/// correctly — `wait` only changes *when* the answer comes back, never what it
/// says. The wait itself is event-driven, so it costs one query plus one more
/// per status change rather than one per polling tick.
pub async fn job_status(
    State(state): State<AppState>,
    Path(job_id): Path<Uuid>,
    RawQuery(query): RawQuery,
) -> Result<Response, ApiError> {
    let job = match requested_wait(query.as_deref()) {
        None => state
            .coordinator
            .store()
            .job(job_id)
            .await
            .map_err(ApiError::internal)?,
        Some(wait) => {
            let mut first_seen: Option<JobStatus> = None;
            state
                .coordinator
                .await_job(job_id, wait, |job| match first_seen {
                    None => {
                        first_seen = Some(job.status);
                        job_is_finished(job.status)
                    }
                    Some(previous) => job.status != previous,
                })
                .await
                .map_err(ApiError::internal)?
        }
    };

    let Some(job) = job else {
        return Err(ApiError::not_found("job_not_found", "job was not found"));
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if job.status == JobStatus::Completed
        && query
            .as_deref()
            .is_some_and(|q| q.split('&').any(|pair| pair == "includeReport=true"))
    {
        if let Some(id) = job.report_id.as_deref() {
            // A pruned report still yields the normal terminal job record so
            // the client's existing missing-report / resume path works.
            if let Ok(cached) = cached_report(&state, id).await {
                #[derive(serde::Serialize)]
                #[serde(rename_all = "camelCase")]
                struct CompletedJob<'a> {
                    #[serde(flatten)]
                    job: &'a JobRecord,
                    report: &'a serde_json::value::RawValue,
                }
                let report = serde_json::from_slice(&cached.body)
                    .map_err(|error| ApiError::internal(error.into()))?;
                return Ok((headers, Json(CompletedJob { job: &job, report })).into_response());
            }
        }
    }
    Ok((headers, Json(job)).into_response())
}

/// Reads `wait` out of a raw query string, clamped to [`MAX_JOB_WAIT_SECONDS`].
///
/// Deliberately lenient, and deliberately not a `Query<T>` extractor: every
/// existing caller of this endpoint sends either no query string or one this
/// code has never seen, and none of them should be able to start receiving a 400
/// because a long-poll parameter was added. A malformed value, an unknown
/// parameter or an unparseable query all mean "no wait", which is exactly the
/// behaviour those callers have today.
fn requested_wait(query: Option<&str>) -> Option<Duration> {
    let seconds: u64 = query?
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(key, _)| *key == "wait")?
        .1
        .parse()
        .ok()?;
    if seconds == 0 {
        return None;
    }
    Some(Duration::from_secs(seconds.min(MAX_JOB_WAIT_SECONDS)))
}

enum ReportLookupError {
    NotFound,
    Internal(anyhow::Error),
}

async fn cached_report(state: &AppState, report_id: &str) -> Result<CachedReportJson, ApiError> {
    let generation = state.caches.generation();
    let cache_key = format!("{generation}:{report_id}");
    state
        .caches
        .report_json
        .try_get_with(cache_key, async {
            match state.coordinator.store().report_json(report_id).await {
                Ok(Some(json)) => Ok(CachedReportJson::new(json)),
                Ok(None) => Err(ReportLookupError::NotFound),
                Err(error) => Err(ReportLookupError::Internal(error)),
            }
        })
        .await
        .map_err(|error| match error.as_ref() {
            ReportLookupError::NotFound => {
                ApiError::not_found("report_not_found", "report was not found")
            }
            ReportLookupError::Internal(err) => ApiError::internal(anyhow::anyhow!("{err:#}")),
        })
}

/// Echoes the stored report document.
///
/// The response is served straight from the database as JSON text instead of
/// being deserialized into `Report` and re-serialized. Report bodies routinely
/// run to hundreds of kilobytes and this endpoint is a verbatim, immutably
/// cached passthrough, so the round trip bought nothing.
///
/// `cached` is whatever the stored body says, exactly as before: unlike the
/// analyze cache-hit path, this handler never forces it to `true`.
pub async fn report(
    State(state): State<AppState>,
    Path(report_id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let cached = cached_report(&state, &report_id).await?;
    let opaque_tag = &cached.etag.as_bytes()[2..]; // skip W/ for weak comparison
    let unchanged = headers.get_all(header::IF_NONE_MATCH).iter().any(|value| {
        let value = value.as_bytes().trim_ascii();
        value == b"*"
            || value.split(|&c| c == b',').any(|tag| {
                let tag = tag.trim_ascii();
                tag.strip_prefix(b"W/").unwrap_or(tag) == opaque_tag
            })
    });
    let mut response = if unchanged {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        ([(header::CONTENT_TYPE, "application/json")], cached.body).into_response()
    };
    let headers = response.headers_mut();
    headers.insert(header::ETAG, cached.etag);
    headers.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=300, s-maxage=604800"),
    );
    Ok(response)
}

/// Returns the pre-aggregated, pruned directory tree for a report so the web
/// UI can render the Repository Treemap and Directory Breakdown without
/// bloating the core report payload.
pub async fn report_tree(
    State(state): State<AppState>,
    Path(report_id): Path<String>,
) -> Result<Response, ApiError> {
    let Some(tree_json) = state
        .coordinator
        .store()
        .report_tree_json(&report_id)
        .await
        .map_err(ApiError::internal)?
    else {
        return Err(ApiError::not_found(
            "tree_not_found",
            "directory breakdown is not available for this report",
        ));
    };
    let mut response = ([(header::CONTENT_TYPE, "application/json")], tree_json).into_response();
    let headers = response.headers_mut();
    headers.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=300, s-maxage=604800"),
    );
    Ok(response)
}

/// Live star count for a repository, for share-card refreshes. The report body
/// carries the snapshot taken at analysis time; cached reports can be months
/// old, and a share PNG propagates whatever number it was drawn with, so the
/// client refreshes through this endpoint (server-side token, short cache)
/// before rendering. `stars: null` means unknown — the client falls back to the
/// snapshot or hides the badge.
pub async fn repo_info(
    State(state): State<AppState>,
    connect_info: Option<Extension<ConnectInfo<std::net::SocketAddr>>>,
    headers: HeaderMap,
    Query(params): Query<RepoInfoQuery>,
) -> Result<Response, ApiError> {
    if let Some(ip) = client_ip(
        &headers,
        connect_info.map(|Extension(ConnectInfo(addr))| addr),
    ) {
        if let Err(seconds) = state.rate_limits.repo_info.check(&ip) {
            return Err(ApiError::rate_limited(seconds));
        }
    }

    let provider = match params.provider.as_deref() {
        Some("gitlab") | Some("gitLab") | Some("GitLab") => RepositoryProvider::GitLab,
        _ => RepositoryProvider::GitHub,
    };

    if !is_repo_part(&params.owner) || !is_repo_part(&params.repo) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_repository",
            "owner and repo query parameters are required",
        ));
    }

    let stars = state
        .coordinator
        .github()
        .repo_stars(&provider, &params.owner, &params.repo)
        .await;

    // One minute of shared caching: concurrent share-card renders of the same
    // repo dedupe at the CDN instead of each hitting the GitHub API, while a
    // minute-old star count is indistinguishable from a live one here.
    Ok((
        [(header::CACHE_CONTROL, "public, max-age=60")],
        Json(serde_json::json!({ "stars": stars })),
    )
        .into_response())
}

#[derive(Debug, serde::Deserialize)]
pub struct RepoInfoQuery {
    pub owner: String,
    pub repo: String,
    pub provider: Option<String>,
}

pub(crate) fn is_repo_part(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

pub async fn stats(State(state): State<AppState>) -> Result<Response, ApiError> {
    let body = state
        .caches
        .stats
        .try_get_with("stats".to_string(), async {
            // A cold cache (just booted, before the refresh task's first load): the
            // shared copy, however old, beats a full-table scan inside the edge's
            // budget. Only an empty database computes inline.
            let store = state.coordinator.store();
            let stats = match store.stored_growth_stats().await {
                Ok(Some(stats)) => stats,
                _ => store.growth_stats().await?,
            };
            anyhow::Ok(Bytes::from(serde_json::to_vec(&stats)?))
        })
        .await
        .map_err(|error| ApiError::internal(anyhow::anyhow!("{error:#}")))?;

    Ok((stats_cache_headers(), body).into_response())
}

fn stats_cache_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    // The refresh task keeps the origin copy warm, so the edge can hold the
    // aggregate longer (SEO audit M13: 60s had every /stats render racing the
    // origin on busy isolates); SWR covers the refresh gap.
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=60, s-maxage=600, stale-while-revalidate=1800"),
    );
    headers
}

/// Lightweight ops view: live job counts, stored reports, report-cache hit
/// ratio, upstream 429s and uptime, all per process.
///
/// Protected by `INTERNAL_STATS_TOKEN` (send it in the `x-stats-token`
/// header). With no token configured the route answers 404: the API is public
/// behind the tunnel, so an internal view must not be open merely because
/// nobody set a secret. Not cached: it is an on-demand read for a human or a
/// scraper, not something fronted by a CDN.
pub async fn internal_stats(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let token = std::env::var("INTERNAL_STATS_TOKEN").unwrap_or_default();
    if token.trim().is_empty() {
        return Err(ApiError::not_found("not_found", "not found"));
    }
    let provided = headers
        .get("x-stats-token")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if provided != token.trim() {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "a valid x-stats-token header is required",
        ));
    }

    let store = state.coordinator.store();
    let (job_counts, reports) = tokio::try_join!(store.job_status_counts(), store.reports_count())
        .map_err(ApiError::internal)?;
    let mut jobs = serde_json::Map::new();
    for (status, count) in job_counts {
        jobs.insert(status, count.into());
    }

    Ok(Json(serde_json::json!({
        "uptime_seconds": state.metrics.uptime().as_secs(),
        "jobs": jobs,
        "reports": reports,
        "report_cache": {
            "hits": state.metrics.report_cache_hits(),
            "misses": state.metrics.report_cache_misses(),
        },
        "github_429": state.coordinator.github().rate_limited_429_count(),
    })))
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use axum::{
        body::Body,
        http::{Request, StatusCode},
        routing::get,
        Router,
    };
    use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
    use tower::ServiceExt;

    use super::*;
    use crate::{github::GitHubClient, store::Store};

    struct Harness {
        router: Router,
        coordinator: AnalysisCoordinator,
        admin: sqlx::PgPool,
        schema: String,
    }

    impl Harness {
        async fn get(&self, uri: &str) -> (StatusCode, HeaderMap, String) {
            let response = self
                .router
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            let status = response.status();
            let headers = response.headers().clone();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            (status, headers, String::from_utf8(body.to_vec()).unwrap())
        }

        async fn queued_job(&self) -> Uuid {
            self.coordinator.store().create_job().await.unwrap().id
        }

        async fn drop_schema(self) {
            drop(self.router);
            sqlx::query(&format!("DROP SCHEMA IF EXISTS {} CASCADE", self.schema))
                .execute(&self.admin)
                .await
                .unwrap();
        }
    }

    async fn harness() -> Option<Harness> {
        let database_url = std::env::var("TEST_DATABASE_URL").ok()?;
        if !database_url.starts_with("postgres://") && !database_url.starts_with("postgresql://") {
            return None;
        }
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect(&database_url)
            .await
            .expect("TEST_DATABASE_URL is configured but PostgreSQL connection failed");
        let schema = format!("test_schema_{}", Uuid::new_v4().simple());
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();

        let options: PgConnectOptions = database_url.parse().unwrap();
        let pool = PgPoolOptions::new()
            .max_connections(8)
            // See the note in `coordinator::tests`: the per-harness minimum is
            // summed across every test running in parallel, so it stays well
            // under the server's `max_connections`.
            .min_connections(4)
            .connect_with(options.options([("search_path", schema.as_str())]))
            .await
            .unwrap();
        let store = Store::new(pool);
        store.migrate().await.unwrap();

        let metrics = Arc::new(Metrics::new());
        let coordinator = AnalysisCoordinator::new(
            store,
            GitHubClient::new().unwrap(),
            1,
            None,
            metrics.clone(),
        );
        let state = AppState {
            coordinator: coordinator.clone(),
            caches: AppCaches::new(),
            metrics,
            rate_limits: RateLimits::new(),
            sloc_history_max_points: 12,
            sloc_backfill_wall_clock: Duration::from_secs(600),
            sloc_backfill_reclaim_after: Duration::from_secs(900),
            github_extension_oauth_client_id: None,
            github_extension_oauth_client_secret: None,
        };
        Some(Harness {
            router: Router::new()
                .route("/api/jobs/{job_id}", get(job_status))
                .with_state(state),
            coordinator,
            admin,
            schema,
        })
    }

    #[test]
    fn wait_is_read_from_the_query_and_clamped() {
        assert_eq!(requested_wait(Some("wait=5")), Some(Duration::from_secs(5)));
        assert_eq!(
            requested_wait(Some("other=1&wait=3")),
            Some(Duration::from_secs(3)),
        );
        assert_eq!(
            requested_wait(Some("wait=99999")),
            Some(Duration::from_secs(MAX_JOB_WAIT_SECONDS)),
        );
    }

    /// Four independent clients poll this endpoint and none of them send `wait`.
    /// Anything unrecognized has to mean "no wait", never a rejection.
    #[test]
    fn anything_that_is_not_a_wait_is_ignored() {
        assert_eq!(requested_wait(None), None);
        assert_eq!(requested_wait(Some("")), None);
        assert_eq!(requested_wait(Some("foo=bar")), None);
        assert_eq!(requested_wait(Some("wait")), None);
        assert_eq!(requested_wait(Some("wait=")), None);
        assert_eq!(requested_wait(Some("wait=abc")), None);
        assert_eq!(requested_wait(Some("wait=-1")), None);
        assert_eq!(requested_wait(Some("wait=0")), None);
        assert_eq!(requested_wait(Some("waiting=5")), None);
    }

    /// The backward compatibility bar: with no `wait`, and with a query string
    /// this endpoint does not understand, the response is byte for byte what a
    /// `wait`-aware client gets back for the same job.
    #[tokio::test]
    async fn responses_are_identical_with_and_without_wait() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };
        let job_id = harness.queued_job().await;
        harness
            .coordinator
            .set_job_completed(job_id, "report-done".to_string())
            .await;

        let plain = harness.get(&format!("/api/jobs/{job_id}")).await;
        let unknown_param = harness.get(&format!("/api/jobs/{job_id}?foo=bar")).await;
        let malformed = harness.get(&format!("/api/jobs/{job_id}?wait=abc")).await;
        let waited = harness.get(&format!("/api/jobs/{job_id}?wait=25")).await;

        assert_eq!(plain.0, StatusCode::OK);
        assert!(plain.2.contains(r#""status":"completed""#), "{}", plain.2);
        assert_eq!(
            plain.1.get(header::CACHE_CONTROL).unwrap(),
            HeaderValue::from_static("no-store"),
        );
        for other in [&unknown_param, &malformed, &waited] {
            assert_eq!(other.0, plain.0);
            assert_eq!(other.1, plain.1);
            assert_eq!(other.2, plain.2);
        }
        harness.drop_schema().await;
    }

    #[tokio::test]
    async fn an_analyze_wait_answers_with_the_finished_report() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };
        let coordinator = &harness.coordinator;
        let report: crate::models::Report = serde_json::from_value(serde_json::json!({
            "id": "report-done",
            "repository": {"provider": "github", "owner": "octo", "name": "done",
                "htmlUrl": "https://github.com/octo/done", "stars": null},
            "refName": "main", "commitSha": "abc123", "generatedAt": "2026-01-01T00:00:00Z",
            "durationMs": 1, "cached": false, "tokeiVersion": "tokei-test",
            "analysisKey": crate::analyzer::analysis_key(&Default::default()),
            "analysisOptions": crate::models::AnalysisOptions::default(),
            "languages": [], "total": crate::models::LanguageStats::default(),
        }))
        .unwrap();
        coordinator
            .store()
            .save_report(&report, crate::models::AnalysisSource::Web)
            .await
            .unwrap();
        let answer = |job_id, wait| async move {
            let queued = AnalyzeResponse::Job {
                job_id,
                status: JobStatus::Queued,
            };
            serde_json::to_value(finished_within(coordinator, queued, wait).await).unwrap()
        };

        let job_id = harness.queued_job().await;
        let unfinished = answer(job_id, Duration::from_millis(10)).await;
        assert_eq!(unfinished["kind"], "job");
        assert_eq!(unfinished["status"], "queued");

        let (finished, ()) = tokio::join!(answer(job_id, MAX_ANALYZE_WAIT), async {
            coordinator
                .set_job_completed(job_id, report.id.clone())
                .await;
        });
        assert_eq!(finished["kind"], "cached");
        assert_eq!(finished["reportId"], "report-done");
        assert_eq!(finished["report"]["cached"], false);

        let failed = harness.queued_job().await;
        coordinator
            .set_job_failed(failed, "analysis_failed", "no")
            .await;
        let answered = answer(failed, MAX_ANALYZE_WAIT).await;
        assert_eq!(answered["kind"], "job");
        assert_eq!(answered["status"], "failed");
        harness.drop_schema().await;
    }

    #[tokio::test]
    async fn a_long_poll_returns_as_soon_as_the_job_finishes() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };
        let job_id = harness.queued_job().await;

        let worker = harness.coordinator.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            worker
                .set_job_completed(job_id, "report-done".to_string())
                .await;
        });

        let started = Instant::now();
        let (status, _, body) = harness.get(&format!("/api/jobs/{job_id}?wait=25")).await;
        let elapsed = started.elapsed();

        assert_eq!(status, StatusCode::OK);
        assert!(body.contains(r#""status":"completed""#), "{body}");
        assert!(
            elapsed < Duration::from_millis(300),
            "the long poll should return on the event, not on the wait, took {elapsed:?}",
        );
        harness.drop_schema().await;
    }

    /// A status change that is not the end of the job still ends the wait: the
    /// caller gets the truth and decides whether to ask again.
    #[tokio::test]
    async fn a_long_poll_returns_on_any_status_change() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };
        let job_id = harness.queued_job().await;

        let worker = harness.coordinator.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            worker.set_job_running(job_id).await;
        });

        let started = Instant::now();
        let (status, _, body) = harness.get(&format!("/api/jobs/{job_id}?wait=25")).await;
        let elapsed = started.elapsed();

        assert_eq!(status, StatusCode::OK);
        assert!(body.contains(r#""status":"running""#), "{body}");
        assert!(elapsed < Duration::from_millis(300), "took {elapsed:?}");
        harness.drop_schema().await;
    }

    #[tokio::test]
    async fn a_long_poll_that_times_out_answers_with_the_current_state() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };
        let job_id = harness.queued_job().await;

        let started = Instant::now();
        let (status, headers, body) = harness.get(&format!("/api/jobs/{job_id}?wait=1")).await;
        let elapsed = started.elapsed();

        assert_eq!(status, StatusCode::OK);
        assert!(body.contains(r#""status":"queued""#), "{body}");
        assert_eq!(
            headers.get(header::CACHE_CONTROL).unwrap(),
            HeaderValue::from_static("no-store"),
        );
        assert!(
            elapsed >= Duration::from_secs(1),
            "the wait must actually be honoured, took {elapsed:?}",
        );
        assert!(elapsed < Duration::from_secs(3), "took {elapsed:?}");
        harness.drop_schema().await;
    }

    #[tokio::test]
    async fn an_unknown_job_is_not_found_whether_or_not_it_is_waited_on() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };
        let missing = Uuid::new_v4();

        let plain = harness.get(&format!("/api/jobs/{missing}")).await;
        let started = Instant::now();
        let waited = harness.get(&format!("/api/jobs/{missing}?wait=25")).await;
        let elapsed = started.elapsed();

        assert_eq!(plain.0, StatusCode::NOT_FOUND);
        assert_eq!(waited.0, StatusCode::NOT_FOUND);
        assert_eq!(waited.2, plain.2);
        assert!(
            elapsed < Duration::from_millis(300),
            "waiting on a job that does not exist must not block, took {elapsed:?}",
        );
        harness.drop_schema().await;
    }
}
