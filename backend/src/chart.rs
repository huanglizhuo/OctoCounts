use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use chrono::NaiveDate;

use crate::{
    api::{is_repo_part, AppState},
    index_policy,
    models::{LanguageStats, RepositoryProvider},
};

const CHART_CACHE: &str = "public, max-age=300, s-maxage=86400, stale-while-revalidate=3600";

#[derive(Debug, Default, serde::Deserialize)]
pub struct ChartQuery {
    theme: Option<String>,
    metric: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Theme {
    Light,
    Dark,
}

impl Theme {
    fn from_query(value: Option<&str>) -> Self {
        match value {
            Some("dark") => Self::Dark,
            _ => Self::Light,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Metric {
    Lines,
    Code,
}

impl Metric {
    fn from_query(value: Option<&str>) -> Self {
        match value {
            Some("code") => Self::Code,
            _ => Self::Lines,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Lines => "total lines",
            Self::Code => "code lines",
        }
    }

    fn value(self, total: &LanguageStats) -> i64 {
        match self {
            Self::Lines => total.lines as i64,
            Self::Code => total.code as i64,
        }
    }
}

pub async fn sloc_history_chart(
    State(state): State<AppState>,
    Path((owner, repo_path)): Path<(String, String)>,
    Query(query): Query<ChartQuery>,
) -> Response {
    let repo = repo_path.strip_suffix(".svg").unwrap_or(&repo_path);
    if !is_repo_part(&owner) || !is_repo_part(repo) {
        return svg_response(
            StatusCode::BAD_REQUEST,
            render_chart(&owner, repo, &[], None, Theme::Light, Metric::Lines),
            "no-store",
        );
    }

    let theme = Theme::from_query(query.theme.as_deref());
    let metric = Metric::from_query(query.metric.as_deref());
    let generation = state.caches.generation();
    let cache_key = format!(
        "sloc-history-chart:{generation}:{}:{}:{theme:?}:{metric:?}",
        owner.to_ascii_lowercase(),
        repo.to_ascii_lowercase()
    );
    if let Some(svg) = state.caches.badge_svg.get(&cache_key).await {
        return svg_response(StatusCode::OK, svg, CHART_CACHE);
    }

    let store = state.coordinator.store();
    let provider = RepositoryProvider::GitHub;
    let (history, card) = tokio::join!(
        store.sloc_chart_history(provider, &owner, repo),
        store.latest_report_card(provider, &owner, repo)
    );
    let (history, card) = match (history, card) {
        (Ok(history), Ok(card)) => (history, card),
        _ => {
            return svg_response(
                StatusCode::SERVICE_UNAVAILABLE,
                render_chart(&owner, repo, &[], None, theme, metric),
                "no-store",
            )
        }
    };

    let (history, card) = if history.is_empty() && card.is_none() {
        match store.redirect_target(provider, &owner, repo).await {
            Ok(Some((new_owner, new_repo))) => {
                let (history, card) = tokio::join!(
                    store.sloc_chart_history(provider, &new_owner, &new_repo),
                    store.latest_report_card(provider, &new_owner, &new_repo)
                );
                match (history, card) {
                    (Ok(history), Ok(card)) => (history, card),
                    _ => {
                        return svg_response(
                            StatusCode::SERVICE_UNAVAILABLE,
                            render_chart(&owner, repo, &[], None, theme, metric),
                            "no-store",
                        )
                    }
                }
            }
            Ok(None) => (history, card),
            Err(_) => {
                return svg_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    render_chart(&owner, repo, &[], None, theme, metric),
                    "no-store",
                )
            }
        }
    } else {
        (history, card)
    };

    let (chart_owner, chart_repo) = card
        .as_ref()
        .map(|card| (card.owner.as_str(), card.repo.as_str()))
        .unwrap_or((owner.as_str(), repo));
    let svg = render_chart(
        chart_owner,
        chart_repo,
        &history,
        card.as_ref().map(|card| &card.total),
        theme,
        metric,
    );
    if generation == state.caches.generation() {
        state.caches.badge_svg.insert(cache_key, svg.clone()).await;
    }
    svg_response(StatusCode::OK, svg, CHART_CACHE)
}

fn svg_response(status: StatusCode, body: String, cache_control: &'static str) -> Response {
    let mut response = (status, body).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("image/svg+xml; charset=utf-8"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    index_policy::set_noindex(headers);
    response
}

fn render_chart(
    owner: &str,
    repo: &str,
    points: &[(NaiveDate, i64)],
    latest: Option<&LanguageStats>,
    theme: Theme,
    metric: Metric,
) -> String {
    let palette = match theme {
        Theme::Light => ("#ffffff", "#d0d7de", "#1f2328", "#57606a", "#0969da"),
        Theme::Dark => ("#0d1117", "#30363d", "#f0f6fc", "#8b949e", "#58a6ff"),
    };
    let (background, border, text, muted, accent) = palette;
    let title = xml_escape(&format!("{owner}/{repo} — SLOC History"));
    let heading = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400" viewBox="0 0 800 400" role="img" aria-labelledby="title desc">
<title id="title">{title}</title><desc id="desc">Repository source-line history from OctoCounts</desc>
<rect x="0.5" y="0.5" width="799" height="399" rx="12" fill="{background}" stroke="{border}"/>
<g font-family="Arial, Helvetica, sans-serif">
<text x="32" y="48" fill="{text}" font-size="22" font-weight="700">{title}</text>"#
    );
    let footer = format!(
        r#"<text x="768" y="378" text-anchor="end" fill="{muted}" font-size="12">octocounts.com</text>
</g></svg>"#
    );

    if points.len() < 2 {
        let value = latest
            .map(|total| metric.value(total))
            .or_else(|| points.first().map(|point| point.1))
            .unwrap_or(0);
        let files = latest.map(|total| total.files).unwrap_or(0);
        let detail = if latest.is_some() {
            format!(
                "{} · {} files · latest report",
                format_count(value),
                format_count(files as i64)
            )
        } else {
            "No analyzed report available yet".to_string()
        };
        return format!(
            r#"{heading}
<text x="32" y="112" fill="{muted}" font-size="14">Not enough history for a trend line yet</text>
<text x="32" y="192" fill="{text}" font-size="42" font-weight="700">{}</text>
<text x="32" y="226" fill="{muted}" font-size="16">{}</text>
{footer}"#,
            format_count(value),
            xml_escape(&format!("{} · {detail}", metric.label()))
        );
    }

    let first_date = points[0].0;
    let last_date = points[points.len() - 1].0;
    let span_days = (last_date - first_date).num_days().max(1) as f64;
    let max_lines = points.iter().map(|point| point.1).max().unwrap_or(1).max(1) as f64;
    let coords: Vec<(f64, f64)> = points
        .iter()
        .map(|(date, lines)| {
            let x = 56.0 + ((*date - first_date).num_days() as f64 / span_days) * 680.0;
            let y = 302.0 - ((*lines).max(0) as f64 / max_lines) * 190.0;
            (x, y)
        })
        .collect();
    let line_path = coords
        .iter()
        .enumerate()
        .map(|(index, (x, y))| format!("{}{x:.1},{y:.1}", if index == 0 { "M" } else { "L" }))
        .collect::<Vec<_>>()
        .join(" ");
    let area_path = format!(
        "{line_path} L{:.1},302.0 L{:.1},302.0 Z",
        coords[coords.len() - 1].0,
        coords[0].0
    );
    let latest_lines = points[points.len() - 1].1;
    let latest_x = coords[coords.len() - 1].0;
    let latest_y = coords[coords.len() - 1].1;
    let latest_label = format!("{} {}", format_count(latest_lines), metric.label());

    format!(
        r#"{heading}
<text x="736" y="48" text-anchor="end" fill="{accent}" font-size="20" font-weight="700">{}</text>
<line x1="56" y1="302" x2="736" y2="302" stroke="{border}"/>
<path d="{area_path}" fill="{accent}" fill-opacity="0.12"/>
<path d="{line_path}" fill="none" stroke="{accent}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>
<circle cx="{latest_x:.1}" cy="{latest_y:.1}" r="4" fill="{accent}"/>
<text x="56" y="334" fill="{muted}" font-size="13">{first_date}</text>
<text x="736" y="334" text-anchor="end" fill="{muted}" font-size="13">{last_date}</text>
{footer}"#,
        xml_escape(&latest_label)
    )
}

fn format_count(value: i64) -> String {
    let digits = value.max(0).to_string();
    let mut output = String::new();
    for (index, character) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            output.push(',');
        }
        output.push(character);
    }
    output
}

fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(test)]
mod tests {
    use chrono::NaiveDate;

    use super::{render_chart, Metric, Theme};
    use crate::models::LanguageStats;

    fn points() -> Vec<(NaiveDate, i64)> {
        vec![
            (NaiveDate::from_ymd_opt(2025, 1, 1).unwrap(), 1_000),
            (NaiveDate::from_ymd_opt(2025, 6, 1).unwrap(), 2_500),
            (NaiveDate::from_ymd_opt(2026, 1, 1).unwrap(), 4_000),
        ]
    }

    #[test]
    fn multiple_points_render_a_line_and_area_with_dates_and_latest_value() {
        let svg = render_chart(
            "octo",
            "counts",
            &points(),
            None,
            Theme::Light,
            Metric::Lines,
        );
        assert!(svg.contains("octo/counts — SLOC History"));
        assert!(svg.contains("<path d=\"M56.0"));
        assert!(svg.contains("fill-opacity=\"0.12\""));
        assert!(svg.contains("2025-01-01"));
        assert!(svg.contains("2026-01-01"));
        assert!(svg.contains("4,000 total lines"));
        assert!(svg.contains("octocounts.com"));
    }

    #[test]
    fn light_and_dark_themes_have_distinct_palettes() {
        let light = render_chart(
            "octo",
            "counts",
            &points(),
            None,
            Theme::Light,
            Metric::Lines,
        );
        let dark = render_chart("octo", "counts", &points(), None, Theme::Dark, Metric::Code);
        assert!(light.contains("fill=\"#ffffff\""));
        assert!(light.contains("stroke=\"#0969da\""));
        assert!(dark.contains("fill=\"#0d1117\""));
        assert!(dark.contains("stroke=\"#58a6ff\""));
        assert!(dark.contains("4,000 code lines"));
    }

    #[test]
    fn fewer_than_two_points_fall_back_to_the_latest_report_summary() {
        let total = LanguageStats {
            files: 42,
            lines: 8_000,
            code: 6_500,
            comments: 1_000,
            blanks: 500,
        };
        let svg = render_chart(
            "octo",
            "counts",
            &points()[..1],
            Some(&total),
            Theme::Light,
            Metric::Code,
        );
        assert!(svg.contains("Not enough history for a trend line yet"));
        assert!(svg.contains("6,500"));
        assert!(svg.contains("42 files"));
        assert!(!svg.contains("<path"));
    }

    #[test]
    fn repository_names_are_xml_escaped() {
        let svg = render_chart(
            "octo&co",
            "<script>alert(\"x\")</script>",
            &points(),
            None,
            Theme::Light,
            Metric::Lines,
        );
        assert!(svg.contains("octo&amp;co/&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"));
        assert!(!svg.contains("<script>"));
        assert!(!svg.contains("octo&co"));
    }

    #[test]
    fn flat_and_same_day_histories_produce_finite_coordinates() {
        let same_day = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
        let svg = render_chart(
            "octo",
            "counts",
            &[(same_day, 10), (same_day, 10)],
            None,
            Theme::Light,
            Metric::Lines,
        );
        assert!(!svg.contains("NaN"));
        assert!(!svg.contains("inf"));
    }
}
