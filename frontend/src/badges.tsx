import { Clipboard } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AnalyticsEvents, trackEvent } from "./analytics";
import { copyText, normalizedProvider } from "./reportUtils";
import { useCopyFeedback } from "./useCopyFeedback";
import type { Report } from "./types";

// README badge tooling: the builder (badge type / language picker plus a
// markdown copy row) and the live badge wall. Extracted from main.tsx so the
// home page section and the standalone /badges page render the same thing.

const badgeTypes = ["summary", "code", "lines", "files", "comments", "languages", "top-language", "ratio", "language"] as const;

const BADGE_API_BASE = (import.meta.env.VITE_BADGE_API_BASE ?? "https://api.octocounts.com") as string;

export function BadgeBuilder({ repoUrl, refName, report }: { repoUrl: string; refName: string; report: Report | null }) {
  const { t } = useTranslation();
  const [badgeType, setBadgeType] = useState<(typeof badgeTypes)[number]>("summary");
  const [language, setLanguage] = useState("rust");
  const repoPath = report && normalizedProvider(report) === "github"
    ? { owner: report.repository.owner, repo: report.repository.name }
    : parseGitHubRepo(repoUrl);
  const effectiveRef = report?.refName || refName.trim();
  const badgeUrl = repoPath ? buildBadgeUrl(repoPath.owner, repoPath.repo, effectiveRef, badgeType, language) : "";
  const frontendUrl = repoPath ? buildPublicReportUrl(repoPath.owner, repoPath.repo, effectiveRef) : window.location.origin;
  const markdown = badgeUrl ? `[![OctoCounts](${badgeUrl})](${frontendUrl})` : "";
  // "copied"/"failed" resets after ~2s and whenever the markdown changes, so
  // the button never claims the previous snippet was copied.
  const [copyState, reportCopy] = useCopyFeedback(markdown);
  // A badge <img> that 404s (unknown repo, API hiccup) swaps for a fallback
  // line instead of a broken-image glyph.
  const [previewError, setPreviewError] = useState(false);
  useEffect(() => {
    setPreviewError(false);
  }, [badgeUrl]);

  return (
    <>
    <div className="badge-builder">
      <div className="badge-builder-layout">
        <div className="badge-builder-settings">
          <div className="badge-builder-controls">
        <label>
          <span>{t("badgeBuilder.type")}</span>
          <select value={badgeType} onChange={(event) => setBadgeType(event.target.value as (typeof badgeTypes)[number])}>
            {badgeTypes.map((type) => (
              <option value={type} key={type}>{t(`badgeBuilder.types.${type}`)}</option>
            ))}
          </select>
        </label>
            {badgeType === "language" ? <label>
              <span>{t("badgeBuilder.language")}</span>
              <input value={language} onChange={(event) => setLanguage(event.target.value)} placeholder="rust" />
            </label> : null}
          </div>
        </div>
        <div className="badge-builder-result">
          <div className="badge-builder-preview">
        {badgeUrl ? (
          previewError ? (
            <span>{t("badgeBuilder.previewFailed")}</span>
          ) : (
            /* Badge SVGs vary in width with their text: fix the height and let
               the width follow, so a long badge never gets stretched to the
               old fixed 180px box. */
            <img src={badgeUrl} alt={t("badgeBuilder.previewAlt")} height="20" className="badge-img" onError={() => setPreviewError(true)} />
          )
        ) : <span>{t("badgeBuilder.noRepo")}</span>}
      </div>
          <p className="badge-semantics">{t("badgeBuilder.defaultConfigNote")}</p>
          <div className="badge-builder-output">
            <code tabIndex={0} aria-label={t("badgeBuilder.markdownAria")}>{markdown || t("badgeBuilder.noRepo")}</code>
            <button className="copybtn" type="button" disabled={!markdown} onClick={() => { void copyText(markdown).then((copied) => { reportCopy(copied ? "copied" : "failed"); if (copied) trackEvent(AnalyticsEvents.badgeMarkdownCopied, { provider: "github", placement: "builder" }); }); }}>
              <Clipboard size={14} />
              {copyState === "copied" ? t("reportCta.copied") : copyState === "failed" ? t("reportCta.copyFailedShort") : t("badgeBuilder.copyMarkdown")}
            </button>
          </div>
        </div>
      </div>
    </div>
    {repoPath ? <SlocHistoryChartEmbed owner={repoPath.owner} repo={repoPath.repo} placement="builder" /> : null}
    </>
  );
}

export function SlocHistoryChartEmbed({ owner, repo, placement }: { owner: string; repo: string; placement: string }) {
  const { t } = useTranslation();
  const [copyState, reportCopy] = useCopyFeedback(buildSlocHistoryMarkdown(owner, repo));
  const [previewError, setPreviewError] = useState(false);
  const chartUrl = buildSlocHistoryChartUrl(owner, repo);
  const markdown = buildSlocHistoryMarkdown(owner, repo);
  useEffect(() => {
    setPreviewError(false);
  }, [chartUrl]);
  return (
    <section className="report-badge sloc-history-embed" aria-label={t("slocHistory.title")}>
      <h3>{t("slocHistory.title")}</h3>
      <p className="badge-semantics">{t("slocHistory.description")}</p>
      <div className="badge-builder-preview">
        {previewError ? (
          <span>{t("slocHistory.previewFailed")}</span>
        ) : (
          <img src={chartUrl} alt={t("slocHistory.previewAlt", { repo: `${owner}/${repo}` })} width="800" height="400" loading="lazy" style={{ maxWidth: "100%", height: "auto" }} onError={() => setPreviewError(true)} />
        )}
      </div>
      <div className="badge-builder-output">
        <code tabIndex={0} aria-label={t("slocHistory.markdownAria")}>{markdown}</code>
        <button className="copybtn" type="button" onClick={() => { void copyText(markdown).then((copied) => { reportCopy(copied ? "copied" : "failed"); if (copied) trackEvent(AnalyticsEvents.badgeMarkdownCopied, { provider: "github", placement }); }); }}>
          <Clipboard size={14} />
          {copyState === "copied" ? t("reportCta.copied") : copyState === "failed" ? t("reportCta.copyFailedShort") : t("badgeBuilder.copyMarkdown")}
        </button>
      </div>
    </section>
  );
}

// iframe embed tooling: a copyable <iframe> snippet pointing at the
// /embed/:provider/:owner/:repo card, plus a live preview of that card.
// `refName` pins the card to a ref (?ref=…); `theme` picks its palette.
export function EmbedBuilder({ repoUrl, refName, report }: { repoUrl: string; refName: string; report: Report | null }) {
  const { t } = useTranslation();
  const [theme, setTheme] = useState<"light" | "dark" | "auto">("light");
  const repoPath = report && normalizedProvider(report) === "github"
    ? { owner: report.repository.owner, repo: report.repository.name }
    : parseGitHubRepo(repoUrl);
  const effectiveRef = report?.refName || refName.trim();
  // Light is the default palette, so its URL stays clean (existing snippets
  // unchanged); dark and auto are explicit query parameters.
  const themeParam = theme === "light" ? undefined : theme;
  const embedUrl = repoPath ? buildEmbedUrl("github", repoPath.owner, repoPath.repo, report?.id, { refName: effectiveRef, theme: themeParam }) : "";
  const snippet = embedUrl ? buildEmbedSnippet(embedUrl) : "";
  const [copyState, reportCopy] = useCopyFeedback(snippet);

  return (
    <div className="badge-builder embed-builder">
      <p className="badge-embed-desc">{t("embedBuilder.description")}</p>
      <p className="badge-semantics">{t("embedBuilder.defaultConfigNote")}</p>
      <p className="badge-semantics">{t("embedBuilder.languageNote")}</p>
      <label className="embed-theme">
        <span>{t("embedBuilder.themeLabel")}</span>
        <select value={theme} onChange={(event) => setTheme(event.target.value as "light" | "dark" | "auto")}>
          <option value="light">{t("embedBuilder.themeLight")}</option>
          <option value="dark">{t("embedBuilder.themeDark")}</option>
          <option value="auto">{t("embedBuilder.themeAuto")}</option>
        </select>
      </label>
      <div className="badge-builder-preview embed-builder-preview">
        {embedUrl ? <iframe src={embedUrl} width="400" height="160" frameBorder="0" loading="lazy" title={t("embedBuilder.previewAlt")} /> : <span>{t("badgeBuilder.noRepo")}</span>}
      </div>
      <div className="badge-builder-output">
        <code tabIndex={0} aria-label={t("embedBuilder.snippetAria")}>{snippet || t("badgeBuilder.noRepo")}</code>
        <button className="copybtn" type="button" disabled={!snippet} onClick={() => { void copyText(snippet).then((copied) => { reportCopy(copied ? "copied" : "failed"); if (copied) trackEvent(AnalyticsEvents.embedSnippetCopied, { provider: "github", placement: "badges_page" }); }); }}>
          <Clipboard size={14} />
          {copyState === "copied" ? t("reportCta.copied") : copyState === "failed" ? t("reportCta.copyFailedShort") : t("embedBuilder.copy")}
        </button>
      </div>
    </div>
  );
}

const badgeWallEntries: Array<{ owner: string; repo: string; type: (typeof badgeTypes)[number] }> = [
  { owner: "huanglizhuo", repo: "OctoCounts", type: "summary" },
  { owner: "tokio-rs", repo: "axum", type: "code" },
  { owner: "vitejs", repo: "vite", type: "top-language" },
];

export function BadgeWall() {
  const { t } = useTranslation();
  return (
    <div className="badge-wall">
      <div className="badge-wall-head">
        <span className="chart-tag">{t("badgeWall.kicker")}</span>
        <span>{t("badgeWall.hint")}</span>
      </div>
      <div className="badge-wall-row">
        {badgeWallEntries.map((entry) => (
          <a key={`${entry.owner}/${entry.repo}`} href={buildPublicReportUrl(entry.owner, entry.repo, "")} target="_blank" rel="noreferrer">
            <img src={buildBadgeUrl(entry.owner, entry.repo, "", entry.type, "")} alt={t("badgeWall.alt", { repo: `${entry.owner}/${entry.repo}` })} loading="lazy" width="180" height="20" />
            <code>{entry.owner}/{entry.repo}</code>
          </a>
        ))}
      </div>
    </div>
  );
}

/// GitHub repository reference for the builders. Accepts the full URL forms
/// parsePublicRepo handles (https://github.com/owner/repo,
/// git@github.com:owner/repo, .git suffixes) plus the owner/repo shorthand
/// people paste from READMEs and GitHub titles — normalized to the URL form
/// so downstream badge/embed URLs stay canonical.
export function parseGitHubRepo(value: string) {
  const parsed = parsePublicRepo(value);
  if (parsed) return parsed.host !== "github.com" ? null : { owner: parsed.owner, repo: parsed.repo };
  const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value.trim());
  if (!shorthand) return null;
  return { owner: shorthand[1], repo: shorthand[2].replace(/\.git$/, "") };
}

export function parsePublicRepo(value: string) {
  try {
    const trimmed = value.trim();
    const normalized = trimmed.startsWith("git@github.com:")
      ? trimmed.replace("git@github.com:", "https://github.com/")
      : trimmed;
    const url = new URL(normalized);
    if (url.hostname !== "github.com") return null;
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length < 2) return null;
    return {
      host: url.hostname,
      owner: segments.slice(0, -1).join("/"),
      repo: segments[segments.length - 1].replace(/\.git$/, ""),
    };
  } catch {
    return null;
  }
}

// Path form first: rendered <a href>s use it directly so the build-time
// prerender (which has no real origin) and the client hydration render
// produce identical hrefs on every host. Absolute URLs (share text, badges,
// embeds) wrap the path with the current origin.
export function buildPublicReportPath(owner: string, repo: string, ref: string) {
  const ownerPath = encodeURIComponent(owner);
  const base = `/github/${ownerPath}/${encodeURIComponent(repo)}`;
  if (!ref.trim()) return base;
  const marker = looksLikeCommit(ref) ? "commit" : "tree";
  return `${base}/${marker}/${encodeRefPath(ref)}`;
}

export function buildPublicReportUrl(owner: string, repo: string, ref: string) {
  return `${window.location.origin}${buildPublicReportPath(owner, repo, ref)}`;
}

function encodeRefPath(ref: string) {
  return ref.trim().split("/").map(encodeURIComponent).join("/");
}

function looksLikeCommit(ref: string) {
  return /^[a-f0-9]{7,40}$/i.test(ref.trim());
}

export type EmbedProvider = "github";

/// Extra /embed URL parameters the builders can pin. `refName` counts the
/// card at that ref (embed.tsx reads ?ref=); `theme` selects a non-default
/// card palette (embed.tsx reads ?theme=dark|auto — light is the default and
/// stays implicit so existing snippets do not change).
export type EmbedUrlOptions = { refName?: string; theme?: "dark" | "auto" };

export function buildEmbedUrl(provider: EmbedProvider, owner: string, repo: string, reportId?: string, options: EmbedUrlOptions = {}) {
  const ownerPath = owner.split("/").map(encodeURIComponent).join("/");
  const params = new URLSearchParams();
  if (reportId) params.set("reportId", reportId);
  if (options.refName?.trim()) params.set("ref", options.refName.trim());
  if (options.theme) params.set("theme", options.theme);
  const query = params.toString();
  return `${window.location.origin}/embed/${provider}/${ownerPath}/${encodeURIComponent(repo)}${query ? `?${query}` : ""}`;
}

export function buildEmbedSnippet(embedUrl: string, width = 400, height = 160) {
  return `<iframe src="${embedUrl}" width="${width}" height="${height}" title="OctoCounts repository line counts" frameborder="0" loading="lazy"></iframe>`;
}

export function buildReportBadgeUrl(reportId: string) {
  return `${BADGE_API_BASE}/api/reports/${encodeURIComponent(reportId)}/badge.svg`;
}

export function buildSlocHistoryChartUrl(owner: string, repo: string) {
  return `${BADGE_API_BASE}/chart/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.svg`;
}

export function buildSlocHistoryMarkdown(owner: string, repo: string) {
  const reportUrl = `https://octocounts.com/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  return `[![SLOC History](${buildSlocHistoryChartUrl(owner, repo)})](${reportUrl})`;
}

export function buildBadgeUrl(owner: string, repo: string, ref: string, type: (typeof badgeTypes)[number], language: string) {
  const safeOwner = encodeURIComponent(owner);
  const safeRepo = encodeURIComponent(repo);
  const refKind = looksLikeCommit(ref) ? "commit" : "branch";
  const safeRef = ref.trim() ? `/${refKind}/${encodeRefPath(ref)}` : "";
  const params = new URLSearchParams();
  if (type === "language") {
    params.set("lang", language.trim() || "rust");
  } else if (type !== "summary") {
    params.set("type", type);
  }
  const query = params.toString();
  return `${BADGE_API_BASE}/badge/${safeOwner}/${safeRepo}${safeRef}${query ? `?${query}` : ""}`;
}
