use std::sync::{Arc, OnceLock};

use axum::{
    extract::{Path, Query, RawQuery, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use bytes::Bytes;
use serde::Deserialize;

use crate::{
    api::AppState,
    cache::{AppCaches, CachedOgPng},
    edge_cache::repo_tag,
    models::RepositoryProvider,
    store::{OgReportSummary, Store},
};

/// DejaVu Sans Mono, embedded so that rendering never touches the filesystem and
/// the runtime image does not need `fonts-dejavu-core` / `fontconfig`.
/// See `assets/fonts/LICENSE` for the (permissive) DejaVu font license.
const DEJAVU_SANS_MONO: &[u8] = include_bytes!("../assets/fonts/DejaVuSansMono.ttf");
const DEJAVU_SANS_MONO_BOLD: &[u8] = include_bytes!("../assets/fonts/DejaVuSansMono-Bold.ttf");

const OG_FONT_FAMILY: &str = "DejaVu Sans Mono";

static FONTDB: OnceLock<Arc<resvg::usvg::fontdb::Database>> = OnceLock::new();

/// Builds the font database exactly once for the lifetime of the process.
///
/// The previous implementation called `load_system_fonts()` on every `/og/...`
/// request, which walks and parses every font file on the host.
fn fontdb() -> Arc<resvg::usvg::fontdb::Database> {
    FONTDB
        .get_or_init(|| {
            let mut db = resvg::usvg::fontdb::Database::new();
            db.load_font_data(DEJAVU_SANS_MONO.to_vec());
            db.load_font_data(DEJAVU_SANS_MONO_BOLD.to_vec());
            db.set_monospace_family(OG_FONT_FAMILY);
            db.set_sans_serif_family(OG_FONT_FAMILY);
            db.set_serif_family(OG_FONT_FAMILY);
            db.set_cursive_family(OG_FONT_FAMILY);
            db.set_fantasy_family(OG_FONT_FAMILY);
            Arc::new(db)
        })
        .clone()
}

async fn resolve_og_summary(
    store: &Store,
    provider: RepositoryProvider,
    owner: &str,
    repo: &str,
) -> Option<OgReportSummary> {
    if let Some(report) = store
        .latest_og_summary(provider, owner, repo)
        .await
        .ok()
        .flatten()
    {
        return Some(report);
    }
    let (new_owner, new_repo) = store
        .redirect_target(provider, owner, repo)
        .await
        .ok()
        .flatten()?;
    store
        .latest_og_summary(provider, &new_owner, &new_repo)
        .await
        .ok()
        .flatten()
}

fn repo_cache_tag(provider: RepositoryProvider, report: &OgReportSummary) -> HeaderValue {
    let provider = match provider {
        RepositoryProvider::GitHub => "github",
        RepositoryProvider::GitLab => "gitlab",
    };
    HeaderValue::from_str(&repo_tag(provider, &report.owner, &report.repo)).expect("hex cache tag")
}

fn compare_cache_tag(left: &OgReportSummary, right: &OgReportSummary) -> HeaderValue {
    let left_tag = repo_tag("github", &left.owner, &left.repo);
    let right_tag = repo_tag("github", &right.owner, &right.repo);
    let value = if left_tag == right_tag {
        left_tag
    } else {
        format!("{left_tag},{right_tag}")
    };
    HeaderValue::from_str(&value).expect("hex cache tags")
}

pub async fn github(
    State(state): State<AppState>,
    Path((owner, repo)): Path<(String, String)>,
) -> Response {
    let generation = state.caches.generation();
    let latest_key = format!(
        "{generation}:github:{}:{}",
        owner.to_ascii_lowercase(),
        repo.to_ascii_lowercase()
    );
    if let Some(cached) = state.caches.og_latest.get(&latest_key).await {
        return cached_png_response(cached);
    }

    let store = state.coordinator.store();
    let report = resolve_og_summary(store, RepositoryProvider::GitHub, &owner, &repo).await;
    let is_fallback = report.is_none();
    let cache_tag = report
        .as_ref()
        .map(|report| repo_cache_tag(RepositoryProvider::GitHub, report));
    let png = render_or_cached_png(
        &state.caches,
        og_cache_key(RepositoryProvider::GitHub, &owner, &repo, report.as_ref()),
        move || render_png(&render_svg(report.as_ref())),
    )
    .await;
    let entry = CachedOgPng {
        png,
        cache_tag,
        is_fallback,
    };
    if !entry.png.is_empty() && generation == state.caches.generation() {
        state
            .caches
            .og_latest
            .insert(latest_key, entry.clone())
            .await;
    }
    cached_png_response(entry)
}

/// `GET /og/compare?left=owner/repo&right=owner/repo`: the share card of a
/// curated comparison. Both sides come from the same lookup the single-report
/// card uses, and the card falls back to the repo-less default when either
/// side has no cached report, so a share URL never fails to produce an image.
pub async fn compare(State(state): State<AppState>, Query(query): Query<CompareQuery>) -> Response {
    // Missing parameters are read as an empty slug, so a malformed share URL
    // still produces an image instead of a 400.
    let left = query.left.as_deref().and_then(parse_slug);
    let right = query.right.as_deref().and_then(parse_slug);
    let (Some(left), Some(right)) = (left, right) else {
        return og_fallback_response(&state.caches, DEFAULT_OG_CACHE_KEY.to_string(), move || {
            render_png(&render_svg(None))
        })
        .await;
    };
    let generation = state.caches.generation();
    let latest_key = format!(
        "{generation}:compare:{}/{}:{}/{}",
        left.0.to_ascii_lowercase(),
        left.1.to_ascii_lowercase(),
        right.0.to_ascii_lowercase(),
        right.1.to_ascii_lowercase()
    );
    if let Some(cached) = state.caches.og_latest.get(&latest_key).await {
        return cached_png_response(cached);
    }

    let store = state.coordinator.store();
    let (left_report, right_report) = tokio::join!(
        resolve_og_summary(store, RepositoryProvider::GitHub, &left.0, &left.1),
        resolve_og_summary(store, RepositoryProvider::GitHub, &right.0, &right.1),
    );
    let card = CompareCard::build(left_report.as_ref(), right_report.as_ref());
    let is_fallback = card.is_none();
    let cache_tag = match (left_report.as_ref(), right_report.as_ref()) {
        (Some(left), Some(right)) => Some(compare_cache_tag(left, right)),
        _ => None,
    };
    let png = render_or_cached_png(
        &state.caches,
        compare_cache_key(left_report.as_ref(), right_report.as_ref()),
        move || render_png(&render_compare_svg(card.as_deref())),
    )
    .await;
    let entry = CachedOgPng {
        png,
        cache_tag,
        is_fallback,
    };
    if !entry.png.is_empty() && generation == state.caches.generation() {
        state
            .caches
            .og_latest
            .insert(latest_key, entry.clone())
            .await;
    }
    cached_png_response(entry)
}

/// `GET /og/language/:slug`: the current language leaderboard, or the same
/// repo-less default card as a missing report when the leaderboard is absent
/// or temporarily unavailable.
pub async fn language(State(state): State<AppState>, Path(slug): Path<String>) -> Response {
    let generation = state.caches.generation();
    let latest_key = format!("{generation}:language:{slug}");
    if let Some(cached) = state.caches.og_latest.get(&latest_key).await {
        return cached_png_response(cached);
    }

    let card = load_language_card(&state, &slug).await;
    let is_fallback = card.is_none();
    let cache_key = card
        .as_ref()
        .map(language_cache_key)
        .unwrap_or_else(|| DEFAULT_OG_CACHE_KEY.to_string());
    let png = render_or_cached_png(&state.caches, cache_key, move || {
        Ok(match card.as_ref() {
            Some(card) => render_png(&render_language_svg(card))?,
            None => return render_png(&render_svg(None)),
        })
    })
    .await;
    let entry = CachedOgPng {
        png,
        cache_tag: None,
        is_fallback,
    };
    if !entry.png.is_empty() && generation == state.caches.generation() {
        state
            .caches
            .og_latest
            .insert(latest_key, entry.clone())
            .await;
    }
    cached_png_response(entry)
}

#[derive(Clone, Debug)]
struct LanguageCard {
    language: String,
    slug: String,
    repositories: i64,
    top: Vec<LanguageRepository>,
}

#[derive(Clone, Debug)]
struct LanguageRepository {
    full_name: String,
    code: i64,
    generated_at: String,
}

async fn load_language_card(state: &AppState, slug: &str) -> Option<LanguageCard> {
    if !crate::seo::is_language_slug(slug) {
        return None;
    }
    let index = crate::seo::cached_language_index(state).await.ok()?;
    let summary = index
        .index
        .languages
        .iter()
        .find(|entry| entry.slug == slug)?
        .clone();
    let rows = state
        .coordinator
        .store()
        .language_reports(
            &summary.language,
            crate::seo::MIN_INDEXABLE_REPORT_FILES as i64,
            3,
        )
        .await
        .ok()?;
    if rows.is_empty() {
        return None;
    }
    Some(LanguageCard {
        language: summary.language,
        slug: summary.slug,
        repositories: summary.repositories,
        top: rows
            .into_iter()
            .map(|row| LanguageRepository {
                full_name: format!("{}/{}", row.owner, row.repo),
                code: row.total_code,
                generated_at: row.generated_at,
            })
            .collect(),
    })
}

fn language_cache_key(card: &LanguageCard) -> String {
    let top = card
        .top
        .iter()
        .map(|repo| format!("{}:{}:{}", repo.full_name, repo.code, repo.generated_at))
        .collect::<Vec<_>>()
        .join("|");
    format!(
        "language:{}:{}:{}:{}",
        card.slug, card.language, card.repositories, top
    )
}

/// `GET /og/trending?date=YYYY-MM-DD&count=N&top=owner/repo,owner/repo`.
/// `top` may also be repeated. Invalid values are ignored, duplicate names
/// collapse case-insensitively, and at most three names reach the cache key.
pub async fn trending(State(state): State<AppState>, RawQuery(raw): RawQuery) -> Response {
    let card = normalize_trending_query(raw.as_deref());
    og_response(&state.caches, trending_cache_key(&card), move || {
        render_png(&render_trending_svg(&card))
    })
    .await
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct TrendingCard {
    date: Option<String>,
    count: Option<u64>,
    top: Vec<String>,
}

fn normalize_trending_query(raw: Option<&str>) -> TrendingCard {
    let mut card = TrendingCard::default();
    let mut seen = std::collections::HashSet::new();
    for (key, value) in url::form_urlencoded::parse(raw.unwrap_or("").as_bytes()) {
        match key.as_ref() {
            "date" => {
                if value.len() == 10
                    && chrono::NaiveDate::parse_from_str(&value, "%Y-%m-%d").is_ok()
                {
                    card.date = Some(value.into_owned());
                }
            }
            "count" => {
                if let Ok(count) = value.parse::<u64>() {
                    if count <= 1_000_000 {
                        card.count = Some(count);
                    }
                }
            }
            "top" => {
                for candidate in value.split(',') {
                    if card.top.len() == 3 {
                        break;
                    }
                    if let Some((owner, repo)) = parse_slug(candidate) {
                        let full_name = format!("{owner}/{repo}");
                        if seen.insert(full_name.to_ascii_lowercase()) {
                            card.top.push(full_name);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    card
}

fn trending_cache_key(card: &TrendingCard) -> String {
    format!(
        "trending:{}:{}:{}",
        card.date.as_deref().unwrap_or(""),
        card.count
            .map(|count| count.to_string())
            .unwrap_or_default(),
        card.top.join(",")
    )
}

#[derive(Deserialize)]
pub struct CompareQuery {
    #[serde(default)]
    left: Option<String>,
    #[serde(default)]
    right: Option<String>,
}

/// `owner/repo` with GitHub's path characters only, so a query string can
/// never place markup or a foreign host in the card.
fn parse_slug(value: &str) -> Option<(String, String)> {
    let (owner, repo) = value.split_once('/')?;
    let valid = |part: &str| {
        !part.is_empty()
            && part.len() <= 100
            && part
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || "_.-".contains(ch))
    };
    (valid(owner) && valid(repo)).then(|| (owner.to_string(), repo.to_string()))
}

/// Both sides of a comparison card, reduced to what the image shows.
pub struct CompareCard {
    left: CompareSide,
    right: CompareSide,
}

struct CompareSide {
    full_name: String,
    code: usize,
    lines: usize,
    files: usize,
    top_language: Option<(String, f64)>,
}

impl CompareCard {
    /// `None` unless both sides have a report: a comparison of one
    /// repository is not a comparison.
    fn build(left: Option<&OgReportSummary>, right: Option<&OgReportSummary>) -> Option<Box<Self>> {
        let side = |report: &OgReportSummary| {
            let top = report
                .languages
                .iter()
                .max_by_key(|language| language.stats.code)
                .filter(|language| language.stats.code > 0)
                .map(|language| {
                    (
                        language.name.clone(),
                        language.stats.code as f64 / report.total.code.max(1) as f64 * 100.0,
                    )
                });
            CompareSide {
                full_name: format!("{}/{}", report.owner, report.repo),
                code: report.total.code,
                lines: report.total.lines,
                files: report.total.files,
                top_language: top,
            }
        };
        Some(Box::new(Self {
            left: side(left?),
            right: side(right?),
        }))
    }
}

/// `compare:owner/repo:commit:owner/repo:commit`. Like the single-report key,
/// the commits are part of it, so a cached PNG can never disagree with the
/// reports it was rendered from.
fn compare_cache_key(left: Option<&OgReportSummary>, right: Option<&OgReportSummary>) -> String {
    let side = |report: Option<&OgReportSummary>| {
        report
            .map(|report| {
                format!(
                    "{}/{}:{}",
                    report.owner.to_ascii_lowercase(),
                    report.repo.to_ascii_lowercase(),
                    report.commit_sha
                )
            })
            .unwrap_or_default()
    };
    format!("compare:{}:{}", side(left), side(right))
}

pub async fn gitlab(State(state): State<AppState>, Path(path): Path<String>) -> Response {
    let segments: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    let Some((repo, owner_parts)) = segments.split_last() else {
        return og_fallback_response(&state.caches, DEFAULT_OG_CACHE_KEY.to_string(), move || {
            render_png(&render_svg(None))
        })
        .await;
    };
    let owner = owner_parts.join("/");
    let generation = state.caches.generation();
    let latest_key = format!(
        "{generation}:gitlab:{}:{}",
        owner.to_ascii_lowercase(),
        repo.to_ascii_lowercase()
    );
    if let Some(cached) = state.caches.og_latest.get(&latest_key).await {
        return cached_png_response(cached);
    }

    let report = state
        .coordinator
        .store()
        .latest_og_summary(RepositoryProvider::GitLab, &owner, repo)
        .await
        .ok()
        .flatten();
    let is_fallback = report.is_none();
    let cache_tag = report
        .as_ref()
        .map(|report| repo_cache_tag(RepositoryProvider::GitLab, report));
    let png = render_or_cached_png(
        &state.caches,
        og_cache_key(RepositoryProvider::GitLab, &owner, repo, report.as_ref()),
        move || render_png(&render_svg(report.as_ref())),
    )
    .await;
    let entry = CachedOgPng {
        png,
        cache_tag,
        is_fallback,
    };
    if !entry.png.is_empty() && generation == state.caches.generation() {
        state
            .caches
            .og_latest
            .insert(latest_key, entry.clone())
            .await;
    }
    cached_png_response(entry)
}

/// Key used for the repo-less fallback card, which is identical for every miss.
const DEFAULT_OG_CACHE_KEY: &str = "__default__";

/// `provider:owner:repo:commit_sha`. Owner and repo come from the canonical
/// stored report and are lowercased so mixed-case URLs share one rasterized
/// entry; because the commit sha is part of the key, a cached PNG can never
/// disagree with the report it was rendered from.
fn og_cache_key(
    provider: RepositoryProvider,
    owner: &str,
    repo: &str,
    report: Option<&OgReportSummary>,
) -> String {
    let Some(report) = report else {
        return DEFAULT_OG_CACHE_KEY.to_string();
    };
    let provider = match provider {
        RepositoryProvider::GitHub => "github",
        RepositoryProvider::GitLab => "gitlab",
    };
    let _ = (owner, repo);
    format!(
        "{provider}:{}:{}:{}",
        report.owner.to_ascii_lowercase(),
        report.repo.to_ascii_lowercase(),
        report.commit_sha
    )
}

/// Rasterizing 1200x630 and PNG-encoding it takes single-digit milliseconds of
/// pure CPU. Running that inline would park a tokio worker for the whole time,
/// so it is handed to the blocking pool instead — and, once rendered, the bytes
/// are memoized (and coalesced via `try_get_with`) so concurrent and repeat
/// traffic for the same commit key never rasterizes more than once.
async fn render_or_cached_png<F>(caches: &AppCaches, cache_key: String, render: F) -> Bytes
where
    F: FnOnce() -> anyhow::Result<Vec<u8>> + Send + 'static,
{
    match caches
        .og_png
        .try_get_with(cache_key, async {
            let png = tokio::task::spawn_blocking(render)
                .await
                .map_err(anyhow::Error::from)
                .and_then(|result| result)?;
            anyhow::ensure!(!png.is_empty(), "rendered og png was empty");
            anyhow::Ok(Bytes::from(png))
        })
        .await
    {
        Ok(png) => png,
        Err(error) => {
            tracing::warn!(%error, "failed to render og image");
            Bytes::new()
        }
    }
}

const OG_CACHE_CONTROL: &str = "public, max-age=300, s-maxage=86400, stale-while-revalidate=3600";
const OG_FALLBACK_CACHE_CONTROL: &str = "public, max-age=60, s-maxage=60";

async fn og_response<F>(caches: &AppCaches, cache_key: String, render: F) -> Response
where
    F: FnOnce() -> anyhow::Result<Vec<u8>> + Send + 'static,
{
    png_response(render_or_cached_png(caches, cache_key, render).await)
}

async fn og_fallback_response<F>(caches: &AppCaches, cache_key: String, render: F) -> Response
where
    F: FnOnce() -> anyhow::Result<Vec<u8>> + Send + 'static,
{
    cached_png_response(CachedOgPng {
        png: render_or_cached_png(caches, cache_key, render).await,
        cache_tag: None,
        is_fallback: true,
    })
}

fn png_response(png: Bytes) -> Response {
    cached_png_response(CachedOgPng {
        png,
        cache_tag: None,
        is_fallback: false,
    })
}

fn cached_png_response(entry: CachedOgPng) -> Response {
    if entry.png.is_empty() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [
                (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            "OG image temporarily unavailable",
        )
            .into_response();
    }
    let cache_control = if entry.is_fallback {
        OG_FALLBACK_CACHE_CONTROL
    } else {
        OG_CACHE_CONTROL
    };
    let mut response = (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "image/png"),
            (header::CACHE_CONTROL, cache_control),
        ],
        entry.png,
    )
        .into_response();
    if let Some(cache_tag) = entry.cache_tag {
        response.headers_mut().insert("cache-tag", cache_tag);
    }
    response
}

fn render_png(svg: &str) -> anyhow::Result<Vec<u8>> {
    rasterize(svg, &embedded_fonts())?
        .encode_png()
        .map_err(|error| anyhow::anyhow!("failed to encode png: {error}"))
}

/// usvg 0.51 resolves fonts through `Resolvers`, and its default carries none:
/// text is dropped without an error, so every parse must pass the embedded faces.
fn embedded_fonts() -> resvg::usvg::FontdbResolver {
    let fontdb = fontdb();
    resvg::usvg::FontdbResolver::new(move || fontdb)
}

fn rasterize(
    svg: &str,
    font: &dyn resvg::usvg::FontResolver,
) -> anyhow::Result<resvg::tiny_skia::Pixmap> {
    let options = resvg::usvg::Options {
        font_family: OG_FONT_FAMILY.to_string(),
        ..Default::default()
    };
    let resolvers = resvg::usvg::Resolvers {
        font,
        ..Default::default()
    };
    let tree = resvg::usvg::Tree::from_str(svg, &options, &resolvers)?;
    let mut pixmap = resvg::tiny_skia::Pixmap::new(1200, 630)
        .ok_or_else(|| anyhow::anyhow!("failed to allocate pixmap"))?;
    resvg::render(
        &tree,
        resvg::tiny_skia::Transform::identity(),
        &mut pixmap.as_mut(),
    );
    Ok(pixmap)
}

fn render_svg(report: Option<&OgReportSummary>) -> String {
    let (repo, ref_line, total, code, comments, blanks, languages) = match report {
        Some(report) => (
            format!("{}/{}", report.owner, report.repo),
            format!(
                "{} / {} / {}ms",
                report.ref_name,
                report.commit_sha.chars().take(12).collect::<String>(),
                report.duration_ms
            ),
            format_number(report.total.lines),
            format_number(report.total.code),
            format_number(report.total.comments),
            format_number(report.total.blanks),
            report.languages.iter().take(5).cloned().collect::<Vec<_>>(),
        ),
        None => (
            "OctoCounts".to_string(),
            "public repository SLOC reports".to_string(),
            "actual".to_string(),
            "code".to_string(),
            "comments".to_string(),
            "blanks".to_string(),
            Vec::new(),
        ),
    };

    let bars = if languages.is_empty() {
        r#"<text x="760" y="278" class="muted">paste a public GitHub or GitLab repo</text>
<text x="760" y="324" class="muted">count files, code, comments, blanks</text>
<text x="760" y="370" class="accent">no clone required</text>"#
            .to_string()
    } else {
        let max = languages
            .iter()
            .map(|language| language.stats.code)
            .max()
            .unwrap_or(1)
            .max(1);
        languages
            .iter()
            .enumerate()
            .map(|(index, language)| {
                let y = 206 + index * 62;
                let width = ((language.stats.code as f64 / max as f64) * 260.0).max(6.0);
                format!(
                    r##"<text x="760" y="{label_y}" class="row">{name}</text>
<rect x="760" y="{bar_y}" width="300" height="15" fill="#152116" />
<rect x="760" y="{bar_y}" width="{width:.1}" height="15" fill="{color}" />
<text x="1082" y="{label_y}" class="row end">{value}</text>"##,
                    label_y = y,
                    bar_y = y + 15,
                    name = escape_xml(&language.name),
                    width = width,
                    color = language_color(&language.name),
                    value = format_number(language.stats.code)
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    };

    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<style>
  text {{ font-family: "DejaVu Sans Mono", "Menlo", monospace; fill: #e8f5e1; }}
  .muted {{ fill: #8ca18c; font-size: 18px; }}
  .accent {{ fill: #78ff5b; font-size: 18px; }}
  .repo {{ font-size: 34px; font-weight: 700; }}
  .big {{ font-size: 88px; font-weight: 700; }}
  .label {{ fill: #78ff5b; font-size: 24px; font-weight: 700; }}
  .stat {{ font-size: 26px; }}
  .row {{ font-size: 18px; }}
  .end {{ text-anchor: end; }}
</style>
<rect width="1200" height="630" fill="#050a06" />
<circle cx="1020" cy="105" r="230" fill="#0f2510" opacity="0.55" />
<rect x="46" y="46" width="1108" height="538" fill="#081108" stroke="#2b3b2c" />
<rect x="46" y="46" width="1108" height="54" fill="#0d170f" stroke="#2b3b2c" />
<circle cx="78" cy="73" r="8" fill="#ff5f56" />
<circle cx="104" cy="73" r="8" fill="#d29922" />
<circle cx="130" cy="73" r="8" fill="#78ff5b" />
<text x="1086" y="80" class="muted end">octocounts.com</text>
<text x="88" y="158" class="repo">{repo}</text>
<text x="88" y="196" class="muted">{ref_line}</text>
<text x="88" y="286" class="label">TOTAL LINES</text>
<text x="88" y="374" class="big">{total}</text>
<text x="92" y="464" class="stat">code</text>
<text x="360" y="464" class="stat end">{code}</text>
<text x="92" y="510" class="muted">comments</text>
<text x="360" y="510" class="muted end">{comments}</text>
<text x="92" y="552" class="muted">blanks</text>
<text x="360" y="552" class="muted end">{blanks}</text>
<rect x="722" y="138" width="386" height="394" fill="#060b07" stroke="#2b3b2c" />
<text x="760" y="174" class="label">TOP LANGUAGES</text>
{bars}
</svg>"##,
        repo = escape_xml(&truncate(&repo, 42)),
        ref_line = escape_xml(&truncate(&ref_line, 58)),
        total = escape_xml(&total),
        code = escape_xml(&code),
        comments = escape_xml(&comments),
        blanks = escape_xml(&blanks),
        bars = bars
    )
}

/// The comparison card: both repositories side by side, code lines as the
/// headline figure, a bar sized against the larger side. Without two reports
/// it is the repo-less default card, like a single-report miss.
fn render_compare_svg(card: Option<&CompareCard>) -> String {
    let Some(card) = card else {
        return render_svg(None);
    };
    // DejaVu Sans Mono advances 0.602 em, so a name at 24px fits 31
    // characters in a panel and a 34px title fits 50 across the card.
    let title = truncate(
        &format!("{} vs {}", card.left.full_name, card.right.full_name),
        50,
    );
    let larger = card.left.code.max(card.right.code).max(1);
    let panel = |side: &CompareSide, x: i32| {
        let bar = ((side.code as f64 / larger as f64) * 440.0).max(6.0);
        let language = side
            .top_language
            .as_ref()
            .map(|(name, share)| format!("{} {:.1}%", name, share))
            .unwrap_or_else(|| "no language counted".to_string());
        format!(
            r##"<rect x="{x}" y="240" width="496" height="290" fill="#060b07" stroke="#2b3b2c" />
<text x="{x36}" y="284" class="side">{name}</text>
<text x="{x36}" y="376" class="big">{code}</text>
<text x="{x36}" y="406" class="muted">code lines</text>
<rect x="{x36}" y="430" width="440" height="15" fill="#152116" />
<rect x="{x36}" y="430" width="{bar:.1}" height="15" fill="#78ff5b" />
<text x="{x36}" y="484" class="row">{lines} total lines · {files} files</text>
<text x="{x36}" y="514" class="row">{language}</text>"##,
            x36 = x + 36,
            name = escape_xml(&truncate(&side.full_name, 31)),
            code = escape_xml(&format_number(side.code)),
            lines = escape_xml(&format_number(side.lines)),
            files = escape_xml(&format_number(side.files)),
            language = escape_xml(&truncate(&language, 42)),
        )
    };

    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<style>
  text {{ font-family: "DejaVu Sans Mono", "Menlo", monospace; fill: #e8f5e1; }}
  .muted {{ fill: #8ca18c; font-size: 18px; }}
  .title {{ font-size: 34px; font-weight: 700; }}
  .side {{ font-size: 24px; font-weight: 700; }}
  .big {{ font-size: 64px; font-weight: 700; fill: #78ff5b; }}
  .row {{ font-size: 18px; }}
  .end {{ text-anchor: end; }}
</style>
<rect width="1200" height="630" fill="#050a06" />
<rect x="46" y="46" width="1108" height="538" fill="#081108" stroke="#2b3b2c" />
<rect x="46" y="46" width="1108" height="54" fill="#0d170f" stroke="#2b3b2c" />
<circle cx="78" cy="73" r="8" fill="#ff5f56" />
<circle cx="104" cy="73" r="8" fill="#d29922" />
<circle cx="130" cy="73" r="8" fill="#78ff5b" />
<text x="1086" y="80" class="muted end">octocounts.com</text>
<text x="88" y="166" class="title">{title}</text>
<text x="88" y="204" class="muted">source lines of code, counted with tokei under the same rules</text>
{left}{right}
</svg>"##,
        title = escape_xml(&title),
        left = panel(&card.left, 88),
        right = panel(&card.right, 616),
    )
}

fn render_language_svg(card: &LanguageCard) -> String {
    let title = format!("{} — Largest GitHub Repositories", card.language);
    let rows = card
        .top
        .iter()
        .enumerate()
        .map(|(index, repo)| {
            let y = 278 + index as i32 * 82;
            format!(
                r##"<text x="104" y="{y}" class="rank">#{rank}</text>
<text x="176" y="{y}" class="row">{name}</text>
<text x="1080" y="{y}" class="code end">{code} SLOC</text>
<rect x="104" y="{line_y}" width="976" height="1" fill="#2b3b2c" />"##,
                rank = index + 1,
                name = escape_xml(&truncate(&repo.full_name, 48)),
                code = escape_xml(&format_number(repo.code)),
                line_y = y + 28,
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<style>
  text {{ font-family: "DejaVu Sans Mono", "Menlo", monospace; fill: #e8f5e1; }}
  .muted {{ fill: #8ca18c; font-size: 18px; }}
  .title {{ font-size: 34px; font-weight: 700; }}
  .count {{ fill: #78ff5b; font-size: 22px; font-weight: 700; }}
  .rank {{ fill: #78ff5b; font-size: 22px; }}
  .row {{ font-size: 22px; }}
  .code {{ fill: #78ff5b; font-size: 20px; }}
  .end {{ text-anchor: end; }}
</style>
<rect width="1200" height="630" fill="#050a06" />
<circle cx="1020" cy="105" r="230" fill="#0f2510" opacity="0.55" />
<rect x="46" y="46" width="1108" height="538" fill="#081108" stroke="#2b3b2c" />
<rect x="46" y="46" width="1108" height="54" fill="#0d170f" stroke="#2b3b2c" />
<circle cx="78" cy="73" r="8" fill="#ff5f56" />
<circle cx="104" cy="73" r="8" fill="#d29922" />
<circle cx="130" cy="73" r="8" fill="#78ff5b" />
<text x="1086" y="80" class="muted end">octocounts.com</text>
<text x="88" y="158" class="title">{title}</text>
<text x="88" y="204" class="count">{repositories} repositories indexed · Top 3 by code lines</text>
{rows}
<text x="88" y="552" class="muted">octocounts.com/languages/{slug}</text>
</svg>"##,
        title = escape_xml(&truncate(&title, 52)),
        repositories = escape_xml(&format_number(card.repositories)),
        rows = rows,
        slug = escape_xml(&card.slug),
    )
}

fn render_trending_svg(card: &TrendingCard) -> String {
    let subtitle = card.date.as_deref().unwrap_or("Daily GitHub snapshot");
    let count = card
        .count
        .map(|count| format!("{} repositories in snapshot", format_number(count)))
        .unwrap_or_else(|| "Daily SLOC report links".to_string());
    let rows = if card.top.is_empty() {
        r#"<text x="104" y="310" class="row">Repositories ranked by GitHub Trending</text>
<text x="104" y="374" class="muted">Source lines counted with tokei at pinned commits</text>
<text x="104" y="438" class="accent">octocounts.com/trending</text>"#
            .to_string()
    } else {
        card.top
            .iter()
            .enumerate()
            .map(|(index, repo)| {
                let y = 300 + index as i32 * 78;
                format!(
                    r##"<text x="104" y="{y}" class="rank">#{rank}</text>
<text x="176" y="{y}" class="row">{repo}</text>
<rect x="104" y="{line_y}" width="976" height="1" fill="#2b3b2c" />"##,
                    rank = index + 1,
                    repo = escape_xml(&truncate(repo, 62)),
                    line_y = y + 24,
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<style>
  text {{ font-family: "DejaVu Sans Mono", "Menlo", monospace; fill: #e8f5e1; }}
  .muted {{ fill: #8ca18c; font-size: 18px; }}
  .accent {{ fill: #78ff5b; font-size: 18px; }}
  .title {{ font-size: 36px; font-weight: 700; }}
  .subtitle {{ fill: #78ff5b; font-size: 22px; }}
  .rank {{ fill: #78ff5b; font-size: 22px; }}
  .row {{ font-size: 24px; }}
  .end {{ text-anchor: end; }}
</style>
<rect width="1200" height="630" fill="#050a06" />
<circle cx="1020" cy="105" r="230" fill="#0f2510" opacity="0.55" />
<rect x="46" y="46" width="1108" height="538" fill="#081108" stroke="#2b3b2c" />
<rect x="46" y="46" width="1108" height="54" fill="#0d170f" stroke="#2b3b2c" />
<circle cx="78" cy="73" r="8" fill="#ff5f56" />
<circle cx="104" cy="73" r="8" fill="#d29922" />
<circle cx="130" cy="73" r="8" fill="#78ff5b" />
<text x="1086" y="80" class="muted end">octocounts.com</text>
<text x="88" y="158" class="title">GitHub Trending — Daily SLOC Snapshots</text>
<text x="88" y="208" class="subtitle">{subtitle} · {count}</text>
{rows}
<text x="88" y="552" class="muted">octocounts.com/trending</text>
</svg>"##,
        subtitle = escape_xml(subtitle),
        count = escape_xml(&count),
        rows = rows,
    )
}

fn language_color(name: &str) -> &'static str {
    match name.to_ascii_lowercase().as_str() {
        "rust" => "#dea584",
        "typescript" => "#3178c6",
        "javascript" => "#f1e05a",
        "python" => "#3572a5",
        "go" => "#00add8",
        "java" => "#b07219",
        "c" => "#555555",
        "c++" => "#f34b7d",
        "html" => "#e34c26",
        "css" => "#563d7c",
        _ => "#78ff5b",
    }
}

fn truncate(value: &str, max_chars: usize) -> String {
    if value.chars().count() <= max_chars {
        return value.to_string();
    }
    let mut out = value
        .chars()
        .take(max_chars.saturating_sub(1))
        .collect::<String>();
    out.push('…');
    out
}

fn escape_xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn format_number(value: impl std::fmt::Display) -> String {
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
    use http_body_util::BodyExt;

    use super::*;

    fn default_render() -> anyhow::Result<Vec<u8>> {
        render_png(&render_svg(None))
    }

    async fn body_bytes(response: Response) -> Bytes {
        response.into_body().collect().await.unwrap().to_bytes()
    }

    #[test]
    fn og_cache_key_pins_provider_owner_repo_and_commit() {
        assert_eq!(
            og_cache_key(RepositoryProvider::GitHub, "acme", "widget", None),
            DEFAULT_OG_CACHE_KEY,
        );
        assert_eq!(
            og_cache_key(RepositoryProvider::GitLab, "acme", "widget", None),
            DEFAULT_OG_CACHE_KEY,
        );
        let summary = OgReportSummary {
            owner: "Octo".to_string(),
            repo: "Count".to_string(),
            ref_name: "main".to_string(),
            commit_sha: "abc123".to_string(),
            duration_ms: 10,
            total: crate::models::LanguageStats::default(),
            languages: Vec::new(),
        };
        assert_eq!(
            og_cache_key(RepositoryProvider::GitHub, "OCTO", "COUNT", Some(&summary)),
            "github:octo:count:abc123",
        );
        assert_eq!(
            og_cache_key(RepositoryProvider::GitHub, "octo", "count", Some(&summary)),
            "github:octo:count:abc123",
        );
        assert_eq!(
            compare_cache_key(Some(&summary), Some(&summary)),
            "compare:octo/count:abc123:octo/count:abc123",
        );
    }

    #[test]
    fn fallback_og_uses_short_ttl_and_populated_emits_cache_tag() {
        let fallback = cached_png_response(CachedOgPng {
            png: Bytes::from_static(b"png"),
            cache_tag: None,
            is_fallback: true,
        });
        assert_eq!(
            fallback
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("public, max-age=60, s-maxage=60"),
        );
        assert!(fallback.headers().get("cache-tag").is_none());

        let summary = OgReportSummary {
            owner: "Octo".to_string(),
            repo: "Count".to_string(),
            ref_name: "main".to_string(),
            commit_sha: "abc123".to_string(),
            duration_ms: 10,
            total: crate::models::LanguageStats::default(),
            languages: Vec::new(),
        };
        let other = OgReportSummary {
            owner: "Rust-Lang".to_string(),
            repo: "Rust".to_string(),
            ..summary.clone()
        };
        let populated = cached_png_response(CachedOgPng {
            png: Bytes::from_static(b"png"),
            cache_tag: Some(repo_cache_tag(RepositoryProvider::GitHub, &summary)),
            is_fallback: false,
        });
        assert_eq!(
            populated
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some(OG_CACHE_CONTROL),
        );
        assert_eq!(
            populated
                .headers()
                .get("cache-tag")
                .and_then(|value| value.to_str().ok()),
            Some(repo_tag("github", "Octo", "Count").as_str()),
        );

        let compare_tag = compare_cache_tag(&summary, &other);
        assert_eq!(
            compare_tag.to_str().unwrap(),
            format!(
                "{},{}",
                repo_tag("github", "Octo", "Count"),
                repo_tag("github", "Rust-Lang", "Rust")
            )
        );
        assert_eq!(
            compare_cache_tag(&summary, &summary).to_str().unwrap(),
            repo_tag("github", "Octo", "Count")
        );
    }

    /// A cache hit must short-circuit rendering entirely, so a sentinel value
    /// under the key comes back verbatim instead of a freshly drawn PNG.
    #[tokio::test]
    async fn cached_png_is_served_without_rendering() {
        let caches = AppCaches::new();
        let key = "github:acme:widget:deadbeef".to_string();
        let sentinel = Bytes::from_static(b"not-really-a-png");
        caches.og_png.insert(key.clone(), sentinel.clone()).await;

        let response = og_response(&caches, key, default_render).await;
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("image/png"),
        );
        assert_eq!(body_bytes(response).await, sentinel);
    }

    #[tokio::test]
    async fn rendered_png_is_memoized_under_its_key() {
        let caches = AppCaches::new();
        let key = "github:acme:widget:cafebabe".to_string();
        assert!(caches.og_png.get(&key).await.is_none());

        let first = body_bytes(og_response(&caches, key.clone(), default_render).await).await;
        assert_eq!(&first[..8], b"\x89PNG\r\n\x1a\n");

        let cached = caches.og_png.get(&key).await.expect("png was memoized");
        assert_eq!(cached, first);

        let second = body_bytes(og_response(&caches, key, default_render).await).await;
        assert_eq!(second, first);
    }

    #[test]
    fn render_png_is_deterministic_across_calls() {
        let first = default_render().expect("first render");
        let second = default_render().expect("second render");
        assert!(!first.is_empty(), "rendered png must not be empty");
        assert_eq!(&first[..8], b"\x89PNG\r\n\x1a\n", "output must be a png");
        assert_eq!(first, second, "repeated renders must be byte-identical");
    }

    #[tokio::test]
    async fn empty_png_is_retryable_and_never_cached() {
        let response = png_response(Bytes::new());
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            response
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-store"),
        );
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("text/plain; charset=utf-8"),
        );
        assert_eq!(
            body_bytes(response).await,
            Bytes::from_static(b"OG image temporarily unavailable"),
        );
    }

    #[test]
    fn language_and_trending_cards_escape_svg_text() {
        let language = LanguageCard {
            language: "Rust</text><script>alert(1)</script>".to_string(),
            slug: "rust".to_string(),
            repositories: 12,
            top: vec![LanguageRepository {
                full_name: "owner/<repo>&fork".to_string(),
                code: 123_456,
                generated_at: "2026-12-08T00:00:00Z".to_string(),
            }],
        };
        let svg = render_language_svg(&language);
        assert!(svg.contains("Rust&lt;/text&gt;&lt;script&gt;"));
        assert!(svg.contains("owner/&lt;repo&gt;&amp;fork"));
        assert!(!svg.contains("<script>alert(1)</script>"));

        let trending = TrendingCard {
            date: Some("2026-12-08".to_string()),
            count: Some(1),
            top: vec!["owner/<repo>&fork".to_string()],
        };
        let svg = render_trending_svg(&trending);
        assert!(svg.contains("owner/&lt;repo&gt;&amp;fork"));
        assert!(!svg.contains("owner/<repo>"));
    }

    #[test]
    fn language_and_trending_cards_render_non_empty_pngs() {
        let language = LanguageCard {
            language: "Rust".to_string(),
            slug: "rust".to_string(),
            repositories: 187,
            top: vec![LanguageRepository {
                full_name: "rust-lang/rust".to_string(),
                code: 2_306_821,
                generated_at: "2026-12-08T00:00:00Z".to_string(),
            }],
        };
        for svg in [
            render_language_svg(&language),
            render_trending_svg(&TrendingCard::default()),
            render_trending_svg(&TrendingCard {
                date: Some("2026-12-08".to_string()),
                count: Some(25),
                top: vec!["rust-lang/rust".to_string()],
            }),
        ] {
            let png = render_png(&svg).expect("card renders");
            assert!(!png.is_empty());
            assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        }
    }

    /// The title-bar wordmark is right-aligned at its `x` so the text cannot
    /// overflow the card the way a left-anchored `<text>` at `x=1086` does;
    /// every other card already anchors it with `.end`.
    #[test]
    fn trending_card_right_aligns_the_title_bar_wordmark() {
        let svg = render_trending_svg(&TrendingCard {
            date: Some("2026-12-08".to_string()),
            count: Some(25),
            top: vec!["rust-lang/rust".to_string()],
        });
        assert!(svg.contains(".end { text-anchor: end; }"));
        assert!(svg.contains(r#"<text x="1086" y="80" class="muted end">octocounts.com</text>"#));
        // Only the wordmark is right-anchored; the rows keep their left edge.
        assert!(!svg.contains(r#"class="row end""#));
    }

    #[test]
    fn trending_parameters_are_validated_and_cache_keys_normalized() {
        let invalid = normalize_trending_query(Some(
            "date=2026-02-30&count=-1&top=https%3A%2F%2Fevil.example%2Fx",
        ));
        assert_eq!(invalid, TrendingCard::default());
        assert_eq!(
            trending_cache_key(&invalid),
            trending_cache_key(&TrendingCard::default())
        );

        let first = normalize_trending_query(Some(
            "date=2026-12-08&count=25&top=rust-lang%2Frust,tokio-rs%2Ftokio&top=RUST-LANG%2FRUST",
        ));
        let second = normalize_trending_query(Some(
            "count=25&top=rust-lang%2Frust&date=2026-12-08&top=tokio-rs%2Ftokio",
        ));
        assert_eq!(first, second);
        assert_eq!(first.top, ["rust-lang/rust", "tokio-rs/tokio"]);
        assert_eq!(trending_cache_key(&first), trending_cache_key(&second));

        let capped = normalize_trending_query(Some("top=a/one,b/two,c/three,d/four&count=1000001"));
        assert_eq!(capped.top, ["a/one", "b/two", "c/three"]);
        assert_eq!(capped.count, None);
    }

    #[test]
    fn embedded_font_is_the_only_source() {
        let db = fontdb();
        assert_eq!(db.len(), 2, "only the two embedded DejaVu faces are loaded");
        assert!(db
            .faces()
            .all(|face| face.families.iter().any(|(name, _)| name == OG_FONT_FAMILY)));
    }

    /// usvg drops text without an error when a resolver has no fonts, so a
    /// resolver wiring mistake would ship silent cards. The embedded fonts
    /// must add ink to the default card.
    #[test]
    fn embedded_fonts_render_text() {
        let svg = render_svg(None);
        let with_fonts = rasterize(&svg, &embedded_fonts()).expect("card renders");
        let without_fonts = rasterize(&svg, &resvg::usvg::FontdbResolver::default())
            .expect("card renders without fonts");
        let text_pixels = with_fonts
            .data()
            .as_chunks::<4>()
            .0
            .iter()
            .zip(without_fonts.data().as_chunks::<4>().0)
            .filter(|&(a, b)| a != b)
            .count();
        assert!(
            text_pixels > 10_000,
            "expected text in the card, found {text_pixels} differing pixels"
        );
    }
}
