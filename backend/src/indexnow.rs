use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
    time::Duration,
};

use reqwest::{Client, StatusCode};
use serde::Serialize;
use tokio::sync::mpsc;

use crate::{
    models::{AnalysisOptions, Report, RepositoryProvider},
    seo,
};

pub const DEFAULT_HOST: &str = "octocounts.com";
pub const DEFAULT_ENDPOINT: &str = "https://api.indexnow.org/indexnow";

#[derive(Debug, Clone)]
pub struct IndexNowConfig {
    pub enabled: bool,
    pub key: Option<String>,
    pub host: String,
    pub key_location: Option<String>,
    pub endpoint: String,
    pub batch_size: usize,
    pub max_retries: usize,
    pub timeout: Duration,
    pub flush_interval: Duration,
    pub retry_base_delay: Duration,
    pub dry_run: bool,
}

impl Default for IndexNowConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            key: None,
            host: DEFAULT_HOST.to_string(),
            key_location: None,
            endpoint: DEFAULT_ENDPOINT.to_string(),
            batch_size: 100,
            max_retries: 3,
            timeout: Duration::from_secs(10),
            flush_interval: Duration::from_secs(2),
            retry_base_delay: Duration::from_millis(500),
            dry_run: false,
        }
    }
}

impl IndexNowConfig {
    pub fn resolved_key_location(&self) -> Option<String> {
        if let Some(location) = self.key_location.as_deref() {
            return Some(location.to_string());
        }
        let key = self.key.as_deref()?;
        Some(format!("https://{}/{key}.txt", self.host))
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Submission<'a> {
    host: &'a str,
    key: &'a str,
    key_location: String,
    url_list: &'a [String],
}

/// Every request from here names itself: Cloudflare answers 403 to a request
/// with no User-Agent, which is what the core sitemap reads run into.
fn http_client(timeout: std::time::Duration) -> reqwest::Result<Client> {
    Client::builder()
        .user_agent(concat!("octocounts-indexnow/", env!("CARGO_PKG_VERSION")))
        .timeout(timeout)
        .build()
}

/// Fire-and-forget IndexNow submitter. All work happens on a background
/// worker; failures are logged and never propagated to callers.
#[derive(Clone)]
pub struct IndexNowService {
    config: Arc<IndexNowConfig>,
    sender: mpsc::UnboundedSender<String>,
}

impl IndexNowService {
    pub fn start(config: IndexNowConfig) -> Option<Self> {
        if !config.enabled {
            return None;
        }
        if config.resolved_key_location().is_none() {
            tracing::warn!(
                "INDEXNOW_ENABLED is true but INDEXNOW_KEY is not set; submissions disabled"
            );
            return None;
        }
        let client = match http_client(config.timeout) {
            Ok(client) => client,
            Err(error) => {
                tracing::warn!(%error, "failed to build IndexNow HTTP client; submissions disabled");
                return None;
            }
        };

        let config = Arc::new(config);
        let (sender, receiver) = mpsc::unbounded_channel();
        tokio::spawn(run_worker(config.clone(), client, receiver));
        tracing::info!(
            host = %config.host,
            endpoint = %config.endpoint,
            batch_size = config.batch_size,
            max_retries = config.max_retries,
            dry_run = config.dry_run,
            "IndexNow submission service started"
        );
        Some(Self { config, sender })
    }

    /// Queue a report already confirmed as the store's latest public row.
    /// Only core-tier reports are announced: the same star, code-line, and
    /// curated-compare rules that place a report in the core sitemap shard, so
    /// a low-star, thin or starless long-tail report — published as `noindex` —
    /// is never told to a search engine.
    pub fn submit_report(&self, report: &Report) {
        if report.repository.provider != RepositoryProvider::GitHub
            || report.analysis_options != AnalysisOptions::canonical()
            || report.total.files < seo::MIN_INDEXABLE_REPORT_FILES
            || !seo::is_core_report(
                &report.repository.owner,
                &report.repository.name,
                report.repository.stars.map(|s| s as i64),
                report.total.code as i64,
            )
        {
            return;
        }
        let url = format!("https://{}{}", self.config.host, seo::public_path(report));
        self.submit(url);
    }

    fn submit(&self, url: String) {
        if !is_eligible_url(&self.config, &url) {
            tracing::warn!(%url, "skipping non-canonical IndexNow URL");
            return;
        }
        if self.sender.send(url).is_err() {
            tracing::warn!("IndexNow worker is unavailable; dropping URL submission");
        }
    }

    /// The site whose pages the backend announces, derived from the same
    /// host the submissions name.
    pub fn site_base(&self) -> String {
        format!("https://{}", self.config.host)
    }

    /// Reads the core sitemaps and pins their contents to this build. The
    /// caller can persist the fingerprint before deciding whether to submit.
    pub async fn prepare_core_urls(&self, build: &str) -> anyhow::Result<CoreSitemapSubmission> {
        let client = http_client(self.config.timeout)?;
        let base = self.site_base();
        self.prepare_sitemaps(&client, &base, build).await
    }

    /// `prepare_core_urls` with the HTTP client and site base supplied, so it
    /// can be exercised against a local server.
    pub async fn prepare_sitemaps(
        &self,
        client: &Client,
        site_base: &str,
        build: &str,
    ) -> anyhow::Result<CoreSitemapSubmission> {
        let mut bodies = Vec::with_capacity(CORE_SITEMAPS.len());
        let mut entries = BTreeMap::new();
        let mut discovered = 0usize;
        for path in CORE_SITEMAPS {
            let response = client.get(format!("{site_base}{path}")).send().await?;
            let status = response.status();
            if !status.is_success() {
                anyhow::bail!("sitemap {path} answered {status}");
            }
            let body = response.text().await?;
            if body.len() > MAX_CORE_SITEMAP_BYTES {
                anyhow::bail!("sitemap {path} is larger than {MAX_CORE_SITEMAP_BYTES} bytes");
            }
            for (loc, lastmod) in sitemap_entries(&body) {
                discovered += 1;
                if is_eligible_url(&self.config, &loc) {
                    let value = lastmod.unwrap_or_default();
                    entries
                        .entry(loc)
                        .and_modify(|existing: &mut String| {
                            if value > *existing {
                                *existing = value.clone();
                            }
                        })
                        .or_insert(value);
                } else {
                    tracing::warn!(url = %loc, "skipping non-canonical IndexNow URL");
                }
            }
            bodies.push(body);
        }
        Ok(CoreSitemapSubmission::new(
            build, bodies, entries, discovered,
        ))
    }

    #[cfg(test)]
    /// Test entry point with the HTTP client and site base supplied.
    pub async fn submit_sitemaps(&self, client: &Client, site_base: &str) -> anyhow::Result<usize> {
        self.prepare_sitemaps(client, site_base, "")
            .await?
            .submit(self)
            .await
    }
}

pub struct CoreSitemapSubmission {
    pub fingerprint: String,
    entries: BTreeMap<String, String>,
    discovered: usize,
}

impl CoreSitemapSubmission {
    fn new(
        build: &str,
        bodies: Vec<String>,
        entries: BTreeMap<String, String>,
        discovered: usize,
    ) -> Self {
        use sha2::{Digest, Sha256};

        let mut hash = Sha256::new();
        hash.update((build.len() as u64).to_be_bytes());
        hash.update(build.as_bytes());
        for body in bodies {
            hash.update((body.len() as u64).to_be_bytes());
            hash.update(body.as_bytes());
        }
        let fingerprint: String = hash
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Self {
            fingerprint: format!("{build}:{fingerprint}"),
            entries,
            discovered,
        }
    }

    pub fn discovered(&self) -> usize {
        self.discovered
    }

    /// The per-URL `lastmod` map to persist after a successful incremental pass.
    pub fn lastmod_state(&self) -> BTreeMap<String, String> {
        self.entries.clone()
    }

    /// Canonical URLs that are new since `previous` or whose `<lastmod>` value
    /// changed (so unchanged URLs are skipped even when another page's `<lastmod>`
    /// bumps).
    pub fn changed_urls(&self, previous: &BTreeMap<String, String>) -> Vec<String> {
        self.entries
            .iter()
            .filter_map(|(url, lastmod)| {
                let prev = previous.get(url)?;
                if !lastmod.is_empty() && lastmod != prev {
                    Some(url.clone())
                } else {
                    None
                }
            })
            .chain(
                self.entries
                    .keys()
                    .filter(|url| !previous.contains_key(*url))
                    .cloned(),
            )
            .collect()
    }

    /// Submits only URLs that are new or whose `<lastmod>` changed compared to
    /// `previous`, returning `(submitted_count, next_state)` only after IndexNow
    /// accepts every batch.
    pub async fn submit_incremental(
        &self,
        service: &IndexNowService,
        previous: &BTreeMap<String, String>,
    ) -> anyhow::Result<(usize, BTreeMap<String, String>)> {
        let mut changed = self.changed_urls(previous);
        changed.sort();
        if changed.is_empty() {
            return Ok((0, self.lastmod_state()));
        }
        self.submit_urls(service, &changed).await?;
        Ok((changed.len(), self.lastmod_state()))
    }

    /// Submits every batch and returns only after IndexNow has accepted them.
    /// A failed batch is not recorded by the caller and is retried next time.
    #[cfg(test)]
    pub async fn submit(&self, service: &IndexNowService) -> anyhow::Result<usize> {
        let urls: Vec<String> = self.entries.keys().cloned().collect();
        self.submit_urls(service, &urls).await?;
        Ok(self.discovered)
    }

    async fn submit_urls(&self, service: &IndexNowService, urls: &[String]) -> anyhow::Result<()> {
        if service.config.dry_run {
            tracing::info!(
                fingerprint = %self.fingerprint,
                count = urls.len(),
                "IndexNow dry-run: would submit core sitemaps"
            );
            return Ok(());
        }
        let client = http_client(service.config.timeout)?;
        for batch in urls.chunks(service.config.batch_size) {
            post_batch(&client, &service.config, batch).await?;
        }
        Ok(())
    }
}

/// The sitemaps whose URLs change only with a deploy.
const CORE_SITEMAPS: [&str; 3] = [
    "/sitemap-static.xml",
    "/sitemap-compare.xml",
    "/sitemap-languages.xml",
];

/// The three core sitemaps hold a few hundred short URLs. Anything larger is
/// not one of them.
const MAX_CORE_SITEMAP_BYTES: usize = 2_000_000;

/// XML-unescapes and trims a single sitemap element value.
fn unescape_xml_value(raw: &str) -> String {
    raw.trim()
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn xml_tag_value(block: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = block.find(&open)? + open.len();
    let rest = &block[start..];
    let end = rest.find(&close).unwrap_or(rest.len());
    Some(unescape_xml_value(&rest[..end]))
}

/// `(loc, lastmod)` pairs extracted from each `<url>...</url>` block in a
/// sitemap body. Falls back to bare `<loc>` scanning when no `<url>` wrapper
/// tags are present.
fn sitemap_entries(body: &str) -> Vec<(String, Option<String>)> {
    let mut entries = Vec::new();
    for (start, _) in body.match_indices("<url>") {
        let rest = &body[start + "<url>".len()..];
        // Guard against matching `<urlset>` by requiring the exact `<url>` prefix.
        let end = rest.find("</url>").unwrap_or(rest.len());
        let block = &rest[..end];
        if let Some(loc) = xml_tag_value(block, "loc").filter(|loc| !loc.is_empty()) {
            let lastmod = xml_tag_value(block, "lastmod").filter(|lm| !lm.is_empty());
            entries.push((loc, lastmod));
        }
    }
    if entries.is_empty() && !body.contains("<url>") {
        for loc in sitemap_locs(body) {
            if !loc.is_empty() {
                entries.push((loc, None));
            }
        }
    }
    entries
}

/// `<loc>` values of a sitemap body, XML-unescaped and whitespace-trimmed.
/// Sitemap XML escapes only the few characters below, so a small unescape is
/// enough; there is no entity handling to get wrong.
fn sitemap_locs(body: &str) -> impl Iterator<Item = String> + '_ {
    body.match_indices("<loc>").map(|(start, _)| {
        let rest = &body[start + "<loc>".len()..];
        let end = rest.find("</loc>").unwrap_or(rest.len());
        unescape_xml_value(&rest[..end])
    })
}

/// Only canonical https URLs on the configured host are submitted; query
/// variants and fragments are never eligible. The homepage is eligible: the
/// core sitemap pass announces it like every other page.
fn is_eligible_url(config: &IndexNowConfig, raw: &str) -> bool {
    let Ok(url) = url::Url::parse(raw) else {
        return false;
    };
    url.scheme() == "https"
        && url
            .host_str()
            .map(|host| host.eq_ignore_ascii_case(&config.host))
            == Some(true)
        && url.query().is_none()
        && url.fragment().is_none()
        && !url.path().is_empty()
}

async fn run_worker(
    config: Arc<IndexNowConfig>,
    client: Client,
    mut receiver: mpsc::UnboundedReceiver<String>,
) {
    while let Some(first) = receiver.recv().await {
        let deadline = tokio::time::Instant::now() + config.flush_interval;
        let mut pending = vec![first.clone()];
        let mut seen = HashSet::from([first]);
        while pending.len() < config.batch_size && tokio::time::Instant::now() < deadline {
            match tokio::time::timeout_at(deadline, receiver.recv()).await {
                Ok(Some(url)) => {
                    if seen.insert(url.clone()) {
                        pending.push(url);
                    }
                }
                Ok(None) | Err(_) => break,
            }
        }
        flush(&config, &client, &pending).await;
    }
}

async fn flush(config: &IndexNowConfig, client: &Client, urls: &[String]) {
    if config.dry_run {
        tracing::info!(?urls, "IndexNow dry-run: would submit batch");
        return;
    }

    if let Err(error) = post_batch(client, config, urls).await {
        tracing::warn!(%error, urls = urls.len(), "IndexNow batch submission failed; dropping batch");
    }
}

async fn post_batch(
    client: &Client,
    config: &IndexNowConfig,
    urls: &[String],
) -> anyhow::Result<()> {
    let payload = Submission {
        host: &config.host,
        key: config.key.as_deref().unwrap_or_default(),
        key_location: config.resolved_key_location().unwrap_or_default(),
        url_list: urls,
    };

    let mut attempt = 0usize;
    loop {
        let result = client.post(&config.endpoint).json(&payload).send().await;
        let (retryable, failure) = match &result {
            Ok(response) => {
                let status = response.status();
                if status.is_success() {
                    return Ok(());
                }
                (
                    status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS,
                    format!("endpoint returned {status}"),
                )
            }
            Err(error) => (true, format!("request failed: {error}")),
        };

        if !retryable || attempt >= config.max_retries {
            anyhow::bail!("IndexNow submission failed: {failure}");
        }

        attempt += 1;
        let delay = config.retry_base_delay * 2u32.pow((attempt - 1) as u32);
        tracing::debug!(%failure, attempt, "retrying IndexNow submission");
        tokio::time::sleep(delay).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        AnalysisOptions, LanguageReport, LanguageStats, Report, Repository, RepositoryProvider,
    };
    use axum::{extract::State, response::IntoResponse, routing::post, Json, Router};
    use chrono::Utc;
    use std::sync::Mutex;

    fn test_config(endpoint: String) -> IndexNowConfig {
        IndexNowConfig {
            enabled: true,
            key: Some("test-key".to_string()),
            endpoint,
            flush_interval: Duration::from_millis(50),
            retry_base_delay: Duration::from_millis(5),
            ..IndexNowConfig::default()
        }
    }

    #[derive(Clone)]
    struct MockState {
        requests: Arc<Mutex<Vec<serde_json::Value>>>,
        respond: Arc<dyn Fn(usize) -> StatusCode + Send + Sync>,
    }

    async fn mock_handler(
        State(state): State<MockState>,
        Json(payload): Json<serde_json::Value>,
    ) -> StatusCode {
        let mut requests = state.requests.lock().unwrap();
        let call = requests.len();
        requests.push(payload);
        (state.respond)(call)
    }

    async fn start_mock(
        respond: impl Fn(usize) -> StatusCode + Send + Sync + 'static,
    ) -> (String, Arc<Mutex<Vec<serde_json::Value>>>) {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let state = MockState {
            requests: requests.clone(),
            respond: Arc::new(respond),
        };
        let app = Router::new()
            .route("/indexnow", post(mock_handler))
            .with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}/indexnow"), requests)
    }

    async fn wait_for_requests(requests: &Arc<Mutex<Vec<serde_json::Value>>>, count: usize) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            if requests.lock().unwrap().len() >= count {
                return;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for {count} IndexNow requests"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    fn request_count(requests: &Arc<Mutex<Vec<serde_json::Value>>>) -> usize {
        requests.lock().unwrap().len()
    }

    fn test_report() -> Report {
        Report {
            id: "report-indexnow".to_string(),
            repository: Repository {
                provider: RepositoryProvider::GitHub,
                owner: "octo".to_string(),
                name: "count".to_string(),
                html_url: "https://github.com/octo/count".to_string(),
                stars: Some(seo::CORE_SITEMAP_MIN_STARS as u64),
            },
            ref_name: "main".to_string(),
            commit_sha: "abc123".to_string(),
            generated_at: Utc::now(),
            duration_ms: 42,
            cached: false,
            tokei_version: "tokei-test".to_string(),
            analysis_key: "tokei-test:default".to_string(),
            analysis_options: AnalysisOptions::canonical(),
            counting_policy: None,
            languages: vec![LanguageReport {
                name: "Rust".to_string(),
                stats: LanguageStats {
                    files: 1,
                    lines: seo::CORE_SITEMAP_MIN_CODE_LINES as usize + 10,
                    code: seo::CORE_SITEMAP_MIN_CODE_LINES as usize,
                    comments: 7,
                    blanks: 3,
                },
                children: Vec::new(),
            }],
            total: LanguageStats {
                files: 5,
                lines: seo::CORE_SITEMAP_MIN_CODE_LINES as usize + 10,
                code: seo::CORE_SITEMAP_MIN_CODE_LINES as usize,
                comments: 7,
                blanks: 3,
            },
        }
    }

    #[test]
    fn eligible_url_filter_accepts_only_canonical_urls() {
        let config = IndexNowConfig::default();

        assert!(is_eligible_url(
            &config,
            "https://octocounts.com/github/octo/count"
        ));
        assert!(!is_eligible_url(
            &config,
            "https://octocounts.com/github/octo/count?utm_source=newsletter"
        ));
        assert!(!is_eligible_url(
            &config,
            "https://octocounts.com/github/octo/count#lines"
        ));
        assert!(!is_eligible_url(
            &config,
            "https://api.octocounts.com/github/octo/count"
        ));
        assert!(!is_eligible_url(
            &config,
            "http://octocounts.com/github/octo/count"
        ));
        assert!(is_eligible_url(&config, "https://octocounts.com/"));
        assert!(is_eligible_url(&config, "https://octocounts.com"));
        assert!(!is_eligible_url(&config, "not a url"));
    }

    #[test]
    fn key_location_defaults_to_key_file_on_host() {
        let config = IndexNowConfig {
            key: Some("abc123".to_string()),
            ..IndexNowConfig::default()
        };
        assert_eq!(
            config.resolved_key_location().as_deref(),
            Some("https://octocounts.com/abc123.txt")
        );

        let explicit = IndexNowConfig {
            key_location: Some("https://octocounts.com/custom.txt".to_string()),
            ..config
        };
        assert_eq!(
            explicit.resolved_key_location().as_deref(),
            Some("https://octocounts.com/custom.txt")
        );

        assert!(IndexNowConfig::default().resolved_key_location().is_none());
    }

    #[test]
    fn start_returns_none_when_disabled_or_key_missing() {
        assert!(IndexNowService::start(IndexNowConfig::default()).is_none());
        let keyless = IndexNowConfig {
            enabled: true,
            ..IndexNowConfig::default()
        };
        assert!(IndexNowService::start(keyless).is_none());
    }

    #[tokio::test]
    async fn batches_and_deduplicates_urls() {
        let (endpoint, requests) = start_mock(|_| StatusCode::OK).await;
        let service = IndexNowService::start(test_config(endpoint)).unwrap();

        service.submit("https://octocounts.com/github/octo/count".to_string());
        service.submit("https://octocounts.com/github/octo/count".to_string());
        service.submit("https://octocounts.com/github/rust-lang/rust".to_string());

        wait_for_requests(&requests, 1).await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(request_count(&requests), 1);

        let payload = requests.lock().unwrap()[0].clone();
        assert_eq!(payload["host"], "octocounts.com");
        assert_eq!(payload["key"], "test-key");
        assert_eq!(
            payload["keyLocation"],
            "https://octocounts.com/test-key.txt"
        );
        assert_eq!(
            payload["urlList"],
            serde_json::json!([
                "https://octocounts.com/github/octo/count",
                "https://octocounts.com/github/rust-lang/rust"
            ])
        );
    }

    #[tokio::test]
    async fn duplicate_arrivals_do_not_postpone_the_first_flush() {
        let (endpoint, requests) = start_mock(|_| StatusCode::OK).await;
        let service = IndexNowService::start(test_config(endpoint)).unwrap();
        let producer = tokio::spawn(async move {
            loop {
                service.submit("https://octocounts.com/github/octo/count".into());
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        });
        wait_for_requests(&requests, 1).await;
        producer.abort();
        assert_eq!(
            requests.lock().unwrap()[0]["urlList"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn flushes_immediately_when_batch_size_is_reached() {
        let (endpoint, requests) = start_mock(|_| StatusCode::OK).await;
        let config = IndexNowConfig {
            batch_size: 2,
            flush_interval: Duration::from_secs(60),
            ..test_config(endpoint)
        };
        let service = IndexNowService::start(config).unwrap();

        service.submit("https://octocounts.com/github/octo/a".to_string());
        service.submit("https://octocounts.com/github/octo/b".to_string());

        wait_for_requests(&requests, 1).await;
        let payload = requests.lock().unwrap()[0].clone();
        assert_eq!(payload["urlList"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn submit_report_builds_canonical_url() {
        let (endpoint, requests) = start_mock(|_| StatusCode::OK).await;
        let service = IndexNowService::start(test_config(endpoint)).unwrap();

        service.submit_report(&test_report());

        wait_for_requests(&requests, 1).await;
        let payload = requests.lock().unwrap()[0].clone();
        assert_eq!(
            payload["urlList"],
            serde_json::json!(["https://octocounts.com/github/octo/count"])
        );
    }

    #[tokio::test]
    async fn submit_report_skips_nonindexable_reports() {
        let (endpoint, requests) = start_mock(|_| StatusCode::OK).await;
        let service = IndexNowService::start(test_config(endpoint)).unwrap();
        let mut report = test_report();
        report.total.files = 4;
        service.submit_report(&report);
        report.total.files = 5;
        report.analysis_options.include_tests = true;
        service.submit_report(&report);
        report.analysis_options = AnalysisOptions::canonical();
        report.repository.provider = RepositoryProvider::GitLab;
        service.submit_report(&report);
        report.repository.provider = RepositoryProvider::GitHub;
        // Long-tail reports: no star count, below the star floor, or below
        // the code-line floor. They are published as noindex, so they are
        // never announced to IndexNow either.
        report.repository.stars = None;
        service.submit_report(&report);
        report.repository.stars = Some(seo::CORE_SITEMAP_MIN_STARS as u64 - 1);
        service.submit_report(&report);
        report.repository.stars = Some(seo::CORE_SITEMAP_MIN_STARS as u64);
        report.total.code = seo::CORE_SITEMAP_MIN_CODE_LINES as usize - 1;
        service.submit_report(&report);
        report.total.code = seo::CORE_SITEMAP_MIN_CODE_LINES as usize;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(request_count(&requests), 0);
    }

    #[tokio::test]
    async fn submit_skips_query_variants() {
        let (endpoint, requests) = start_mock(|_| StatusCode::OK).await;
        let service = IndexNowService::start(test_config(endpoint)).unwrap();

        service.submit("https://octocounts.com/github/octo/count?ref=main".to_string());

        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(request_count(&requests), 0);
    }

    #[tokio::test]
    async fn outgoing_requests_carry_a_user_agent() {
        // Answers like Cloudflare does: no User-Agent, no content.
        let app = Router::new().fallback(|headers: axum::http::HeaderMap| async move {
            match headers.get(axum::http::header::USER_AGENT) {
                Some(_) => StatusCode::OK,
                None => StatusCode::FORBIDDEN,
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = http_client(Duration::from_secs(5)).unwrap();
        assert_eq!(client.get(url).send().await.unwrap().status().as_u16(), 200);
    }

    /// One server answers both the sitemaps and IndexNow.
    async fn start_site_mock(
        sitemaps: std::collections::HashMap<&'static str, (&'static str, StatusCode)>,
    ) -> (String, Arc<Mutex<Vec<serde_json::Value>>>) {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let state = MockState {
            requests: requests.clone(),
            respond: Arc::new(|_| StatusCode::OK),
        };
        let sitemaps = std::sync::Arc::new(sitemaps);
        let app = Router::new()
            .route("/indexnow", post(mock_handler))
            .fallback(move |uri: axum::http::Uri| {
                let sitemaps = sitemaps.clone();
                async move {
                    match sitemaps.get(uri.path()) {
                        Some((body, status)) => {
                            (*status, [("content-type", "application/xml")], *body).into_response()
                        }
                        None => StatusCode::NOT_FOUND.into_response(),
                    }
                }
            })
            .with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), requests)
    }

    fn submitted_urls(requests: &Arc<Mutex<Vec<serde_json::Value>>>) -> Vec<String> {
        let mut urls = Vec::new();
        for request in requests.lock().unwrap().iter() {
            urls.extend(
                request["urlList"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|value| value.as_str().unwrap().to_string()),
            );
        }
        urls.sort();
        urls
    }

    /// The pass submits every URL of the three core sitemaps, once each, and
    /// nothing that is not a canonical URL on the site.
    #[tokio::test]
    async fn core_pass_submits_every_core_sitemap_url() {
        // One mock answers IndexNow; another serves the sitemaps. The URLs in
        // those sitemaps name the service's configured host, which no server
        // has to answer for: IndexNow receives the names, nothing fetches them.
        let (endpoint, requests) = start_mock(|_| StatusCode::OK).await;
        let mut sitemaps = std::collections::HashMap::new();
        for (path, body) in [
            ("/sitemap-static.xml", "<urlset><url><loc>https://octocounts.com/</loc></url><url><loc>  https://octocounts.com/docs/a&amp;b </loc></url></urlset>"),
            ("/sitemap-compare.xml", "<urlset><url><loc>https://octocounts.com/compare/react-vs-vue</loc></url><url><loc>https://example.com/github/o/r</loc></url><url><loc>https://octocounts.com/github/o/r?ref=main</loc></url></urlset>"),
            ("/sitemap-languages.xml", "<urlset><url><loc>https://octocounts.com/languages</loc></url><url><loc>https://octocounts.com/languages/rust</loc></url></urlset>"),
        ] {
            sitemaps.insert(path, (body, StatusCode::OK));
        }
        let (site, site_requests) = start_site_mock(sitemaps).await;
        let service = IndexNowService::start(test_config(endpoint)).unwrap();
        assert_eq!(service.site_base(), "https://octocounts.com");

        let client = Client::new();
        let submission = service
            .prepare_sitemaps(&client, &site, "build-a")
            .await
            .unwrap();
        let same = service
            .prepare_sitemaps(&client, &site, "build-a")
            .await
            .unwrap();
        let next_build = service
            .prepare_sitemaps(&client, &site, "build-b")
            .await
            .unwrap();
        assert_eq!(submission.fingerprint, same.fingerprint);
        assert_ne!(submission.fingerprint, next_build.fingerprint);
        let count = submission.submit(&service).await.unwrap();

        // Seven URLs were read; IndexNow receives the five canonical ones.
        assert_eq!(count, 7);
        wait_for_requests(&requests, 1).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            submitted_urls(&requests),
            [
                "https://octocounts.com/".to_string(),
                "https://octocounts.com/compare/react-vs-vue".to_string(),
                "https://octocounts.com/docs/a&b".to_string(),
                "https://octocounts.com/languages".to_string(),
                "https://octocounts.com/languages/rust".to_string(),
            ]
        );
        let reads = site_requests.lock().unwrap().len();
        assert_eq!(reads, 0, "sitemap reads are not IndexNow posts");
    }

    /// A sitemap that is missing or unreadable fails the pass, so the caller
    /// does not record a day's work as done.
    #[tokio::test]
    async fn core_pass_fails_when_a_sitemap_is_unreadable() {
        let empty = std::collections::HashMap::new();
        let (site, requests) = start_site_mock(empty).await;
        let mut config = test_config(format!("{site}/indexnow"));
        config.host = site.trim_start_matches("http://").to_string();
        let service = IndexNowService::start(config).unwrap();
        let client = Client::new();
        let error = service
            .submit_sitemaps(&client, &site)
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("/sitemap-static.xml"), "{error}");
        assert!(error.contains("404"), "{error}");
        assert_eq!(request_count(&requests), 0);

        let mut sitemaps = std::collections::HashMap::new();
        sitemaps.insert(
            "/sitemap-static.xml",
            ("<urlset>", StatusCode::SERVICE_UNAVAILABLE),
        );
        let (site, requests) = start_site_mock(sitemaps).await;
        let mut config = test_config(format!("{site}/indexnow"));
        config.host = site.trim_start_matches("http://").to_string();
        let service = IndexNowService::start(config).unwrap();
        let error = service
            .submit_sitemaps(&client, &site)
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("503"), "{error}");
        assert_eq!(request_count(&requests), 0);

        // A body over the size cap is refused before it is parsed.
        let mut sitemaps = std::collections::HashMap::new();
        sitemaps.insert("/sitemap-static.xml", ("<urlset>", StatusCode::OK));
        sitemaps.insert("/sitemap-compare.xml", ("<loc>x</loc>", StatusCode::OK));
        sitemaps.insert(
            "/sitemap-languages.xml",
            (
                ("<urlset>".to_string() + &"x".repeat(MAX_CORE_SITEMAP_BYTES)).leak()
                    as &'static str,
                StatusCode::OK,
            ),
        );
        let (site, requests) = start_site_mock(sitemaps).await;
        let mut config = test_config(format!("{site}/indexnow"));
        config.host = site.trim_start_matches("http://").to_string();
        let service = IndexNowService::start(config).unwrap();
        let error = service
            .submit_sitemaps(&client, &site)
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("larger than"), "{error}");
        assert_eq!(request_count(&requests), 0);
    }

    #[test]
    fn sitemap_locs_are_unescaped_and_trimmed() {
        let body = "<urlset><url><loc> https://octocounts.com/a&amp;b </loc><lastmod>2026-12-01</lastmod></url><url><loc>https://octocounts.com/&lt;c&gt;&quot;d&quot;</loc></url></urlset>";
        let locs: Vec<String> = sitemap_locs(body).collect();
        assert_eq!(
            locs,
            [
                "https://octocounts.com/a&b",
                "https://octocounts.com/<c>\"d\""
            ]
        );
        assert_eq!(
            sitemap_entries(body),
            [
                (
                    "https://octocounts.com/a&b".to_string(),
                    Some("2026-12-01".to_string()),
                ),
                ("https://octocounts.com/<c>\"d\"".to_string(), None),
            ]
        );
        assert_eq!(sitemap_locs("<urlset></urlset>").count(), 0);
        assert!(sitemap_entries("<urlset></urlset>").is_empty());
    }

    #[tokio::test]
    async fn core_pass_submits_only_new_and_changed_lastmod_urls() {
        let (endpoint, requests) = start_mock(|_| StatusCode::OK).await;
        let mut sitemaps = std::collections::HashMap::new();
        for (path, body) in [
            (
                "/sitemap-static.xml",
                "<urlset><url><loc>https://octocounts.com/</loc><lastmod>2026-12-01</lastmod></url><url><loc>https://octocounts.com/trending</loc><lastmod>2026-12-02</lastmod></url><url><loc>https://octocounts.com/no-lm-old</loc></url><url><loc>https://octocounts.com/no-lm-new</loc></url></urlset>",
            ),
            (
                "/sitemap-compare.xml",
                "<urlset><url><loc>https://octocounts.com/compare/react-vs-vue</loc><lastmod>2026-12-01</lastmod></url></urlset>",
            ),
            (
                "/sitemap-languages.xml",
                "<urlset><url><loc>https://octocounts.com/languages/rust</loc><lastmod>2026-12-03</lastmod></url></urlset>",
            ),
        ] {
            sitemaps.insert(path, (body, StatusCode::OK));
        }
        let (site, _) = start_site_mock(sitemaps).await;
        let service = IndexNowService::start(test_config(endpoint)).unwrap();
        let client = Client::new();
        let submission = service
            .prepare_sitemaps(&client, &site, "build-b")
            .await
            .unwrap();

        let previous = BTreeMap::from([
            (
                "https://octocounts.com/".to_string(),
                "2026-12-01".to_string(),
            ),
            (
                "https://octocounts.com/trending".to_string(),
                "2026-12-01".to_string(),
            ),
            (
                "https://octocounts.com/no-lm-old".to_string(),
                String::new(),
            ),
            (
                "https://octocounts.com/compare/react-vs-vue".to_string(),
                "2026-12-01".to_string(),
            ),
        ]);

        let (count, next_state) = submission
            .submit_incremental(&service, &previous)
            .await
            .unwrap();
        assert_eq!(count, 3);
        wait_for_requests(&requests, 1).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            submitted_urls(&requests),
            [
                "https://octocounts.com/languages/rust".to_string(),
                "https://octocounts.com/no-lm-new".to_string(),
                "https://octocounts.com/trending".to_string(),
            ]
        );
        assert_eq!(
            next_state
                .get("https://octocounts.com/trending")
                .map(String::as_str),
            Some("2026-12-02")
        );

        // Second pass against next_state submits nothing.
        let (second_count, _) = submission
            .submit_incremental(&service, &next_state)
            .await
            .unwrap();
        assert_eq!(second_count, 0);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(request_count(&requests), 1);
    }

    #[tokio::test]
    async fn retries_with_backoff_until_success() {
        let (endpoint, requests) = start_mock(|call| {
            if call < 2 {
                StatusCode::INTERNAL_SERVER_ERROR
            } else {
                StatusCode::OK
            }
        })
        .await;
        let service = IndexNowService::start(test_config(endpoint)).unwrap();

        service.submit("https://octocounts.com/github/octo/count".to_string());

        wait_for_requests(&requests, 3).await;
        assert_eq!(request_count(&requests), 3);
    }

    #[tokio::test]
    async fn gives_up_after_bounded_retries() {
        let (endpoint, requests) = start_mock(|_| StatusCode::INTERNAL_SERVER_ERROR).await;
        let config = IndexNowConfig {
            max_retries: 2,
            ..test_config(endpoint)
        };
        let service = IndexNowService::start(config).unwrap();

        service.submit("https://octocounts.com/github/octo/count".to_string());

        wait_for_requests(&requests, 3).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(request_count(&requests), 3);
    }

    #[tokio::test]
    async fn does_not_retry_client_errors() {
        let (endpoint, requests) = start_mock(|_| StatusCode::BAD_REQUEST).await;
        let service = IndexNowService::start(test_config(endpoint)).unwrap();

        service.submit("https://octocounts.com/github/octo/count".to_string());

        wait_for_requests(&requests, 1).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(request_count(&requests), 1);
    }

    #[tokio::test]
    async fn dry_run_sends_no_http_requests() {
        let (endpoint, requests) = start_mock(|_| StatusCode::OK).await;
        let config = IndexNowConfig {
            dry_run: true,
            ..test_config(endpoint)
        };
        let service = IndexNowService::start(config).unwrap();

        service.submit("https://octocounts.com/github/octo/count".to_string());

        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(request_count(&requests), 0);
    }
}
