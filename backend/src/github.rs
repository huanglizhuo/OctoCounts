use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use chrono::{DateTime, Utc};
use futures::TryStreamExt;
use moka::{future::Cache, policy::EvictionPolicy};
use reqwest::{header, Client, StatusCode};
use serde::Deserialize;
use thiserror::Error;
use tokio_util::{
    io::{StreamReader, SyncIoBridge},
    sync::CancellationToken,
};
use url::Url;

use crate::models::{RepoRef, RepositoryProvider};

/// How long a resolved `ref -> commit sha` mapping stays trustworthy.
///
/// Branch refs move. Without an expiry the entry for `main` is pinned to the
/// first commit we ever saw, so every later request replays a stale report and
/// only `force_refresh` can break the loop. Tags and commit shas are immutable,
/// but they are keyed the same way and re-resolving them is one cheap API call,
/// so a single short TTL covers both. 60s keeps the burst-protection value of
/// the cache (a page that fires several requests still resolves once) while
/// bounding staleness to something a user would not notice.
const REF_CACHE_TTL: Duration = Duration::from_secs(60);
const REF_CACHE_CAPACITY: u64 = 10_000;

const GRAPHQL_ENDPOINT: &str = "https://api.github.com/graphql";

/// One request for everything REST needs two for: visibility, the default
/// branch, and the commit the requested ref points at. The `url` field rides
/// along as the API's canonical spelling of the repository, which
/// [`resolve_github_ref`] uses to adopt canonical owner/repo casing.
///
/// `object(expression:)` resolves the same grammar as
/// `GET /repos/{o}/{r}/commits/{ref}` — branch, tag or raw sha — and GitHub
/// peels annotated tags to their commit before returning, so `torvalds/linux`
/// at `v6.6` yields the same sha through both paths. It is skipped entirely
/// when no ref was requested, because the default branch's target is already in
/// hand.
const REF_QUERY: &str = "\
query($owner:String!,$name:String!,$expression:String!,$hasRef:Boolean!){\
repository(owner:$owner,name:$name){\
isPrivate url stargazerCount \
defaultBranchRef{name target{oid}} \
object(expression:$expression)@include(if:$hasRef){__typename oid}}}";

#[derive(Debug, Error)]
pub enum GitHubError {
    #[error("only public github.com repository URLs are supported")]
    InvalidUrl,
    #[error("repository was not found or is not public")]
    NotFound,
    #[error("private repositories are not supported")]
    PrivateRepo,
    #[error("GitHub API rate limit was reached")]
    RateLimited,
    #[error("repository archive is too large")]
    TooLarge,
    #[error("requested ref was not found")]
    RefNotFound,
    /// The supplied token was rejected by GitHub's stargazers endpoint —
    /// either it belongs to someone who isn't an owner/collaborator on the
    /// repo, or (more often in practice) it lacks the `contents: write`
    /// permission GitHub uses as its collaborator check, even though this
    /// flow never writes anything.
    #[error("this token does not have write access to the repository, which GitHub requires to verify collaborator access")]
    NotCollaborator,
    /// GitHub/GitLab itself is failing (5xx or timeouts that survive retries).
    /// Distinct from [`GitHubError::Request`] so clients can tell an upstream
    /// outage apart from a bug in this service.
    #[error("the repository host is currently unavailable; please try again later")]
    UpstreamUnavailable,
    #[error("GitHub request failed")]
    Request(#[from] reqwest::Error),
}

/// Backoff schedule for upstream GETs. Short by design: this rides out
/// transient 5xx blips without stretching an analysis minutes past the
/// client's patience. Exhausting the schedule turns 5xx/timeout into
/// [`GitHubError::UpstreamUnavailable`] instead of a misleading not-found.
const UPSTREAM_RETRY_DELAYS: [Duration; 2] =
    [Duration::from_millis(500), Duration::from_millis(1500)];

/// Longest we will park a request waiting for an upstream rate limit to
/// lift. Beyond this the response is handed back and the caller reports a
/// rate limit rather than holding a connection open for minutes.
const RATE_LIMIT_SLEEP_CAP: Duration = Duration::from_secs(60);

/// How many header-directed rate-limit waits one request may take before it
/// gives up and surfaces the rate limit to the caller.
const MAX_RATE_LIMIT_SLEEPS: usize = 2;

/// GitHub's page size cap for the stargazers endpoint.
const STARGAZERS_PER_PAGE: u64 = 100;
/// Caps real star-history backfill (Phase 2) at this many upstream requests
/// regardless of how popular the repo is — same bound the old, now-restricted
/// sampling used.
const STARGAZERS_MAX_SAMPLES: u64 = 30;

/// How long reqwest keeps an idle connection (its default). codeload keeps one
/// longer than that: still open after 85 s, closed by 120 s.
const POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(90);

#[derive(Clone)]
pub struct GitHubClient {
    client: Client,
    /// Long-timeout twin of `client` for archive downloads, where a multi-
    /// hundred-megabyte body legitimately outruns a JSON call's budget.
    archive_client: Client,
    /// Like `archive_client`, without the token: git's smart HTTP is not the API.
    git_client: Client,
    /// When [`Self::warm_archive_connection`] last sent anything.
    warmed_at: Arc<Mutex<Option<Instant>>>,
    ref_cache: Cache<(String, Option<String>), RepoRef>,
    stars_cache: Cache<(RepositoryProvider, String, String), Option<u64>>,
    /// A repo's creation date never changes, so this can live far longer than
    /// `stars_cache` — it only exists to avoid re-fetching it on every repeat
    /// SLOC-backfill trigger for the same repo within a process lifetime.
    created_at_cache: Cache<(RepositoryProvider, String, String), Option<DateTime<Utc>>>,
    /// GitHub's GraphQL API rejects unauthenticated requests outright, and
    /// `GITHUB_TOKEN` is optional in this deployment, so the fast path is only
    /// attempted when there is a token to attempt it with.
    has_token: bool,
    /// Every 429 seen from an upstream, across retries. Cheap observability
    /// for `/internal/stats`; shared through `Arc` so clones of this client
    /// (one per coordinator) report one number.
    rate_limited_429: Arc<AtomicU64>,
}

/// One row from `GET .../stargazers` under the `application/vnd.github.star+json`
/// media type — the plain `application/vnd.github+json` shape omits `starred_at`.
#[derive(Debug, Deserialize)]
struct StarredEntry {
    starred_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
struct RepoResponse {
    default_branch: String,
    /// `"{owner}/{repo}"` in the casing GitHub considers canonical. After a
    /// redirect (wrong-cased request, renamed or transferred repository) this is
    /// the *post-redirect* spelling, which is what lets [`resolve_github_ref`]
    /// file the report under canonical casing without trusting the request URL.
    #[serde(default)]
    full_name: Option<String>,
    private: bool,
    #[serde(default)]
    stargazers_count: Option<u64>,
    #[serde(default)]
    created_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Deserialize)]
struct CommitResponse {
    sha: String,
}

fn resolved_commit_sha(body: &str) -> Result<String, GitHubError> {
    // Accept a JSON representation too if an intermediary serves the
    // endpoint's default media type.
    let body = body.trim();
    let sha = if body.starts_with('{') {
        serde_json::from_str::<CommitResponse>(body)
            .map_err(|_| GitHubError::UpstreamUnavailable)?
            .sha
    } else {
        body.to_owned()
    };
    if matches!(sha.len(), 40 | 64) && sha.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(sha)
    } else {
        Err(GitHubError::UpstreamUnavailable)
    }
}

#[derive(Debug, Deserialize)]
struct GitLabProjectResponse {
    id: u64,
    path_with_namespace: String,
    default_branch: String,
    web_url: String,
    visibility: String,
    #[serde(default)]
    star_count: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct GitLabCommitResponse {
    id: String,
}

#[derive(Debug, Deserialize)]
struct GraphQlResponse {
    #[serde(default)]
    data: Option<GraphQlData>,
    #[serde(default)]
    errors: Vec<GraphQlError>,
}

#[derive(Debug, Deserialize)]
struct GraphQlData {
    #[serde(default)]
    repository: Option<GraphQlRepository>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphQlRepository {
    is_private: bool,
    url: String,
    #[serde(default)]
    stargazer_count: Option<u64>,
    #[serde(default)]
    default_branch_ref: Option<GraphQlRef>,
    /// Absent when `hasRef` was false, null when the expression resolved to
    /// nothing.
    #[serde(default)]
    object: Option<GraphQlObject>,
}

#[derive(Debug, Deserialize)]
struct GraphQlRef {
    name: String,
    #[serde(default)]
    target: Option<GraphQlOid>,
}

#[derive(Debug, Deserialize)]
struct GraphQlOid {
    oid: String,
}

#[derive(Debug, Deserialize)]
struct GraphQlObject {
    #[serde(rename = "__typename")]
    typename: String,
    oid: String,
}

#[derive(Debug, Deserialize)]
struct GraphQlError {
    #[serde(rename = "type", default)]
    error_type: Option<String>,
}

/// What a GraphQL response told us.
///
/// The third arm is the important one: GraphQL is an optimisation, not a
/// replacement. Anything this code does not positively recognise — an
/// unexpected object type, an error class it has no mapping for, a 500 — defers
/// to the REST path rather than guessing, so a change on GitHub's side degrades
/// to the old latency instead of to a wrong answer.
#[derive(Debug, PartialEq, Eq)]
enum GraphQlOutcome {
    Resolved {
        default_head: bool,
        /// The repository URL exactly as GitHub's API reported it — the
        /// canonical spelling of the same repository, used only to adopt
        /// canonical *casing* for the requested owner/repo. Never persisted
        /// verbatim: a renamed repo (queried under its old name) would drag the
        /// new spelling into a report filed under the old one.
        canonical_url: String,
        ref_name: String,
        stars: Option<u64>,
        commit_sha: String,
    },
    Failed(GraphQlFailure),
    Unusable,
}

/// The subset of [`GitHubError`] a GraphQL response can decide on its own.
/// Separate because `GitHubError` is not `PartialEq` (it wraps `reqwest::Error`)
/// and these outcomes need to be asserted on directly.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum GraphQlFailure {
    NotFound,
    PrivateRepo,
    RateLimited,
    RefNotFound,
}

impl From<GraphQlFailure> for GitHubError {
    fn from(failure: GraphQlFailure) -> Self {
        match failure {
            GraphQlFailure::NotFound => GitHubError::NotFound,
            GraphQlFailure::PrivateRepo => GitHubError::PrivateRepo,
            GraphQlFailure::RateLimited => GitHubError::RateLimited,
            GraphQlFailure::RefNotFound => GitHubError::RefNotFound,
        }
    }
}

/// Turns a GraphQL body into an outcome. Pure, so the mapping is testable
/// without a network.
fn interpret_graphql(response: GraphQlResponse, requested_ref: Option<&str>) -> GraphQlOutcome {
    let Some(repository) = response.data.and_then(|data| data.repository) else {
        return classify_graphql_errors(&response.errors);
    };

    if repository.is_private {
        return GraphQlOutcome::Failed(GraphQlFailure::PrivateRepo);
    }

    match requested_ref {
        Some(ref_name) => {
            let Some(object) = repository.object else {
                return GraphQlOutcome::Failed(GraphQlFailure::RefNotFound);
            };
            // GitHub resolves annotated tags to their commit, so anything else
            // is a shape this code has not seen; let REST answer it.
            if object.typename != "Commit" {
                return GraphQlOutcome::Unusable;
            }
            GraphQlOutcome::Resolved {
                default_head: repository.default_branch_ref.as_ref().is_some_and(|b| {
                    b.name == ref_name && b.target.as_ref().is_some_and(|t| t.oid == object.oid)
                }),
                canonical_url: repository.url,
                ref_name: ref_name.to_string(),
                stars: repository.stargazer_count,
                commit_sha: object.oid,
            }
        }
        None => {
            // An empty repository has no default branch; REST answers that with
            // a 404 from the commits endpoint, which maps to the same error.
            let Some(target) = repository
                .default_branch_ref
                .as_ref()
                .and_then(|branch| branch.target.as_ref())
            else {
                return GraphQlOutcome::Failed(GraphQlFailure::RefNotFound);
            };
            GraphQlOutcome::Resolved {
                default_head: true,
                canonical_url: repository.url.clone(),
                ref_name: repository
                    .default_branch_ref
                    .as_ref()
                    .map(|branch| branch.name.clone())
                    .unwrap_or_default(),
                stars: repository.stargazer_count,
                commit_sha: target.oid.clone(),
            }
        }
    }
}

fn classify_graphql_errors(errors: &[GraphQlError]) -> GraphQlOutcome {
    let has = |wanted: &str| {
        errors
            .iter()
            .any(|error| error.error_type.as_deref() == Some(wanted))
    };
    if has("RATE_LIMITED") {
        GraphQlOutcome::Failed(GraphQlFailure::RateLimited)
    } else if has("NOT_FOUND") {
        // Also what a private repository the token cannot see looks like —
        // exactly as REST reports it.
        GraphQlOutcome::Failed(GraphQlFailure::NotFound)
    } else {
        GraphQlOutcome::Unusable
    }
}

/// How long a 429 (or rate-limiting 403) response says to wait, taken from
/// `retry-after` (seconds) or, failing that, `x-ratelimit-reset` (epoch
/// seconds). `None` when the response carries neither, leaving the fixed
/// backoff schedule in charge.
fn rate_limit_wait(response: &reqwest::Response) -> Option<Duration> {
    let retry_after = response
        .headers()
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok());
    if let Some(seconds) = retry_after {
        return Some(Duration::from_secs(seconds));
    }
    let reset_epoch = response
        .headers()
        .get("x-ratelimit-reset")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<i64>().ok())?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs() as i64;
    Some(Duration::from_secs((reset_epoch - now).max(0) as u64))
}

#[derive(Debug, Clone)]
struct RepoTarget {
    provider: RepositoryProvider,
    owner: String,
    repo: String,
    path: String,
}

/// Decides how a resolved repository is filed, from the API's own spelling of
/// it.
///
/// When the API object is the same repository the user asked for — a
/// case-insensitive match on both parts — the API's casing is adopted
/// (`huanglizhuo/octocounts` → the API reports `huanglizhuo/OctoCounts`;
/// GitHub answers a wrong-cased slug directly, with canonical spelling in
/// `full_name`). Casing-only differences are adoption, not a rename.
///
/// Anything else — a rename or transfer, where the canonical spelling differs
/// by more than case (`huanglizhuo/OctoPoint`, renamed to `OctoCounts`;
/// `facebook/react`, whose repository now answers as `react/react`) — files
/// under the API's current spelling and reports the requested slug back as
/// `renamed_from`, so the caller folds the old slug's stored rows into the new
/// key (`Store::follow_repo_rename`) instead of accumulating a second,
/// history-less page under the new name while the old one silently rots.
/// Filing under the *requested* slug — the pre-rename-follow behavior — is
/// exactly what split `facebook/react` from `react/react` in production.
///
/// `api_identity` is whatever spelling the API handed back: REST's `full_name`
/// (`"facebook/react"`) or GraphQL's `url`
/// (`"https://github.com/facebook/react"`). Unparseable input keeps the
/// requested identity rather than guessing.
fn canonical_filing(owner: &str, repo: &str, api_identity: &str) -> RepoFiling {
    let mut segments = api_identity.rsplit('/').filter(|s| !s.is_empty());
    let (Some(api_repo), Some(api_owner)) = (segments.next(), segments.next()) else {
        return RepoFiling::requested(owner, repo);
    };
    let api_owner = api_owner.to_string();
    let api_repo = api_repo.to_string();
    if api_owner.eq_ignore_ascii_case(owner) && api_repo.eq_ignore_ascii_case(repo) {
        RepoFiling {
            owner: api_owner,
            repo: api_repo,
            renamed_from: None,
        }
    } else {
        RepoFiling {
            owner: api_owner,
            repo: api_repo,
            renamed_from: Some((owner.to_string(), repo.to_string())),
        }
    }
}

/// The identity a resolved repository is filed under, plus the requested slug
/// when that identity required a rename hop. See [`canonical_filing`].
#[derive(Debug, Clone, PartialEq, Eq)]
struct RepoFiling {
    owner: String,
    repo: String,
    renamed_from: Option<(String, String)>,
}

impl RepoFiling {
    fn requested(owner: &str, repo: &str) -> Self {
        Self {
            owner: owner.to_string(),
            repo: repo.to_string(),
            renamed_from: None,
        }
    }
}

/// The repository URL as derived from the identity the report is filed under.
///
/// The API's own `html_url` is deliberately not used: for a repository queried
/// under a pre-rename name it carries the *new* spelling while the report's
/// owner/repo (and therefore its page path) keep the requested one — the exact
/// mismatch that once published `https://github.com/react/react` as the
/// `codeRepository` of the `/github/facebook/react` page. GitHub redirects the
/// old spelling to the new repository, so a derived URL always lands the user
/// on the right place while agreeing with the page's identity.
fn github_html_url(owner: &str, repo: &str) -> String {
    format!("https://github.com/{owner}/{repo}")
}

fn build_ref_cache(ttl: Duration) -> Cache<(String, Option<String>), RepoRef> {
    Cache::builder()
        .max_capacity(REF_CACHE_CAPACITY)
        .time_to_live(ttl)
        .eviction_policy(EvictionPolicy::lru())
        .build()
}

/// Star counts drift continuously, so the refresh cache is short; failures
/// (None) are cached too, so an unreachable API does not become a request
/// amplifier.
/// A definitive "no such repository": cached like a hit, so a stream of
/// made-up names cannot spend one API call each. Rate limits and outages are
/// not, since the next request may well succeed.
fn is_missing_repo(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::NOT_FOUND | StatusCode::GONE | StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS
    )
}

fn build_stars_cache() -> Cache<(RepositoryProvider, String, String), Option<u64>> {
    Cache::builder()
        .max_capacity(REF_CACHE_CAPACITY)
        .time_to_live(Duration::from_secs(600))
        .eviction_policy(EvictionPolicy::lru())
        .build()
}

fn build_created_at_cache() -> Cache<(RepositoryProvider, String, String), Option<DateTime<Utc>>> {
    Cache::builder()
        .max_capacity(REF_CACHE_CAPACITY)
        .time_to_live(Duration::from_secs(3600))
        .eviction_policy(EvictionPolicy::lru())
        .build()
}

impl GitHubClient {
    pub fn new() -> anyhow::Result<Self> {
        Self::with_token(std::env::var("GITHUB_TOKEN").ok())
    }

    /// Explicit-token constructor so tests can build both a tokened and an
    /// untokened client without racing on the process environment.
    fn with_token(token: Option<String>) -> anyhow::Result<Self> {
        let mut headers = header::HeaderMap::new();
        headers.insert(
            header::USER_AGENT,
            header::HeaderValue::from_static("octocount-service/0.1"),
        );
        headers.insert(
            header::ACCEPT,
            header::HeaderValue::from_static("application/vnd.github+json"),
        );

        let token = token.filter(|token| !token.trim().is_empty());
        let has_token = token.is_some();
        if let Some(token) = token {
            let value = format!("Bearer {token}");
            headers.insert(
                header::AUTHORIZATION,
                header::HeaderValue::from_str(&value)?,
            );
        }

        Ok(Self {
            // JSON-sized calls: connect budget plus an overall budget well
            // above a normal API round trip but short enough that a wedged
            // upstream fails fast instead of pinning a worker.
            client: Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(30))
                .default_headers(headers.clone())
                .build()?,
            // The archive path streams bodies that can run to hundreds of
            // megabytes, so it gets a much longer overall budget — bounded,
            // but generous enough that a slow link on a large repo is not
            // cut off mid-download.
            archive_client: Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(600))
                .default_headers(headers)
                .build()?,
            git_client: Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(600))
                // A stalled response must fail early; a slow one may go on.
                .read_timeout(Duration::from_secs(15))
                .user_agent("octocount-service/0.1")
                .build()?,
            warmed_at: Arc::default(),
            ref_cache: build_ref_cache(REF_CACHE_TTL),
            stars_cache: build_stars_cache(),
            created_at_cache: build_created_at_cache(),
            has_token,
            rate_limited_429: Arc::new(AtomicU64::new(0)),
        })
    }

    /// How many 429 responses have been seen from upstream hosts so far.
    pub fn rate_limited_429_count(&self) -> u64 {
        self.rate_limited_429.load(Ordering::Relaxed)
    }

    /// GET with retries on transient upstream failures (5xx, connect and
    /// timeout errors). Non-retryable transport errors stay
    /// [`GitHubError::Request`]; everything retryable that survives the
    /// schedule becomes [`GitHubError::UpstreamUnavailable`].
    ///
    /// The retry engine is shared by JSON calls and the archive stream: only
    /// the request/response handshake is retried. Once a 200 body starts
    /// streaming it is never restarted — a mid-stream failure surfaces as a
    /// read error on the consumer side instead.
    async fn get_with_retry(
        &self,
        url: &str,
        long_running: bool,
    ) -> Result<reqwest::Response, GitHubError> {
        let client = if long_running {
            &self.archive_client
        } else {
            &self.client
        };
        self.send_get_with_retry(|| client.get(url), None).await
    }

    async fn send_get_with_retry(
        &self,
        request: impl Fn() -> reqwest::RequestBuilder,
        // An attempt silent this long is given up without another one here;
        // the caller decides whether to ask again.
        headers_within: Option<Duration>,
    ) -> Result<reqwest::Response, GitHubError> {
        let mut delays = UPSTREAM_RETRY_DELAYS.iter();
        // A 429 is retried (during incidents codeload sheds load
        // nondeterministically, so the next attempt often passes), but if the
        // limit holds the response is returned untouched so callers classify
        // it as rate limiting rather than an outage. When the response says
        // how long the limit lasts, that — not the fixed backoff schedule —
        // decides the wait.
        let mut last_rate_limited: Option<reqwest::Response> = None;
        let mut rate_limit_sleeps = 0;
        loop {
            let sent = request().send();
            let sent = match headers_within {
                Some(limit) => tokio::time::timeout(limit, sent)
                    .await
                    .map_err(|_| GitHubError::UpstreamUnavailable)?,
                None => sent.await,
            };
            match sent {
                Ok(response) => {
                    let status = response.status();
                    if status.is_server_error() {
                        tracing::warn!(%status, "upstream 5xx; retrying");
                    } else if status == StatusCode::TOO_MANY_REQUESTS {
                        self.rate_limited_429.fetch_add(1, Ordering::Relaxed);
                        tracing::warn!(%status, "upstream rate limited; retrying");
                        match rate_limit_wait(&response) {
                            // The limit lifts later than we are willing to
                            // wait: hand the 429 back for the caller to
                            // classify instead of parking the request.
                            Some(wait) if wait > RATE_LIMIT_SLEEP_CAP => {
                                tracing::warn!(?wait, "upstream rate limit outlives the wait cap");
                                return Ok(response);
                            }
                            Some(wait) => {
                                if rate_limit_sleeps >= MAX_RATE_LIMIT_SLEEPS {
                                    return Ok(response);
                                }
                                rate_limit_sleeps += 1;
                                tracing::warn!(?wait, "sleeping for upstream rate limit");
                                tokio::time::sleep(wait).await;
                                continue;
                            }
                            // No advisory headers: fall back to the fixed
                            // backoff schedule like a 5xx.
                            None => last_rate_limited = Some(response),
                        }
                    } else {
                        return Ok(response);
                    }
                }
                Err(error) => {
                    if error.is_timeout() || error.is_connect() {
                        tracing::warn!(%error, "upstream request failed; retrying");
                    } else {
                        return Err(GitHubError::Request(error));
                    }
                }
            };
            match delays.next() {
                Some(delay) => tokio::time::sleep(*delay).await,
                None => match last_rate_limited {
                    Some(response) => return Ok(response),
                    None => return Err(GitHubError::UpstreamUnavailable),
                },
            }
        }
    }

    /// Current star count for a repository, cached briefly so share-card
    /// refreshes do not hammer the GitHub API. `None` means unknown (missing
    /// field, rate limit, or transport failure) — never zero.
    pub async fn repo_stars(
        &self,
        provider: &RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> Option<u64> {
        let cache_key = (
            *provider,
            owner.to_ascii_lowercase(),
            repo.to_ascii_lowercase(),
        );
        if let Some(cached) = self.stars_cache.get(&cache_key).await {
            return cached;
        }

        let stars = match provider {
            RepositoryProvider::GitHub => {
                let url = format!(
                    "https://api.github.com/repos/{}/{}",
                    urlencoding::encode(owner),
                    urlencoding::encode(repo)
                );
                let response = self.get_with_retry(&url, false).await.ok()?;
                if !matches!(response.status(), StatusCode::OK) {
                    if is_missing_repo(response.status()) {
                        self.stars_cache.insert(cache_key, None).await;
                    }
                    return None;
                }
                response.json::<RepoResponse>().await.ok()?.stargazers_count
            }
            RepositoryProvider::GitLab => {
                let full_path = format!("{owner}/{repo}");
                let path = urlencoding::encode(&full_path);
                let url = format!("https://gitlab.com/api/v4/projects/{path}");
                let response = self.get_with_retry(&url, false).await.ok()?;
                if !matches!(response.status(), StatusCode::OK) {
                    if is_missing_repo(response.status()) {
                        self.stars_cache.insert(cache_key, None).await;
                    }
                    return None;
                }
                response
                    .json::<GitLabProjectResponse>()
                    .await
                    .ok()?
                    .star_count
            }
        };

        self.stars_cache.insert(cache_key, stars).await;
        stars
    }

    /// A repo's creation date — the natural start of the window sampled for
    /// SLOC history backfill. GitHub-only: GitLab support is deferred, same
    /// as the rest of the history feature.
    pub async fn repo_created_at(
        &self,
        provider: &RepositoryProvider,
        owner: &str,
        repo: &str,
    ) -> Option<DateTime<Utc>> {
        if !matches!(provider, RepositoryProvider::GitHub) {
            return None;
        }
        let cache_key = (
            *provider,
            owner.to_ascii_lowercase(),
            repo.to_ascii_lowercase(),
        );
        if let Some(cached) = self.created_at_cache.get(&cache_key).await {
            return cached;
        }
        let url = format!(
            "https://api.github.com/repos/{}/{}",
            urlencoding::encode(owner),
            urlencoding::encode(repo)
        );
        let created_at = async {
            let response = self.get_with_retry(&url, false).await.ok()?;
            if !matches!(response.status(), StatusCode::OK) {
                return None;
            }
            response.json::<RepoResponse>().await.ok()?.created_at
        }
        .await;
        self.created_at_cache.insert(cache_key, created_at).await;
        created_at
    }

    /// The most recent commit on the default branch at or before `until` —
    /// the historical "what did the repo look like on this date" anchor a
    /// SLOC backfill sample analyzes. Unlike star history, this has no access
    /// restriction: commit history for a public repo is always public.
    pub async fn resolve_commit_before(
        &self,
        owner: &str,
        repo: &str,
        until: DateTime<Utc>,
    ) -> Option<String> {
        let url = format!(
            "https://api.github.com/repos/{}/{}/commits?until={}&per_page=1",
            urlencoding::encode(owner),
            urlencoding::encode(repo),
            urlencoding::encode(&until.to_rfc3339()),
        );
        let response = self.get_with_retry(&url, false).await.ok()?;
        if !matches!(response.status(), StatusCode::OK) {
            return None;
        }
        let commits = response.json::<Vec<CommitResponse>>().await.ok()?;
        commits.into_iter().next().map(|commit| commit.sha)
    }

    /// Resolves every sample date of a SLOC backfill in one GraphQL request
    /// (one aliased `history(first: 1, until:)` field per date) instead of one
    /// REST call each, cutting the backfill's GitHub API footprint from N
    /// calls to 1 when a token is configured. Falls back to the per-date REST
    /// path — never worse than today's behavior — on any transport failure,
    /// unexpected shape, or missing token (GraphQL requires authentication).
    /// `None` entries mean "no commit at or before that date", same contract
    /// as [`Self::resolve_commit_before`].
    pub async fn resolve_commits_before(
        &self,
        owner: &str,
        repo: &str,
        untils: &[DateTime<Utc>],
    ) -> Vec<Option<String>> {
        if !untils.is_empty() && self.has_token {
            if let Some(resolved) = self
                .resolve_commits_before_graphql(owner, repo, untils)
                .await
            {
                if resolved.len() == untils.len() {
                    return resolved;
                }
            }
        }
        let rest = self.resolve_commits_before_rest(owner, repo, untils).await;
        rest
    }

    /// The unauthenticated / fallback half of [`Self::resolve_commits_before`]:
    /// one REST call per date, sequentially. Passes the raw owner/repo through
    /// — `resolve_commit_before` does its own percent-encoding.
    async fn resolve_commits_before_rest(
        &self,
        owner: &str,
        repo: &str,
        untils: &[DateTime<Utc>],
    ) -> Vec<Option<String>> {
        let mut resolved = Vec::with_capacity(untils.len());
        for until in untils {
            resolved.push(self.resolve_commit_before(owner, repo, *until).await);
        }
        resolved
    }

    /// The GraphQL half of [`Self::resolve_commits_before`]. Returns `None`
    /// whenever the response is not positively the expected shape, so the
    /// caller retries over REST rather than trusting a partial answer.
    async fn resolve_commits_before_graphql(
        &self,
        owner: &str,
        repo: &str,
        untils: &[DateTime<Utc>],
    ) -> Option<Vec<Option<String>>> {
        let mut variables = serde_json::json!({"owner": owner, "name": repo});
        let mut fields = String::new();
        for (index, until) in untils.iter().enumerate() {
            variables[format!("t{index}")] = serde_json::json!(until.to_rfc3339());
            fields.push_str(&format!(
                "a{index}: history(first: 1, until: $t{index}) {{ nodes {{ oid }} }} "
            ));
        }
        let declarations = (0..untils.len())
            .map(|index| format!("$t{index}: GitTimestamp!"))
            .collect::<Vec<_>>()
            .join(", ");
        let query = format!(
            "query($owner: String!, $name: String!, {declarations}) {{ \
                repository(owner: $owner, name: $name) {{ \
                    defaultBranchRef {{ target {{ ... on Commit {{ {fields} }} }} }} \
                }} \
            }}"
        );

        let response = self
            .client
            .post(GRAPHQL_ENDPOINT)
            .json(&serde_json::json!({"query": query, "variables": variables}))
            .send()
            .await
            .ok()?;
        if response.status() != StatusCode::OK {
            return None;
        }
        let payload: serde_json::Value = response.json().await.ok()?;
        let target = &payload["data"]["repository"]["defaultBranchRef"]["target"];
        if target.is_null() {
            return None;
        }
        Some(
            (0..untils.len())
                .map(|index| {
                    // The aliased `aN: history(...)` field IS the connection
                    // object — the alias replaces the whole selection, so
                    // there is no "history" key to index through.
                    target[format!("a{index}")]["nodes"][0]["oid"]
                        .as_str()
                        .map(str::to_string)
                })
                .collect(),
        )
    }

    /// Age-tiered sample dates for the SLOC history backfill (see
    /// `research/sloc-history-adaptive-sampling-design-2026-09-25.md`):
    /// recent history is sampled daily, older history progressively coarser,
    /// so the number of downstream analysis jobs stays flat as a repo ages
    /// while the region users actually hover over keeps its detail. Always
    /// includes both endpoints. When the tiered schedule exceeds
    /// `max_samples`, the coarse (older) tiers are thinned first — only a
    /// budget too small for even the daily window thins the recent tier.
    pub fn sample_dates_tiered(
        start: DateTime<Utc>,
        end: DateTime<Utc>,
        max_samples: u64,
    ) -> Vec<DateTime<Utc>> {
        if end <= start || max_samples <= 1 {
            return vec![end];
        }
        let (mut recent_multiplier, mut old_multiplier) = (1u64, 1u64);
        loop {
            let dates =
                Self::build_tiered_sample_dates(start, end, recent_multiplier, old_multiplier);
            if dates.len() <= max_samples as usize {
                return dates;
            }
            // Bound the loop for absurdly small budgets over absurdly long
            // spans; the caller still gets a usable (if coarse) schedule.
            if old_multiplier <= (1 << 20) {
                old_multiplier *= 2;
            } else if recent_multiplier <= (1 << 20) {
                recent_multiplier *= 2;
            } else {
                return dates;
            }
        }
    }

    /// The per-age-tier (exclusive upper bound in days, step in days) sampling
    /// ladder behind [`Self::sample_dates_tiered`]. Recent first: the
    /// last two weeks daily, the last quarter every other day, the last year
    /// weekly, the last three years biweekly, anything older roughly quarterly.
    const SLOC_SAMPLE_TIERS: [(i64, i64); 5] =
        [(14, 1), (90, 2), (365, 7), (3 * 365, 14), (i64::MAX, 91)];

    fn tier_step_days(age_days: i64, multiplier: u64) -> i64 {
        let base = Self::SLOC_SAMPLE_TIERS
            .iter()
            .find(|(bound, _)| age_days < *bound)
            .map(|(_, step)| *step)
            .unwrap_or(91);
        (base * multiplier as i64).max(1)
    }

    /// One candidate schedule: walk backwards from `end`, stepping by the age
    /// tier each cursor lands in, so the recent end is always the densest
    /// region. `recent_multiplier` scales only the daily tier;
    /// `old_multiplier` scales every older tier, so budget clamping thins old
    /// history first and leaves the recent window daily as long as it fits.
    fn build_tiered_sample_dates(
        start: DateTime<Utc>,
        end: DateTime<Utc>,
        recent_multiplier: u64,
        old_multiplier: u64,
    ) -> Vec<DateTime<Utc>> {
        let mut dates = vec![end];
        let mut cursor = end;
        while cursor > start {
            let age_days = (end - cursor).num_days();
            let multiplier = if age_days < Self::SLOC_SAMPLE_TIERS[0].0 {
                recent_multiplier
            } else {
                old_multiplier
            };
            let next = cursor - chrono::Duration::days(Self::tier_step_days(age_days, multiplier));
            if next <= start {
                break;
            }
            dates.push(next);
            cursor = next;
        }
        dates.push(start);
        dates.reverse();
        dates.dedup();
        dates
    }

    /// A one-off, unauthenticated-by-default client used only for a caller's
    /// own token (star history, the extension's OAuth exchange). Kept separate
    /// from `self.client` (which bakes the server's own `GITHUB_TOKEN` into its
    /// default headers) so there is never a question of whether a per-request
    /// Authorization header would compete with a baked-in default one — this
    /// client has no defaults to compete with.
    pub(crate) fn caller_token_client() -> Client {
        Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()
            .expect("building a plain reqwest client never fails")
    }

    /// Verifies that `token` has enough access to read this repo's real star
    /// history. GitHub requires the token to carry `contents: write` on the
    /// repo to pass this check — confirmed by hand against the live API —
    /// which is how it tells an owner/collaborator apart from anyone else
    /// since restricting this endpoint on 2026-06-30. That is a platform
    /// decision this service cannot request its way around with a different
    /// scope. Returns the first page of real, timestamped points on success
    /// so a caller does not have to re-fetch what verification already read.
    pub async fn verify_star_history_access(
        token: &str,
        owner: &str,
        repo: &str,
    ) -> Result<Vec<(DateTime<Utc>, u64)>, GitHubError> {
        let client = Self::caller_token_client();
        let url = format!(
            "https://api.github.com/repos/{}/{}/stargazers?per_page={STARGAZERS_PER_PAGE}&page=1",
            urlencoding::encode(owner),
            urlencoding::encode(repo),
        );
        let entries = Self::star_history_page(&client, &url, token).await?;
        Ok(entries
            .first()
            .map(|first| vec![(first.starred_at, 1)])
            .unwrap_or_default())
    }

    async fn star_history_page(
        client: &Client,
        url: &str,
        token: &str,
    ) -> Result<Vec<StarredEntry>, GitHubError> {
        let response = client
            .get(url)
            .header(header::USER_AGENT, "octocount-service/0.1")
            .header(header::ACCEPT, "application/vnd.github.star+json")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await?;

        match response.status() {
            StatusCode::OK => Ok(response.json::<Vec<StarredEntry>>().await?),
            StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => Err(GitHubError::NotCollaborator),
            StatusCode::TOO_MANY_REQUESTS => Err(GitHubError::RateLimited),
            status if status.is_server_error() => Err(GitHubError::UpstreamUnavailable),
            _ => Err(GitHubError::NotCollaborator),
        }
    }

    /// Continues the sampling `verify_star_history_access` started on page 1,
    /// walking the remaining sampled pages with the same caller token.
    /// Failed pages must leave the backfill retryable, not silently complete.
    pub async fn backfill_star_history(
        token: &str,
        owner: &str,
        repo: &str,
        current_stars: u64,
        first_page: Vec<(DateTime<Utc>, u64)>,
    ) -> Result<Vec<(DateTime<Utc>, u64)>, GitHubError> {
        if current_stars == 0 {
            return Ok(first_page);
        }
        if first_page.is_empty() {
            return Err(GitHubError::UpstreamUnavailable);
        }
        let client = Self::caller_token_client();
        let total_pages = current_stars.div_ceil(STARGAZERS_PER_PAGE).max(1);
        let remaining_pages = Self::sample_pages(total_pages, STARGAZERS_MAX_SAMPLES)
            .into_iter()
            .filter(|&page| page != 1);

        let mut points = first_page;
        for page in remaining_pages {
            let url = format!(
                "https://api.github.com/repos/{}/{}/stargazers?per_page={STARGAZERS_PER_PAGE}&page={page}",
                urlencoding::encode(owner),
                urlencoding::encode(repo),
            );
            let entries = Self::star_history_page(&client, &url, token).await?;
            let Some(first) = entries.first() else {
                return Err(GitHubError::UpstreamUnavailable);
            };
            let position = (page - 1) * STARGAZERS_PER_PAGE + 1;
            points.push((first.starred_at, position));
        }

        points.sort_by_key(|(date, _)| *date);
        Ok(points)
    }

    /// Evenly spaced page numbers from 1..=total_pages, always including the
    /// first and last page, capped at `max_samples` requests regardless of
    /// how large `total_pages` is.
    fn sample_pages(total_pages: u64, max_samples: u64) -> Vec<u64> {
        if total_pages <= max_samples {
            return (1..=total_pages).collect();
        }
        let step = total_pages as f64 / max_samples as f64;
        let mut pages: Vec<u64> = (0..max_samples)
            .map(|i| (((i as f64 * step).round() as u64) + 1).min(total_pages))
            .collect();
        pages.dedup();
        // Anchor the last sample to the final page exactly (the step above
        // can land just short of it) without exceeding max_samples requests —
        // replace, never push, so the count stays bounded.
        if let Some(last) = pages.last_mut() {
            *last = total_pages;
        }
        pages.dedup();
        pages
    }

    fn parse_repo_url(input: &str) -> Result<RepoTarget, GitHubError> {
        let mut normalized = input.trim().to_string();
        if normalized.starts_with("git@github.com:") {
            normalized = normalized.replacen("git@github.com:", "https://github.com/", 1);
        }

        let url = Url::parse(&normalized).map_err(|_| GitHubError::InvalidUrl)?;
        let host = url.host_str().ok_or(GitHubError::InvalidUrl)?;

        let segments: Vec<String> = url
            .path_segments()
            .ok_or(GitHubError::InvalidUrl)?
            .filter(|part| !part.is_empty())
            .map(|part| part.trim_end_matches(".git").to_string())
            .collect();

        if segments.len() < 2 {
            return Err(GitHubError::InvalidUrl);
        }

        match host {
            "github.com" => {
                let owner = segments[0].clone();
                let repo = segments[1].clone();
                if owner.is_empty() || repo.is_empty() {
                    return Err(GitHubError::InvalidUrl);
                }
                Ok(RepoTarget {
                    provider: RepositoryProvider::GitHub,
                    path: format!("{owner}/{repo}"),
                    owner,
                    repo,
                })
            }
            // GitLab support was removed from the public product (2026-09-08):
            // gitlab.com URLs fall through to InvalidUrl like any other host.
            _ => Err(GitHubError::InvalidUrl),
        }
    }

    /// Keeps the token (so rate limits stay generous) but disarms the GraphQL
    /// fast path, so a test can run the same resolution down both routes.
    #[cfg(test)]
    fn without_graphql(mut self) -> Self {
        self.has_token = false;
        self
    }

    pub fn parse_repo_owner_name(input: &str) -> Result<(String, String), GitHubError> {
        let target = Self::parse_repo_url(input)?;
        Ok((target.owner, target.repo))
    }

    pub async fn resolve_ref(
        &self,
        repo_url: &str,
        requested_ref: Option<String>,
        bypass_cache: bool,
    ) -> Result<RepoRef, GitHubError> {
        let target = Self::parse_repo_url(repo_url)?;
        let normalized_ref = requested_ref
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let cache_key = (
            format!(
                "{:?}:{}/{}",
                target.provider,
                target.owner.to_ascii_lowercase(),
                target.repo.to_ascii_lowercase()
            ),
            normalized_ref.clone(),
        );
        if !bypass_cache {
            if let Some(cached) = self.ref_cache.get(&cache_key).await {
                return Ok(cached);
            }
        }

        match target.provider {
            RepositoryProvider::GitHub => {
                self.resolve_github_ref(target, normalized_ref, cache_key)
                    .await
            }
            RepositoryProvider::GitLab => {
                self.resolve_gitlab_ref(target, normalized_ref, cache_key)
                    .await
            }
        }
    }

    async fn resolve_github_ref(
        &self,
        target: RepoTarget,
        requested_ref: Option<String>,
        cache_key: (String, Option<String>),
    ) -> Result<RepoRef, GitHubError> {
        let owner = target.owner;
        let repo = target.repo;
        let requested_ref = requested_ref.filter(|value| !value.trim().is_empty());

        if self.has_token {
            match self
                .resolve_github_ref_graphql(&owner, &repo, requested_ref.as_deref())
                .await
            {
                GraphQlOutcome::Resolved {
                    default_head,
                    canonical_url,
                    ref_name,
                    stars,
                    commit_sha,
                } => {
                    // The GraphQL URL carries the API's canonical spelling;
                    // adopt it when it names the same repository (casing), and
                    // follow it when the repository has been renamed (the
                    // filing then carries `renamed_from` for the caller to
                    // fold). Either way the persisted URL derives from the
                    // identity we file under.
                    let filing = canonical_filing(&owner, &repo, &canonical_url);
                    let repo_ref = RepoRef {
                        default_head,
                        provider: RepositoryProvider::GitHub,
                        html_url: github_html_url(&filing.owner, &filing.repo),
                        owner: filing.owner,
                        repo: filing.repo,
                        ref_name,
                        commit_sha,
                        stars,
                        renamed_from: filing.renamed_from,
                    };
                    self.ref_cache.insert(cache_key, repo_ref.clone()).await;
                    if repo_ref.stars.is_some() {
                        self.stars_cache
                            .insert(
                                (
                                    RepositoryProvider::GitHub,
                                    repo_ref.owner.to_ascii_lowercase(),
                                    repo_ref.repo.to_ascii_lowercase(),
                                ),
                                repo_ref.stars,
                            )
                            .await;
                    }
                    return Ok(repo_ref);
                }
                GraphQlOutcome::Failed(failure) => return Err(failure.into()),
                GraphQlOutcome::Unusable => {}
            }
        }

        // With an explicit ref, anonymous REST can look up both public
        // resources concurrently. The repository response remains authoritative
        // for visibility and canonical identity, including rename redirects.
        let (repo_body, commit_lookup) =
            tokio::try_join!(self.public_github_repository(&owner, &repo), async {
                Ok(match requested_ref.as_deref() {
                    Some(name) if !self.has_token => {
                        Some(self.resolve_commit(&owner, &repo, name).await)
                    }
                    _ => None,
                })
            })?;

        // A wrong-cased or pre-rename request gets redirected (or re-spelled)
        // to the canonical repository object; `full_name` is therefore the
        // canonical identity, from which casing is adopted and renames are
        // followed.
        let filing = match repo_body.full_name.as_deref() {
            Some(full_name) => canonical_filing(&owner, &repo, full_name),
            None => RepoFiling::requested(&owner, &repo),
        };
        let commit_lookup = commit_lookup.filter(|_| filing.renamed_from.is_none());
        let owner = filing.owner;
        let repo = filing.repo;
        let renamed_from = filing.renamed_from;

        let ref_name = requested_ref.unwrap_or_else(|| repo_body.default_branch.clone());

        let commit_sha = match commit_lookup {
            Some(result) => result?,
            None => self.resolve_commit(&owner, &repo, &ref_name).await?,
        };

        let repo_ref = RepoRef {
            default_head: ref_name == repo_body.default_branch,
            provider: RepositoryProvider::GitHub,
            html_url: github_html_url(&owner, &repo),
            owner,
            repo,
            ref_name,
            commit_sha,
            stars: repo_body.stargazers_count,
            renamed_from,
        };
        self.ref_cache.insert(cache_key, repo_ref.clone()).await;
        if repo_ref.stars.is_some() {
            self.stars_cache
                .insert(
                    (
                        repo_ref.provider,
                        repo_ref.owner.to_ascii_lowercase(),
                        repo_ref.repo.to_ascii_lowercase(),
                    ),
                    repo_ref.stars,
                )
                .await;
        }
        Ok(repo_ref)
    }

    async fn public_github_repository(
        &self,
        owner: &str,
        repo: &str,
    ) -> Result<RepoResponse, GitHubError> {
        let repo_api = format!(
            "https://api.github.com/repos/{}/{}",
            urlencoding::encode(owner),
            urlencoding::encode(repo)
        );
        let repo_response = self.get_with_retry(&repo_api, false).await?;
        match repo_response.status() {
            StatusCode::OK => {}
            StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
                return Err(GitHubError::RateLimited)
            }
            StatusCode::NOT_FOUND => return Err(GitHubError::NotFound),
            status if status.is_server_error() => return Err(GitHubError::UpstreamUnavailable),
            _ => return Err(GitHubError::NotFound),
        }
        let repo_body: RepoResponse = repo_response.json().await?;
        if repo_body.private {
            return Err(GitHubError::PrivateRepo);
        }
        Ok(repo_body)
    }

    /// Single-request ref resolution. Never returns a transport error: a GraphQL
    /// request that does not produce a definitive answer resolves to
    /// [`GraphQlOutcome::Unusable`] and the caller retries over REST, which is
    /// the path that then reports the failure.
    async fn resolve_github_ref_graphql(
        &self,
        owner: &str,
        repo: &str,
        requested_ref: Option<&str>,
    ) -> GraphQlOutcome {
        let body = serde_json::json!({
            "query": REF_QUERY,
            "variables": {
                "owner": owner,
                "name": repo,
                // GraphQL requires a value for a non-null variable even when the
                // field using it is skipped by @include.
                "expression": requested_ref.unwrap_or("HEAD"),
                "hasRef": requested_ref.is_some(),
            },
        });

        let response = match self.client.post(GRAPHQL_ENDPOINT).json(&body).send().await {
            Ok(response) => response,
            Err(error) => {
                tracing::debug!(%error, "GraphQL ref resolution failed; falling back to REST");
                return GraphQlOutcome::Unusable;
            }
        };

        match response.status() {
            StatusCode::OK => {}
            StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
                return GraphQlOutcome::Failed(GraphQlFailure::RateLimited)
            }
            // 401 from a bad or expired token, 5xx from GitHub: REST decides.
            status => {
                tracing::debug!(%status, "unexpected GraphQL status; falling back to REST");
                return GraphQlOutcome::Unusable;
            }
        }

        match response.json::<GraphQlResponse>().await {
            Ok(body) => interpret_graphql(body, requested_ref),
            Err(error) => {
                tracing::debug!(%error, "unreadable GraphQL body; falling back to REST");
                GraphQlOutcome::Unusable
            }
        }
    }

    async fn resolve_gitlab_ref(
        &self,
        target: RepoTarget,
        requested_ref: Option<String>,
        cache_key: (String, Option<String>),
    ) -> Result<RepoRef, GitHubError> {
        let encoded_path = urlencoding::encode(&target.path);
        let project_api = format!("https://gitlab.com/api/v4/projects/{encoded_path}");
        let project_response = self.get_with_retry(&project_api, false).await?;
        match project_response.status() {
            StatusCode::OK => {}
            StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
                return Err(GitHubError::RateLimited)
            }
            StatusCode::NOT_FOUND => return Err(GitHubError::NotFound),
            status if status.is_server_error() => return Err(GitHubError::UpstreamUnavailable),
            _ => return Err(GitHubError::NotFound),
        }
        let project_body: GitLabProjectResponse = project_response.json().await?;
        if project_body.visibility != "public" {
            return Err(GitHubError::PrivateRepo);
        }

        let ref_name = requested_ref
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| project_body.default_branch.clone());
        let commit_sha = self
            .resolve_gitlab_commit(project_body.id, &ref_name)
            .await?;
        let owner = project_body
            .path_with_namespace
            .rsplit_once('/')
            .map(|(owner, _)| owner.to_string())
            .unwrap_or_else(|| target.owner.clone());
        let repo_ref = RepoRef {
            default_head: ref_name == project_body.default_branch,
            provider: RepositoryProvider::GitLab,
            owner,
            repo: target.repo,
            ref_name,
            commit_sha,
            html_url: project_body.web_url,
            stars: project_body.star_count,
            // GitLab path resolution does no spelling adoption, so there is no
            // rename signal to surface either.
            renamed_from: None,
        };
        self.ref_cache.insert(cache_key, repo_ref.clone()).await;
        if repo_ref.stars.is_some() {
            self.stars_cache
                .insert(
                    (
                        repo_ref.provider,
                        repo_ref.owner.to_ascii_lowercase(),
                        repo_ref.repo.to_ascii_lowercase(),
                    ),
                    repo_ref.stars,
                )
                .await;
        }
        Ok(repo_ref)
    }

    async fn resolve_commit(
        &self,
        owner: &str,
        repo: &str,
        ref_name: &str,
    ) -> Result<String, GitHubError> {
        let url = format!(
            "https://api.github.com/repos/{}/{}/commits/{}",
            urlencoding::encode(owner),
            urlencoding::encode(repo),
            urlencoding::encode(ref_name)
        );
        // The full commit representation can carry thousands of changed files
        // and their patches. GitHub can resolve the same ref to just its SHA.
        let get = || {
            self.client
                .get(&url)
                .header(header::ACCEPT, "application/vnd.github.sha")
        };
        let response = self.send_get_with_retry(get, None).await?;
        match response.status() {
            StatusCode::OK => resolved_commit_sha(&response.text().await?),
            StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => Err(GitHubError::RateLimited),
            StatusCode::NOT_FOUND => Err(GitHubError::RefNotFound),
            status if status.is_server_error() => Err(GitHubError::UpstreamUnavailable),
            _ => Err(GitHubError::RefNotFound),
        }
    }

    async fn resolve_gitlab_commit(
        &self,
        project_id: u64,
        ref_name: &str,
    ) -> Result<String, GitHubError> {
        let encoded_ref = urlencoding::encode(ref_name);
        let url = format!(
            "https://gitlab.com/api/v4/projects/{project_id}/repository/commits/{encoded_ref}"
        );
        let response = self.get_with_retry(&url, false).await?;
        match response.status() {
            StatusCode::OK => {
                let body: GitLabCommitResponse = response.json().await?;
                Ok(body.id)
            }
            StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => Err(GitHubError::RateLimited),
            StatusCode::NOT_FOUND => Err(GitHubError::RefNotFound),
            status if status.is_server_error() => Err(GitHubError::UpstreamUnavailable),
            _ => Err(GitHubError::RefNotFound),
        }
    }

    /// Opens the repository archive as a blocking reader instead of buffering it.
    ///
    /// The returned reader must be consumed on a blocking thread
    /// (`spawn_blocking`), which is where the analyzer already does its work. It
    /// pulls from the live HTTP response, so extraction proceeds while the rest
    /// of the archive is still arriving and the process never holds more than a
    /// buffer's worth of the tarball.
    ///
    /// Only the response head is inspected here. The hard size limit is applied
    /// by the analyzer as it reads, because that is where the byte budget and
    /// the temp directory live; `max_bytes` is used solely for the free
    /// `Content-Length` early-out, which codeload usually does not offer.
    pub async fn archive_reader(
        &self,
        provider: &RepositoryProvider,
        owner: &str,
        repo: &str,
        sha: &str,
        max_bytes: u64,
        cancel: CancellationToken,
    ) -> Result<Box<dyn std::io::Read + Send>, GitHubError> {
        let url = match provider {
            RepositoryProvider::GitHub => {
                format!(
                    "https://codeload.github.com/{}/{}/tar.gz/{}",
                    urlencoding::encode(owner),
                    urlencoding::encode(repo),
                    urlencoding::encode(sha)
                )
            }
            RepositoryProvider::GitLab => {
                let path = format!("{owner}/{repo}");
                let encoded_path = urlencoding::encode(&path);
                format!("https://gitlab.com/api/v4/projects/{encoded_path}/repository/archive.tar.gz?sha={sha}")
            }
        };
        self.stream_url(url, max_bytes, cancel).await
    }

    /// Opens the codeload connection before [`Self::archive_reader`] needs it,
    /// saving the TCP and TLS handshake. It asks for no archive, returns at
    /// once, ignores failure and sends at most once per idle period.
    pub fn warm_archive_connection(&self) {
        // Unit tests must not reach real hosts.
        if !cfg!(test) {
            self.warm("https://codeload.github.com/_ping");
        }
    }

    fn warm(&self, url: &str) {
        {
            let mut last = self.warmed_at.lock().unwrap_or_else(|e| e.into_inner());
            if last.is_some_and(|at| at.elapsed() < POOL_IDLE_TIMEOUT) {
                return;
            }
            *last = Some(Instant::now());
        }
        let request = self
            .archive_client
            .head(url)
            .timeout(Duration::from_secs(10));
        tokio::spawn(request.send());
    }

    /// Answers the next [`Self::resolve_ref`] for this name without a request.
    #[cfg(test)]
    pub async fn remember_ref_for_test(&self, repo_ref: RepoRef) {
        let key = (
            format!(
                "{:?}:{}/{}",
                repo_ref.provider,
                repo_ref.owner.to_ascii_lowercase(),
                repo_ref.repo.to_ascii_lowercase()
            ),
            Some(repo_ref.ref_name.clone()),
        );
        self.ref_cache.insert(key, repo_ref).await;
    }

    /// Test access to [`Self::stream_url`], so the streaming path can be
    /// exercised against a local server rather than codeload.
    #[cfg(test)]
    pub async fn stream_url_for_test(
        &self,
        url: String,
        max_bytes: u64,
        cancel: CancellationToken,
    ) -> Result<Box<dyn std::io::Read + Send>, GitHubError> {
        self.stream_url(url, max_bytes, cancel).await
    }

    /// The transport half of [`Self::archive_reader`], split out so tests can
    /// point it at a local server without going through codeload.
    async fn stream_url(
        &self,
        url: String,
        max_bytes: u64,
        cancel: CancellationToken,
    ) -> Result<Box<dyn std::io::Read + Send>, GitHubError> {
        let response = self.get_with_retry(&url, true).await?;
        Self::blocking_body(response, max_bytes, cancel, None)
    }

    /// A git protocol v2 request, streamed back like [`Self::archive_reader`].
    /// Cancelling ends the wait for the headers (`None`) and cuts the body short,
    /// even under a blocked read. `stall` bounds the wait for the headers and
    /// each wait for more of the body.
    pub async fn upload_pack(
        &self,
        url: &str,
        body: Vec<u8>,
        max_bytes: u64,
        cancel: &CancellationToken,
        stall: Option<Duration>,
    ) -> Result<Option<Box<dyn std::io::Read + Send>>, GitHubError> {
        let post = || {
            self.git_client
                .post(url)
                .header("Git-Protocol", "version=2")
                .header(
                    header::CONTENT_TYPE,
                    "application/x-git-upload-pack-request",
                )
                .header(header::ACCEPT, "application/x-git-upload-pack-result")
                .body(body.clone())
        };
        let request = self.send_get_with_retry(post, stall);
        let Some(response) = cancel.run_until_cancelled(request).await else {
            return Ok(None);
        };
        Self::blocking_body(response?, max_bytes, cancel.clone(), stall).map(Some)
    }

    fn blocking_body(
        response: reqwest::Response,
        max_bytes: u64,
        cancel: CancellationToken,
        idle: Option<Duration>,
    ) -> Result<Box<dyn std::io::Read + Send>, GitHubError> {
        match response.status() {
            StatusCode::OK => {}
            StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
                return Err(GitHubError::RateLimited)
            }
            StatusCode::NOT_FOUND => return Err(GitHubError::NotFound),
            _ => {
                return Err(GitHubError::Request(
                    response.error_for_status().unwrap_err(),
                ))
            }
        }

        if let Some(length) = response.content_length() {
            if length > max_bytes {
                return Err(GitHubError::TooLarge);
            }
        }

        let stream = response.bytes_stream().map_err(std::io::Error::other);
        // The timer runs only while a chunk is being waited for, so a reader
        // busy writing what it got is not taken for a stalled network.
        let stream = futures::stream::unfold(Some(Box::pin(stream)), move |state| async move {
            let mut stream = state?;
            let next = futures::StreamExt::next(&mut stream);
            let next = match idle {
                Some(limit) => tokio::time::timeout(limit, next).await,
                None => Ok(next.await),
            };
            match next {
                Ok(item) => item.map(|item| (item, Some(stream))),
                Err(_) => Some((Err(std::io::ErrorKind::TimedOut.into()), None)),
            }
        });
        let stream = futures::StreamExt::take_until(stream, cancel.cancelled_owned());
        Ok(Box::new(SyncIoBridge::new(StreamReader::new(Box::pin(
            stream,
        )))))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        build_ref_cache, canonical_filing, github_html_url, interpret_graphql, GitHubClient,
        GraphQlFailure, GraphQlOutcome, RepoFiling, RepoRef, RepositoryProvider, REF_CACHE_TTL,
    };

    #[tokio::test(flavor = "multi_thread")]
    async fn a_warmed_connection_carries_the_archive_request() {
        use axum::extract::{ConnectInfo, State};
        use std::{net::SocketAddr, sync::Mutex};

        type Seen = std::sync::Arc<Mutex<Vec<(String, u16)>>>;
        async fn record(
            State(seen): State<Seen>,
            ConnectInfo(peer): ConnectInfo<SocketAddr>,
            uri: axum::http::Uri,
        ) -> &'static str {
            seen.lock().unwrap().push((uri.path().into(), peer.port()));
            "ok"
        }

        let seen = Seen::default();
        let app = axum::Router::new()
            .fallback(record)
            .with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap()
        });

        let client = GitHubClient::new().unwrap();
        client.warm(&format!("{base}/_ping"));
        client.warm(&format!("{base}/_ping"));
        while seen.lock().unwrap().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        // Time for the client to put the connection back in its pool.
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        client
            .stream_url_for_test(format!("{base}/tarball"), 1024, Default::default())
            .await
            .unwrap();

        let seen = seen.lock().unwrap();
        let paths: Vec<_> = seen.iter().map(|(path, _)| path.as_str()).collect();
        assert_eq!(paths, ["/_ping", "/tarball"], "one ping per idle period");
        assert_eq!(seen[0].1, seen[1].1, "same connection");
    }

    #[test]
    fn commit_resolution_accepts_verified_object_ids_in_either_representation() {
        for sha in ["a".repeat(40), "b".repeat(64)] {
            assert_eq!(
                super::resolved_commit_sha(&format!("{sha}\n")).unwrap(),
                sha
            );
            assert_eq!(
                super::resolved_commit_sha(&serde_json::json!({ "sha": sha }).to_string()).unwrap(),
                sha
            );
        }
        for invalid in ["", "main", "abc1234", "{}", "not a commit"] {
            assert!(super::resolved_commit_sha(invalid).is_err());
        }
    }

    #[test]
    fn sample_dates_tiered_covers_every_day_for_a_young_repo() {
        let start = "2026-01-01T00:00:00Z".parse().unwrap();
        let end = "2026-01-06T00:00:00Z".parse().unwrap(); // 5-day span, all inside the daily tier
        let dates = GitHubClient::sample_dates_tiered(start, end, 30);
        assert_eq!(dates.len(), 6);
        assert_eq!(dates.first(), Some(&start));
        assert_eq!(dates.last(), Some(&end));
        assert!(dates.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn sample_dates_tiered_stays_bounded_and_spans_first_to_last() {
        let start = "2015-01-01T00:00:00Z".parse().unwrap();
        let end = "2026-08-30T00:00:00Z".parse().unwrap(); // ~11-year span
        let dates = GitHubClient::sample_dates_tiered(start, end, 12);
        assert!(dates.len() <= 12, "got {} dates", dates.len());
        assert_eq!(dates.first(), Some(&start));
        assert_eq!(dates.last(), Some(&end));
        // Strictly increasing: no duplicate or out-of-order samples to re-fetch.
        assert!(dates.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn sample_dates_tiered_handles_a_same_day_repo() {
        let now = "2026-08-30T12:00:00Z".parse().unwrap();
        assert_eq!(GitHubClient::sample_dates_tiered(now, now, 12), vec![now]);
    }

    #[test]
    fn sample_dates_tiered_keeps_the_recent_window_daily_when_budget_allows() {
        let start = "2026-01-01T00:00:00Z".parse().unwrap();
        let end = "2026-09-01T00:00:00Z".parse().unwrap(); // ~8-month span
        let dates = GitHubClient::sample_dates_tiered(start, end, 24);
        assert!(dates.len() <= 24);
        // The daily tier must survive intact: every day of the last two weeks
        // is present, older tiers only land on the coarser every-other-day+
        // steps.
        let daily_tier: Vec<_> = dates
            .iter()
            .filter(|date| **date >= end - chrono::Duration::days(14))
            .collect();
        assert_eq!(daily_tier.len(), 15, "recent window should be daily");
        // And the step before it must be at least the every-other-day tier,
        // proving the coarse region really is coarser than the recent one.
        let old_steps: Vec<_> = dates
            .windows(2)
            .filter(|pair| pair[1] <= end - chrono::Duration::days(14))
            .map(|pair| (pair[1] - pair[0]).num_days())
            .collect();
        assert!(
            old_steps.iter().all(|step| *step >= 2),
            "older tiers should be thinned, got steps {old_steps:?}"
        );
    }

    #[test]
    fn sample_dates_tiered_thins_oldest_first_under_tight_budgets() {
        let start = "2015-01-01T00:00:00Z".parse().unwrap();
        let end = "2026-08-30T00:00:00Z".parse().unwrap();
        let dates = GitHubClient::sample_dates_tiered(start, end, 16);
        assert!(dates.len() <= 16, "got {} dates", dates.len());
        // With 16 slots the daily tier alone would eat 15, so the old region
        // gets squeezed to almost nothing — but endpoints are always kept.
        assert_eq!(dates.first(), Some(&start));
        assert_eq!(dates.last(), Some(&end));
    }

    #[test]
    fn sample_pages_covers_every_page_under_the_cap() {
        assert_eq!(GitHubClient::sample_pages(5, 30), vec![1, 2, 3, 4, 5]);
        assert_eq!(GitHubClient::sample_pages(1, 30), vec![1]);
    }

    #[tokio::test]
    async fn star_history_pages_propagate_upstream_and_decode_failures() {
        use super::GitHubError;
        use axum::{extract::Path, http::StatusCode, routing::get};
        let app = axum::Router::new().route(
            "/{case}",
            get(|Path(case): Path<String>| async move {
                match case.as_str() {
                    "limited" => (StatusCode::TOO_MANY_REQUESTS, "slow down"),
                    "unavailable" => (StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
                    "forbidden" => (StatusCode::FORBIDDEN, "forbidden"),
                    "malformed" => (StatusCode::OK, "not json"),
                    _ => (StatusCode::OK, r#"[{"starred_at":"2020-01-01T00:00:00Z"}]"#),
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = GitHubClient::caller_token_client();
        for case in ["limited", "unavailable", "forbidden", "malformed"] {
            assert!(
                GitHubClient::star_history_page(&client, &format!("{base}/{case}"), "test-token")
                    .await
                    .is_err(),
                "{case}"
            );
        }
        let entries = GitHubClient::star_history_page(&client, &format!("{base}/ok"), "test-token")
            .await
            .unwrap();
        assert_eq!(entries.len(), 1);
        assert!(matches!(
            GitHubClient::backfill_star_history("test-token", "octo", "repo", 100, vec![]).await,
            Err(GitHubError::UpstreamUnavailable)
        ));
        server.abort();
    }

    #[test]
    fn sample_pages_stays_bounded_and_spans_first_to_last() {
        let pages = GitHubClient::sample_pages(4_000, 30);
        assert!(pages.len() <= 30, "got {} pages", pages.len());
        assert_eq!(pages.first(), Some(&1));
        assert_eq!(pages.last(), Some(&4_000));
        // Strictly increasing: no duplicate or out-of-order pages to re-fetch.
        assert!(pages.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn sample_pages_handles_a_tiny_repo_with_one_page() {
        // current_stars=1 -> total_pages=1: the single-page branch, not the
        // stepped-sampling branch, must be the one that runs.
        assert_eq!(GitHubClient::sample_pages(1, 1), vec![1]);
    }
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    use axum::response::IntoResponse;

    /// Local axum server counting requests, answering 503 until `ok_after`
    /// requests have arrived, then 200. Lets `get_with_retry` be exercised
    /// end to end without GitHub or codeload.
    /// Variant of [`flaky_server`] answering 429 instead of 503, mirroring
    /// how codeload sheds load during incidents.
    async fn throttled_server(ok_after: u32) -> (String, Arc<AtomicU32>) {
        throttled_server_with_headers(ok_after, None).await
    }

    /// [`throttled_server`], optionally stamping a `retry-after` header on the
    /// 429s so the header-aware wait can be exercised.
    async fn throttled_server_with_headers(
        ok_after: u32,
        retry_after: Option<&'static str>,
    ) -> (String, Arc<AtomicU32>) {
        use axum::routing::get;
        let hits = Arc::new(AtomicU32::new(0));
        let state = hits.clone();
        let app = axum::Router::new().route(
            "/repos/x",
            get(move || {
                let seen = state.fetch_add(1, Ordering::SeqCst) + 1;
                async move {
                    if seen >= ok_after {
                        axum::Json(serde_json::json!({"stargazers_count": 42})).into_response()
                    } else {
                        let mut response = (axum::http::StatusCode::TOO_MANY_REQUESTS, "slow down")
                            .into_response();
                        if let Some(value) = retry_after {
                            response
                                .headers_mut()
                                .insert("retry-after", axum::http::HeaderValue::from_static(value));
                        }
                        response
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{addr}/repos/x"), hits)
    }

    #[tokio::test]
    async fn get_with_retry_survives_a_transient_429() {
        let (url, hits) = throttled_server(2).await; // 429, then 200
        let client = GitHubClient::with_token(None).unwrap();
        let response = client.get_with_retry(&url, false).await.unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn get_with_retry_returns_the_429_when_the_limit_holds() {
        let (url, hits) = throttled_server(u32::MAX).await; // always 429
        let client = GitHubClient::with_token(None).unwrap();
        let response = client.get_with_retry(&url, false).await.unwrap();
        assert_eq!(response.status().as_u16(), 429);
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }

    /// A `retry-after` longer than the wait cap must not park the request:
    /// the 429 comes back on the first attempt for the caller to classify.
    #[tokio::test]
    async fn a_long_retry_after_is_returned_instead_of_waited_out() {
        let (url, hits) = throttled_server_with_headers(u32::MAX, Some("120")).await;
        let client = GitHubClient::with_token(None).unwrap();
        let response = client.get_with_retry(&url, false).await.unwrap();
        assert_eq!(response.status().as_u16(), 429);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    /// A zero-second `retry-after` still retries, but only a bounded number
    /// of times before the 429 is surfaced.
    #[tokio::test]
    async fn a_zero_retry_after_is_honoured_but_bounded() {
        let (url, hits) = throttled_server_with_headers(u32::MAX, Some("0")).await;
        let client = GitHubClient::with_token(None).unwrap();
        let response = client.get_with_retry(&url, false).await.unwrap();
        assert_eq!(response.status().as_u16(), 429);
        // initial attempt + MAX_RATE_LIMIT_SLEEPS header-directed retries
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn a_short_retry_after_lets_the_retry_succeed() {
        let (url, hits) = throttled_server_with_headers(2, Some("0")).await; // 429, then 200
        let client = GitHubClient::with_token(None).unwrap();
        let response = client.get_with_retry(&url, false).await.unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    async fn flaky_server(ok_after: u32) -> (String, Arc<AtomicU32>) {
        use axum::routing::get;
        let hits = Arc::new(AtomicU32::new(0));
        let state = hits.clone();
        let app = axum::Router::new().route(
            "/repos/x",
            get(move || {
                let seen = state.fetch_add(1, Ordering::SeqCst) + 1;
                async move {
                    if seen >= ok_after {
                        axum::Json(serde_json::json!({"stargazers_count": 42})).into_response()
                    } else {
                        (axum::http::StatusCode::SERVICE_UNAVAILABLE, "down").into_response()
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{addr}/repos/x"), hits)
    }

    #[tokio::test]
    async fn get_with_retry_rides_out_transient_5xx() {
        let (url, hits) = flaky_server(3).await; // 503, 503, then 200
        let client = GitHubClient::with_token(None).unwrap();
        let response = client.get_with_retry(&url, false).await.unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn get_with_retry_reports_upstream_unavailable_after_backoff() {
        let (url, hits) = flaky_server(u32::MAX).await; // always 503
        let client = GitHubClient::with_token(None).unwrap();
        let error = client.get_with_retry(&url, false).await.unwrap_err();
        assert!(matches!(error, super::GitHubError::UpstreamUnavailable));
        // initial attempt + both backoff retries
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }

    fn sample_ref(sha: &str) -> RepoRef {
        RepoRef {
            default_head: false,
            provider: RepositoryProvider::GitHub,
            owner: "tokio-rs".to_string(),
            repo: "axum".to_string(),
            ref_name: "main".to_string(),
            commit_sha: sha.to_string(),
            html_url: "https://github.com/tokio-rs/axum".to_string(),
            stars: None,
            renamed_from: None,
        }
    }

    /// A moving branch must eventually be re-resolved without `force_refresh`,
    /// which is only true if the cache carries an expiry at all.
    #[test]
    fn ref_cache_has_a_bounded_lifetime() {
        assert!(REF_CACHE_TTL > Duration::ZERO);
        assert!(REF_CACHE_TTL <= Duration::from_secs(300));
    }

    #[tokio::test]
    async fn ref_cache_entries_expire_so_moved_branches_are_re_resolved() {
        let cache = build_ref_cache(Duration::from_millis(50));
        let key = ("https://github.com/tokio-rs/axum".to_string(), None);

        cache.insert(key.clone(), sample_ref("old")).await;
        assert_eq!(
            cache.get(&key).await.map(|value| value.commit_sha),
            Some("old".to_string())
        );

        tokio::time::sleep(Duration::from_millis(120)).await;
        cache.run_pending_tasks().await;

        assert!(
            cache.get(&key).await.is_none(),
            "expired entry was still served; the branch would stay pinned to a stale sha"
        );
    }

    // ---------------------------------------------------------------------
    // GraphQL ref resolution
    //
    // The bodies below are the shapes the live API returned while this was
    // built, trimmed to the fields the query selects. The commit shas were
    // cross-checked against `GET /repos/{o}/{r}/commits/{ref}` for a moving
    // branch, a lightweight tag, an annotated tag (torvalds/linux v6.6, where a
    // naive `object(expression:)` reading could have produced the tag object's
    // own sha instead of the commit's), a raw sha, and a renamed repository.
    // ---------------------------------------------------------------------

    fn interpret(body: &str, requested_ref: Option<&str>) -> GraphQlOutcome {
        interpret_graphql(serde_json::from_str(body).unwrap(), requested_ref)
    }

    #[test]
    fn graphql_resolves_the_default_branch_when_no_ref_is_requested() {
        let outcome = interpret(
            r#"{"data":{"repository":{
                "isPrivate":false,
                "url":"https://github.com/tokio-rs/axum",
                "defaultBranchRef":{"name":"main","target":{"oid":"a5116d6b1bcabdfd7039279e4957b4a9c0b50587"}}
            }}}"#,
            None,
        );
        assert_eq!(
            outcome,
            GraphQlOutcome::Resolved {
                default_head: true,
                canonical_url: "https://github.com/tokio-rs/axum".to_string(),
                ref_name: "main".to_string(),
                stars: None,
                commit_sha: "a5116d6b1bcabdfd7039279e4957b4a9c0b50587".to_string(),
            }
        );
    }

    /// `v6.6` is an annotated tag. GitHub peels it to the commit, which is the
    /// same sha REST reports; anything else would silently fork the report cache
    /// and point the archive download at a tag object.
    #[test]
    fn graphql_resolves_an_annotated_tag_to_its_commit() {
        let outcome = interpret(
            r#"{"data":{"repository":{
                "isPrivate":false,
                "url":"https://github.com/torvalds/linux",
                "defaultBranchRef":{"name":"master","target":{"oid":"cd78d08026c75c6681c2e5e418aad800e729d54d"}},
                "object":{"__typename":"Commit","oid":"ffc253263a1375a65fa6c9f62a893e9767fbebfa"}
            }}}"#,
            Some("v6.6"),
        );
        assert_eq!(
            outcome,
            GraphQlOutcome::Resolved {
                default_head: false,
                canonical_url: "https://github.com/torvalds/linux".to_string(),
                ref_name: "v6.6".to_string(),
                stars: None,
                commit_sha: "ffc253263a1375a65fa6c9f62a893e9767fbebfa".to_string(),
            }
        );
    }

    /// A renamed repository resolves under its old name and reports the new
    /// canonical URL. That URL only ever feeds [`canonical_filing`] — casing
    /// adoption for the same slug, rename-follow otherwise — and is never
    /// persisted as the report's `html_url`, which is derived from the identity
    /// the report is filed under.
    #[test]
    fn graphql_reports_the_canonical_url_for_a_renamed_repository() {
        let outcome = interpret(
            r#"{"data":{"repository":{
                "isPrivate":false,
                "url":"https://github.com/vuejs/core",
                "defaultBranchRef":{"name":"main","target":{"oid":"b5f8518379b77c3b62a7a9d2b52f6c76cda09bd5"}}
            }}}"#,
            None,
        );
        let GraphQlOutcome::Resolved { canonical_url, .. } = outcome else {
            panic!("expected a resolution");
        };
        assert_eq!(canonical_url, "https://github.com/vuejs/core");
    }

    /// The casing guard: a wrong-cased request adopts the API's canonical
    /// casing, whether the API spelled the identity as a `full_name`
    /// (`huanglizhuo/OctoCounts`) or a URL
    /// (`https://github.com/huanglizhuo/OctoCounts`). GitHub answers a
    /// wrong-cased slug with 200 and the canonical spelling in the body, and a
    /// casing-only difference must never be reported as a rename.
    #[test]
    fn canonical_casing_is_adopted_from_the_api_spelling() {
        for api_identity in [
            "huanglizhuo/OctoCounts",
            "https://github.com/huanglizhuo/OctoCounts",
        ] {
            assert_eq!(
                canonical_filing("HUANGLIZHUO", "octocounts", api_identity),
                RepoFiling {
                    owner: "huanglizhuo".to_string(),
                    repo: "OctoCounts".to_string(),
                    renamed_from: None,
                },
                "wrong-cased request must be re-filed under the API casing for {api_identity}"
            );
        }
        // Already-canonical requests pass through unchanged.
        assert_eq!(
            canonical_filing("huanglizhuo", "OctoCounts", "huanglizhuo/OctoCounts"),
            RepoFiling::requested("huanglizhuo", "OctoCounts"),
        );
    }

    /// The rename-follow rule. `facebook/react` is the spelling the site (and
    /// its users' links) know, but GitHub's API now answers for that repository
    /// as `react/react` — same repository, different name. The resolution files
    /// under the API's current spelling (so analysis, cache and history all
    /// land on one key) and reports the requested slug back as `renamed_from`,
    /// which is the caller's cue to fold the old slug's stored rows across.
    /// The same rule covers `huanglizhuo/OctoPoint`, whose repository was
    /// renamed to `OctoCounts` — one character, but a rename, not a casing
    /// variant.
    #[test]
    fn a_renamed_repository_files_under_the_api_spelling_and_reports_the_old_slug() {
        // (requested owner, requested repo, API spelling, expected filing)
        for (owner, repo, api_identity, filed) in [
            ("facebook", "react", "react/react", ("react", "react")),
            (
                "vuejs",
                "vue-next",
                "https://github.com/vuejs/core",
                ("vuejs", "core"),
            ),
            (
                "huanglizhuo",
                "OctoPoint",
                "huanglizhuo/OctoCounts",
                ("huanglizhuo", "OctoCounts"),
            ),
        ] {
            let filing = canonical_filing(owner, repo, api_identity);
            assert_eq!(
                (filing.owner.as_str(), filing.repo.as_str()),
                filed,
                "a rename must re-file {owner}/{repo} under the API's spelling for {api_identity}"
            );
            assert_eq!(
                filing.renamed_from,
                Some((owner.to_string(), repo.to_string())),
                "the requested slug must be reported back for {owner}/{repo} -> {api_identity}"
            );
            assert_eq!(
                github_html_url(&filing.owner, &filing.repo),
                format!("https://github.com/{}/{}", filed.0, filed.1),
                "html_url must agree with the identity the report is filed under"
            );
        }
    }

    /// Unparseable or truncated API spellings keep the requested identity
    /// rather than guessing — and never report a rename.
    #[test]
    fn canonical_filing_tolerates_unparseable_api_input() {
        assert_eq!(
            canonical_filing("tokio-rs", "axum", "axum"),
            RepoFiling::requested("tokio-rs", "axum")
        );
        assert_eq!(
            canonical_filing("tokio-rs", "axum", ""),
            RepoFiling::requested("tokio-rs", "axum")
        );
    }

    #[test]
    fn graphql_rejects_private_repositories() {
        let outcome = interpret(
            r#"{"data":{"repository":{
                "isPrivate":true,
                "url":"https://github.com/acme/secret",
                "defaultBranchRef":{"name":"main","target":{"oid":"aaaa"}}
            }}}"#,
            None,
        );
        assert_eq!(outcome, GraphQlOutcome::Failed(GraphQlFailure::PrivateRepo));
    }

    #[test]
    fn graphql_maps_a_missing_repository_to_not_found() {
        let outcome = interpret(
            r#"{"data":{"repository":null},"errors":[{"type":"NOT_FOUND","message":"Could not resolve to a Repository"}]}"#,
            None,
        );
        assert_eq!(outcome, GraphQlOutcome::Failed(GraphQlFailure::NotFound));
    }

    #[test]
    fn graphql_maps_rate_limiting_to_rate_limited() {
        let outcome = interpret(
            r#"{"data":null,"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}"#,
            None,
        );
        assert_eq!(outcome, GraphQlOutcome::Failed(GraphQlFailure::RateLimited));
    }

    /// A ref that resolves to nothing comes back as a present repository with a
    /// null object.
    #[test]
    fn graphql_maps_an_unresolvable_ref_to_ref_not_found() {
        let outcome = interpret(
            r#"{"data":{"repository":{
                "isPrivate":false,
                "url":"https://github.com/tokio-rs/axum",
                "defaultBranchRef":{"name":"main","target":{"oid":"a511"}},
                "object":null
            }}}"#,
            Some("does-not-exist-ref"),
        );
        assert_eq!(outcome, GraphQlOutcome::Failed(GraphQlFailure::RefNotFound));
    }

    /// An empty repository has no default branch to resolve.
    #[test]
    fn graphql_maps_an_empty_repository_to_ref_not_found() {
        let outcome = interpret(
            r#"{"data":{"repository":{
                "isPrivate":false,
                "url":"https://github.com/acme/empty",
                "defaultBranchRef":null
            }}}"#,
            None,
        );
        assert_eq!(outcome, GraphQlOutcome::Failed(GraphQlFailure::RefNotFound));
    }

    /// The safety valve. An object type this code does not understand, or an
    /// error class it has no mapping for, must fall through to REST rather than
    /// be guessed at.
    #[test]
    fn graphql_defers_to_rest_for_shapes_it_does_not_recognise() {
        assert_eq!(
            interpret(
                r#"{"data":{"repository":{
                    "isPrivate":false,
                    "url":"https://github.com/acme/blobref",
                    "defaultBranchRef":{"name":"main","target":{"oid":"aaaa"}},
                    "object":{"__typename":"Blob","oid":"bbbb"}
                }}}"#,
                Some("some/file.txt"),
            ),
            GraphQlOutcome::Unusable
        );

        assert_eq!(
            interpret(
                r#"{"data":{"repository":null},"errors":[{"type":"SOMETHING_NEW"}]}"#,
                None,
            ),
            GraphQlOutcome::Unusable
        );

        assert_eq!(
            interpret(
                r#"{"data":null,"errors":[{"message":"no type field"}]}"#,
                None
            ),
            GraphQlOutcome::Unusable
        );
    }

    /// GraphQL requires authentication, so a deployment without `GITHUB_TOKEN`
    /// must never attempt it — and must keep working.
    #[test]
    fn the_graphql_fast_path_is_only_armed_when_a_token_exists() {
        assert!(!GitHubClient::with_token(None).unwrap().has_token);
        assert!(
            !GitHubClient::with_token(Some("   ".to_string()))
                .unwrap()
                .has_token,
            "a blank token is not a token"
        );
        assert!(
            GitHubClient::with_token(Some("ghp_example".to_string()))
                .unwrap()
                .has_token
        );
    }

    /// The live differential. Resolves the same refs through GraphQL and
    /// through REST against api.github.com and asserts they agree on the
    /// canonical URL, the ref name and — above all — the commit sha, which is
    /// both the report cache key and the archive download path.
    ///
    /// Ignored by default: it needs a token and the network.
    ///
    /// ```text
    /// GITHUB_TOKEN=$(gh auth token) cargo test github::tests::graphql_and_rest -- --ignored --nocapture
    /// ```
    #[tokio::test]
    #[ignore = "hits api.github.com; needs GITHUB_TOKEN"]
    async fn graphql_and_rest_resolve_refs_identically() {
        let token = std::env::var("GITHUB_TOKEN").expect("GITHUB_TOKEN must be set");
        let graphql = GitHubClient::with_token(Some(token.clone())).unwrap();
        let rest = GitHubClient::with_token(Some(token))
            .unwrap()
            .without_graphql();

        let cases: &[(&str, Option<&str>)] = &[
            // default branch
            ("https://github.com/tokio-rs/axum", None),
            // lightweight tag
            ("https://github.com/vuejs/core", Some("v3.4.0")),
            // annotated tag: the case where a naive reading returns the tag
            // object's sha rather than the commit's
            ("https://github.com/torvalds/linux", Some("v6.6")),
            ("https://github.com/git/git", Some("v2.43.0")),
            // raw commit sha
            (
                "https://github.com/tokio-rs/axum",
                Some("a5116d6b1bcabdfd7039279e4957b4a9c0b50587"),
            ),
            // renamed repository, resolved under its old name
            ("https://github.com/vuejs/vue-next", None),
        ];

        for (url, ref_name) in cases {
            let from_graphql = graphql
                .resolve_ref(url, ref_name.map(str::to_string), true)
                .await
                .unwrap_or_else(|error| panic!("graphql failed for {url}@{ref_name:?}: {error}"));
            let from_rest = rest
                .resolve_ref(url, ref_name.map(str::to_string), true)
                .await
                .unwrap_or_else(|error| panic!("rest failed for {url}@{ref_name:?}: {error}"));

            println!(
                "{url}@{ref_name:?} -> {} ({})",
                from_graphql.commit_sha, from_graphql.ref_name
            );
            assert_eq!(
                from_graphql.commit_sha, from_rest.commit_sha,
                "commit sha diverged for {url}@{ref_name:?}"
            );
            assert_eq!(from_graphql.ref_name, from_rest.ref_name);
            assert_eq!(from_graphql.html_url, from_rest.html_url);
            assert_eq!(from_graphql.owner, from_rest.owner);
            assert_eq!(from_graphql.repo, from_rest.repo);
        }
    }

    #[test]
    fn parses_https_urls() {
        let (owner, repo) =
            GitHubClient::parse_repo_owner_name("https://github.com/rust-lang/rust").unwrap();
        assert_eq!(owner, "rust-lang");
        assert_eq!(repo, "rust");
    }

    #[test]
    fn parses_git_urls() {
        let (owner, repo) =
            GitHubClient::parse_repo_owner_name("git@github.com:tokio-rs/axum.git").unwrap();
        assert_eq!(owner, "tokio-rs");
        assert_eq!(repo, "axum");
    }

    #[test]
    fn rejects_gitlab_urls() {
        // GitLab support removed from the public product: gitlab.com is now
        // an unsupported host, in both https and git@ forms.
        assert!(
            GitHubClient::parse_repo_owner_name("https://gitlab.com/group/sub/project.git")
                .is_err()
        );
        assert!(
            GitHubClient::parse_repo_owner_name("git@gitlab.com:group/sub/project.git").is_err()
        );
    }

    #[test]
    fn rejects_unsupported_hosts() {
        assert!(GitHubClient::parse_repo_owner_name("https://example.com/a/b").is_err());
    }
}
