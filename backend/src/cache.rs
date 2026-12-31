use std::{
    fmt::Write,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use axum::http::HeaderValue;
use bytes::Bytes;
use moka::{future::Cache, policy::EvictionPolicy};
use sha2::{Digest, Sha256};

use crate::{
    seo::{LanguageIndex, SitemapInventory},
    store::RelatedCandidate,
};

/// Pre-serialized `/api/seo/report` response plus the fields needed to
/// build response headers (`Link: canonical` vs `X-Robots-Tag: noindex`,
/// `noindex, follow`) without keeping or re-serializing the full `SeoReport`
/// tree on every hit.
#[derive(Clone)]
pub struct CachedSeoReport {
    pub body: Bytes,
    pub public_path: Arc<str>,
    pub total_files: usize,
    /// The repository's star count at analysis time and the report's counted
    /// code lines: the core-tier floors the header builder needs to decide
    /// between the canonical link and the long-tail `noindex, follow`.
    pub stars: Option<i64>,
    pub total_code: usize,
}

#[derive(Clone)]
pub struct CachedReportJson {
    pub body: Bytes,
    pub etag: HeaderValue,
}

impl CachedReportJson {
    pub fn new(body: String) -> Self {
        // Metadata and legacy defaults can change under the same report ID.
        // Use the actual JSON, with one weak validator across content encodings.
        let hash = sha256_hex(&body);
        let etag = HeaderValue::from_str(&format!("W/\"{hash}\"")).expect("hex report digest");
        Self {
            body: Bytes::from(body),
            etag,
        }
    }
}

pub(crate) fn sha256_hex(value: &str) -> String {
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(value) {
        write!(hex, "{byte:02x}").expect("writing to String");
    }
    hex
}

/// Pre-serialized `/api/seo/related` response plus its precomputed `cache-tag`
/// header value (avoiding 6x SHA-256 hashing on every cache hit).
#[derive(Clone)]
pub struct CachedRelated {
    pub body: Bytes,
    pub cache_tag: HeaderValue,
}

/// Cached latest OG PNG response metadata so repeat requests preserve the
/// cache-tag header and fallback short TTL without re-querying Postgres.
#[derive(Clone)]
pub struct CachedOgPng {
    pub png: Bytes,
    pub cache_tag: Option<HeaderValue>,
    pub is_fallback: bool,
}

/// Shared `/api/seo/languages` index: both the pre-serialized JSON bytes for
/// `/api/seo/languages` and the structured `LanguageIndex` so
/// `/api/seo/language/:slug` resolves slugs from memory instead of re-querying
/// Postgres on every language cache miss.
pub struct CachedLanguageIndex {
    pub index: LanguageIndex,
    pub body: Bytes,
}

#[derive(Clone)]
pub struct AppCaches {
    generation: Arc<AtomicU64>,
    pub stats: Cache<String, Bytes>,
    /// Byte-weighted cache for immutable `/api/reports/:id` JSON passthroughs.
    pub report_json: Cache<String, CachedReportJson>,
    pub seo_report: Cache<String, CachedSeoReport>,
    pub seo_recent: Cache<String, Bytes>,
    pub seo_popular: Cache<String, Bytes>,
    pub seo_monoliths: Cache<String, Bytes>,
    pub seo_sitemap: Cache<String, Arc<SitemapInventory>>,
    pub seo_related: Cache<String, CachedRelated>,
    /// The pool every `seo_related` miss ranks, one entry per provider.
    /// Building it is the expensive half of a related lookup (~1.5 s; ranking
    /// is microseconds), so it expires by TTL only and `invalidate_reports`
    /// leaves it: a peer up to 15 minutes old is harmless, while a rebuild per
    /// write starves report pages of their links.
    pub related_candidates: Cache<String, Arc<Vec<RelatedCandidate>>>,
    /// The per-language leaderboard index (one entry) and each language's
    /// leaderboard. Both read materialized columns only, so a miss is cheap;
    /// the TTL keeps a page from moving under a crawler mid-crawl.
    pub seo_languages: Cache<String, Arc<CachedLanguageIndex>>,
    pub seo_language: Cache<String, Bytes>,
    /// Combined star + SLOC history responses. The one-time watch/backfill
    /// trigger only runs on a cache miss (see `repo_history::repo_history`),
    /// so this TTL also bounds how often that check re-runs, not just how
    /// fresh the numbers look. Responses with a backfill still in progress are
    /// never inserted here — see `repo_history::repo_history`.
    pub seo_repo_history: Cache<String, Bytes>,
    /// Rendered OG PNGs, keyed by `provider:owner:repo:commit_sha` or
    /// `compare:...`. The key pins a specific commit, so entries can never go
    /// stale; the TTL only bounds memory and `invalidate_reports` leaves them
    /// intact.
    pub og_png: Cache<String, Bytes>,
    /// Short-lived repo/compare -> latest OG PNG shortcut so repeat OG image
    /// requests avoid hitting Postgres for the report summary on every hit.
    /// Invalidated when reports change.
    pub og_latest: Cache<String, CachedOgPng>,
    /// Rendered badge SVGs for mutable refs (default branch / branch), keyed by
    /// `owner:repo:ref:badge_type:lang`. Short TTL because the underlying report
    /// can change under the same key.
    pub badge_svg: Cache<String, String>,
    /// Rendered badge SVGs for immutable refs (tag / commit / report ID). The
    /// content behind the key cannot change, so this gets a much longer TTL.
    pub badge_svg_immutable: Cache<String, String>,
}

impl AppCaches {
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    pub fn invalidate_reports(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.report_json.invalidate_all();
        self.seo_report.invalidate_all();
        self.seo_related.invalidate_all();
        self.seo_recent.invalidate_all();
        self.seo_popular.invalidate_all();
        self.seo_monoliths.invalidate_all();
        self.seo_sitemap.invalidate_all();
        self.seo_languages.invalidate_all();
        self.seo_language.invalidate_all();
        self.seo_repo_history.invalidate_all();
        self.og_latest.invalidate_all();
        self.badge_svg.invalidate_all();
        self.badge_svg_immutable.invalidate_all();
    }

    pub fn new() -> Self {
        Self {
            generation: Arc::new(AtomicU64::new(0)),
            // Refreshed every 5 minutes by main::spawn_stats_refresh_task.
            stats: ttl_cache(1, Duration::from_secs(900)),
            // Bounded by total payload bytes (64 MiB) so large monorepo bodies
            // cannot balloon process RSS while hot saved reports serve from RAM.
            report_json: Cache::builder()
                .max_capacity(64 * 1024 * 1024)
                .weigher(|_key: &String, value: &CachedReportJson| {
                    value
                        .body
                        .len()
                        .saturating_add(value.etag.len())
                        .min(u32::MAX as usize) as u32
                })
                .time_to_live(Duration::from_secs(900))
                .eviction_policy(EvictionPolicy::lru())
                .build(),
            seo_report: ttl_cache(5_000, Duration::from_secs(3_600)),
            seo_recent: ttl_cache(100, Duration::from_secs(60)),
            seo_popular: ttl_cache(100, Duration::from_secs(300)),
            seo_monoliths: ttl_cache(100, Duration::from_secs(900)),
            seo_sitemap: ttl_cache(1, Duration::from_secs(900)),
            seo_languages: ttl_cache(1, Duration::from_secs(900)),
            seo_language: ttl_cache(200, Duration::from_secs(900)),
            // Sized for the whole report inventory: peers only change when new
            // reports land.
            seo_related: ttl_cache(10_000, Duration::from_secs(21_600)),
            // The TTL is the only expiry: writes to `reports` do not drop it.
            related_candidates: ttl_cache(2, Duration::from_secs(900)),
            seo_repo_history: ttl_cache(5_000, Duration::from_secs(3_600)),
            og_png: ttl_cache(500, Duration::from_secs(86_400)),
            og_latest: ttl_cache(500, Duration::from_secs(300)),
            badge_svg: ttl_cache(2_000, Duration::from_secs(300)),
            badge_svg_immutable: ttl_cache(2_000, Duration::from_secs(86_400)),
        }
    }
}

fn ttl_cache<T>(max_capacity: u64, ttl: Duration) -> Cache<String, T>
where
    T: Clone + Send + Sync + 'static,
{
    Cache::builder()
        .max_capacity(max_capacity)
        .time_to_live(ttl)
        .eviction_policy(EvictionPolicy::lru())
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn report_writes_keep_the_related_candidate_pool() {
        let caches = AppCaches::new();
        caches
            .related_candidates
            .insert("github".into(), Arc::new(Vec::new()))
            .await;
        caches.invalidate_reports();
        assert!(caches.related_candidates.get("github").await.is_some());
    }
}
