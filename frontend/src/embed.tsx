import { useQuery } from "@tanstack/react-query";
import { ExternalLink, Loader2 } from "lucide-react";
import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { analyzeAndWait, fetchJson } from "./api";
import { canonicalAnalysisOptions } from "./AnalysisOptionsPanel";
import type { Report, Scheme } from "./types";
import { buildSnapshotReportPath } from "./report/shared";
import { buildPublicReportUrl, type EmbedProvider } from "./badges";
import { formatCompactNumber, formatNumber, formatPercent, languageColor, visibleLanguageColor } from "./reportUtils";
import "./styles/embed.css";

// iframe-embeddable SLOC card served at /embed/:provider/:owner/:repo. No page
// chrome, transparent background, fixed light palette so it drops cleanly into
// blog/docs iframes (the edge function relaxes frame-ancestors for /embed/
// only). Data comes from the public SEO report summary endpoint: cached and
// never triggers a fresh analysis, so embedding is cheap at any traffic level.

export type EmbedRoute = { provider: EmbedProvider; owner: string; repo: string };

type EmbedReportSummary = {
  repoFullName: string;
  provider: string;
  publicPath: string;
  refName: string;
  total: { lines: number; code: number };
  languages: Array<{ name: string; stats: { lines: number; code: number } }>;
};

/// Card palette: light is the default (the historical fixed palette); dark
/// renders the card on the app's matrix surface. `?theme=` pins it, with
/// `auto` following the visitor's prefers-color-scheme.
export type EmbedTheme = "light" | "dark";

// Percent-encoding in a shared URL can be malformed (a stray "%"), and
// decodeURIComponent throws a URIError on it. An undecodable segment yields
// no route, so the card says "unavailable" instead of crashing the render.
function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return "";
  }
}

function parseEmbedPath(pathname: string): EmbedRoute | null {
  const segments = pathname.split("/").filter(Boolean).map(safeDecode);
  if (segments[0] !== "embed") return null;
  const provider = segments[1];
  if (provider !== "github") return null;
  if (segments.length < 4) return null;
  const owner = segments.slice(2, -1).join("/");
  const repo = segments[segments.length - 1];
  if (!owner || !repo) return null;
  return { provider, owner, repo };
}

function resolveEmbedTheme(params: URLSearchParams): EmbedTheme {
  const value = params.get("theme");
  if (value === "dark") return "dark";
  if (value === "auto") {
    return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

export function EmbedPage() {
  const { t } = useTranslation();
  const route = useMemo(() => parseEmbedPath(window.location.pathname), []);
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const theme = useMemo(() => resolveEmbedTheme(params), [params]);
  const reportId = params.get("reportId");
  const liveRef = params.get("ref");

  // The card must blend into the host page: kill the app's dark scheme
  // background and grid overlay for the lifetime of the embed view.
  useEffect(() => {
    document.documentElement.classList.add("embed-mode");
    document.body.classList.add("embed-mode");
    return () => {
      document.documentElement.classList.remove("embed-mode");
      document.body.classList.remove("embed-mode");
    };
  }, []);

  const query = useQuery({
    queryKey: ["embed-report", route?.provider, route?.owner, route?.repo, reportId, liveRef],
    enabled: Boolean(route),
    staleTime: 60 * 60 * 1000,
    retry: 0,
    queryFn: async ({ signal }): Promise<EmbedReportSummary> => {
      if (reportId || liveRef !== null) {
        const report = reportId
          ? await fetchJson<Report>(`/api/reports/${encodeURIComponent(reportId)}`, { signal })
          : await analyzeAndWait({ repoUrl: `https://github.com/${route!.owner}/${route!.repo}`, refName: liveRef ?? "", options: canonicalAnalysisOptions, signal });
        return { repoFullName: `${report.repository.owner}/${report.repository.name}`, provider: "github", publicPath: buildSnapshotReportPath(report), refName: report.commitSha.slice(0, 12), total: report.total, languages: report.languages };
      }
      const params = new URLSearchParams({ provider: route!.provider, owner: route!.owner, repo: route!.repo });
      return fetchJson<EmbedReportSummary>(`/api/seo/report?${params.toString()}`, { signal });
    },
  });

  const report = query.data ?? null;
  const reportUrl = report
    ? `${window.location.origin}${report.publicPath}`
    : route
      ? buildPublicReportUrl(route.owner, route.repo, "")
      : window.location.origin;

  useEffect(() => {
    document.title = report
      ? `${report.repoFullName} SLOC card | OctoCounts`
      : t("embedCard.loading");
  }, [report, t]);

  if (!route) {
    return (
      <main className={themeClass(theme)}>
        <div className="embed-card embed-state" role="alert">{t("embedCard.unavailable")}</div>
      </main>
    );
  }

  return (
    <main className={themeClass(theme)}>
      {report ? (
        <EmbedCard report={report} reportUrl={reportUrl} theme={theme} />
      ) : query.isError ? (
        // The failure needs attention (the host page shows an empty-ish
        // card): role="alert" announces it; loading stays a polite status.
        <div className="embed-card embed-state" role="alert">
          <span>{t(reportId ? "error.snapshotUnavailable" : "embedCard.unavailable")}</span>
          <a href={reportUrl} target="_blank" rel="noreferrer">{t("embedCard.viewReport")} <ExternalLink size={11} aria-hidden="true" /></a>
        </div>
      ) : (
        <div className="embed-card embed-state" role="status">
          <><Loader2 className="spin" size={14} aria-hidden="true" /> {t("embedCard.loading")}</>
        </div>
      )}
    </main>
  );
}

// Dark tokens scope off the page element (embed.css), so the loading and
// error states match the loaded card's palette.
function themeClass(theme: EmbedTheme) {
  return theme === "dark" ? "embed-page embed-page-dark" : "embed-page";
}

function EmbedCard({ report, reportUrl, theme }: { report: EmbedReportSummary; reportUrl: string; theme: EmbedTheme }) {
  const { t } = useTranslation();
  const segments = languageSegments(report.languages);
  const totalLines = Math.max(report.total.lines, 1);
  // Scheme-aware swatches: the dark card sits on the matrix surface, where a
  // raw language color (json's near-black, dockerfile's charcoal) can
  // disappear; visibleLanguageColor lifts those to the graphic-contrast floor.
  const scheme: Scheme = theme === "dark" ? "matrix" : "paper";
  const segmentColor = (name: string) => visibleLanguageColor(languageColor(name), scheme);

  return (
    <div className="embed-card" role="group" aria-label={t("embedCard.ariaLabel", { repo: report.repoFullName })}>
      <div className="embed-card-head">
        <a className="embed-card-repo" href={reportUrl} target="_blank" rel="noreferrer">{report.repoFullName}</a>
        <span className="embed-card-ref">{report.refName}</span>
      </div>
      <div className="embed-card-stats">
        <span><strong>{formatCompactNumber(report.total.lines)}</strong> {t("embedCard.lines")}</span>
        <span><strong>{formatCompactNumber(report.total.code)}</strong> {t("embedCard.code")}</span>
      </div>
      <div className="embed-card-bar" role="img" aria-label={segments.map((segment) => `${segment.name} ${formatPercent(segment.lines, totalLines)}`).join(", ")}>
        {segments.map((segment) => (
          <i key={segment.name} style={{ width: `${Math.max((segment.lines / totalLines) * 100, 0.5)}%`, background: segmentColor(segment.name) }} />
        ))}
      </div>
      <div className="embed-card-legend">
        {segments.slice(0, 3).map((segment) => (
          <span key={segment.name}>
            <b style={{ background: segmentColor(segment.name) }} />
            {segment.name} {formatPercent(segment.lines, totalLines)}
          </span>
        ))}
      </div>
      <a className="embed-card-powered" href={reportUrl} target="_blank" rel="noreferrer" title={formatNumber(report.total.lines)}>
        {t("embedCard.poweredBy")}
      </a>
    </div>
  );
}

// Top 5 languages by total lines plus an "Other" bucket — the same shape the
// report donut chart uses (chartUtils.languagePieItems), kept local so the
// embed chunk stays small.
function languageSegments(languages: EmbedReportSummary["languages"]) {
  const sorted = [...languages].filter((language) => language.stats.lines > 0).sort((a, b) => b.stats.lines - a.stats.lines);
  const top = sorted.slice(0, 5).map((language) => ({ name: language.name, lines: language.stats.lines }));
  const rest = sorted.slice(5).reduce((sum, language) => sum + language.stats.lines, 0);
  if (rest > 0) top.push({ name: "Other", lines: rest });
  return top;
}
