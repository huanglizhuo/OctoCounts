import i18n from "./i18n";
import { isCanonicalAnalysisOptions } from "../functions/report-copy.js";
export { isCanonicalAnalysisOptions };
import type { AppStatus, JobStatus, LanguageReport, Report, SortKey, TickerRow } from "./types";
export { visibleLanguageColor } from "./colorContrast";

// The runner status ladder, decoded purely so useAnalysisRunner, the log, the
// progress bar and the app chrome all read one state machine. The 5-minute
// deadline stamps its error with the "timed_out" code (see the deadline timer
// in useAnalysisRunner), which is what distinguishes it from a generic
// failure: same terminal shape, different — and honest — label.
export function runnerStatus({
  error,
  report,
  jobStatus,
  pending,
}: {
  error: { code?: string } | null;
  report: Report | null;
  jobStatus?: JobStatus;
  pending: boolean;
}): AppStatus {
  if (error) return error.code === "timed_out" ? "timedOut" : "failed";
  if (report) return report.cached ? "cached" : "completed";
  return jobStatus ?? (pending ? "queued" : "idle");
}

export function tickerRows(report: Report): TickerRow[] {
  const rows = report.languages.filter((language) => language.stats.code > 0).slice(0, 6);
  const max = Math.max(...rows.map((row) => row.stats.code), 1);
  return rows.map((row) => ({
    label: row.name,
    value: row.stats.code,
    color: languageColor(row.name),
    percent: Math.max(4, Math.round((row.stats.code / max) * 100)),
  }));
}

export function logLines(status: AppStatus, report: Report | null, error: string | null, elapsedSec = 0) {
  if (status === "failed") return [{ ts: "00:00", kind: "err", text: error ?? i18n.t("runner.status.failed") }];
  if (status === "timedOut") return [{ ts: "00:00", kind: "err", text: error ?? i18n.t("runner.status.timedOut") }];
  if (status === "idle") return [{ ts: "00:00", kind: "", text: i18n.t("runner.log.idle") }];
  if (status === "queued") {
    const lines = [{ ts: logTs(elapsedSec), kind: "warn", text: i18n.t("runner.log.queuedWaiting", { elapsed: elapsedSec }) }];
    if (elapsedSec >= 8) lines.push({ ts: logTs(elapsedSec), kind: "warn", text: i18n.t("runner.log.stillQueued", { elapsed: elapsedSec }) });
    return lines;
  }
  if (status === "running") {
    const lines = [{ ts: logTs(elapsedSec), kind: "", text: i18n.t("runner.log.runningWaiting", { elapsed: elapsedSec }) }];
    if (elapsedSec >= 20) lines.push({ ts: logTs(elapsedSec), kind: "warn", text: i18n.t("runner.log.stillCounting", { elapsed: elapsedSec }) });
    return lines;
  }
  // The job poll said "completed" but the report download has not resolved
  // yet (useAnalysisRunner's isFetchingReport window): say so instead of
  // leaving an empty log under a full progress bar.
  if (status === "completed" && !report) return [{ ts: logTs(elapsedSec), kind: "ok", text: i18n.t("runner.log.fetchingReport") }];

  if (report)
    return [
      {
        ts: "00:01",
        kind: "ok",
        text: i18n.t("runner.log.resolvedRef", { ref: report.refName, sha: report.commitSha.slice(0, 12) }),
      },
      {
        ts: "00:02",
        kind: "ok",
        text: report.cached ? i18n.t("runner.log.cacheHit") : i18n.t("runner.log.freshReport"),
      },
      {
        ts: "00:03",
        kind: "ok",
        // Numeric count: i18next needs a number to pick the plural form.
        text: i18n.t("runner.log.languageRows", { count: report.languages.length }),
      },
      {
        ts: "00:04",
        kind: "ok",
        text: i18n.t("runner.log.counted", { lines: formatNumber(report.total.lines), duration: report.durationMs }),
      },
    ];
  return [];
}

function logTs(elapsedSec: number) {
  const mins = Math.floor(elapsedSec / 60);
  const secs = elapsedSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function progressValue(status: AppStatus) {
  if (status === "idle") return 0;
  if (status === "queued") return 30;
  if (status === "running") return 64;
  if (status === "failed" || status === "timedOut") return 100;
  return 100;
}

export function normalizedProvider(report: Report): "github" {
  void report;
  return "github";
}

export function sortRows(rows: LanguageReport[], key: SortKey, dir: "asc" | "desc") {
  return [...rows].sort((a, b) => {
    const left = key === "name" ? a.name : a.stats[key];
    const right = key === "name" ? b.name : b.stats[key];
    const result = typeof left === "string" && typeof right === "string" ? left.localeCompare(right) : Number(left) - Number(right);
    return dir === "asc" ? result : -result;
  });
}

const LANGUAGE_COLORS: Record<string, string> = {
  rust: "#CE422B",
  python: "#3572A5",
  javascript: "#F1E05A",
  typescript: "#3178C6",
  go: "#00ADD8",
  ruby: "#701516",
  java: "#B07219",
  c: "#555555",
  "c++": "#F34B7D",
  "c#": "#239120",
  swift: "#F05138",
  kotlin: "#7F52FF",
  scala: "#DC322F",
  php: "#4F5D95",
  html: "#E34C26",
  css: "#563D7C",
  shell: "#89E051",
  r: "#198CE7",
  dart: "#00B4AB",
  lua: "#000080",
  haskell: "#5E5086",
  elixir: "#6E4A7E",
  clojure: "#DB5855",
  perl: "#0298C3",
  vue: "#41B883",
  svelte: "#FF3E00",
  zig: "#EC915C",
  nix: "#7E7EFF",
  ocaml: "#3BE133",
  groovy: "#4298B8",
  powershell: "#012456",
  makefile: "#427819",
  dockerfile: "#384D54",
  json: "#292929",
  yaml: "#CB171E",
  toml: "#9C4221",
  markdown: "#083FA1",
  tex: "#3D6117",
};

const FALLBACK_COLORS = ["#3fb950", "#58a6ff", "#d29922", "#79c0ff", "#d2a8ff", "#f85149"];

export function languageColor(name: string): string {
  const canonical = LANGUAGE_COLORS[name.toLowerCase()];
  if (canonical) return canonical;
  const hash = [...name].reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return FALLBACK_COLORS[hash % FALLBACK_COLORS.length];
}

export function textReport(report: Report) {
  const lines = [
    `${report.repository.owner}/${report.repository.name} ${report.commitSha.slice(0, 12)}`,
    `${policySummary(report)} · ${report.tokeiVersion} · ${report.analysisKey || "unknown"}`,
    ...(report.countingPolicy ? [`${i18n.t("countingPolicy.title")}: ${JSON.stringify(report.countingPolicy)}`] : []),
    `${i18n.t("textReport.language").padEnd(14)} ${i18n.t("textReport.files").padStart(6)} ${i18n.t("textReport.lines").padStart(10)} ${i18n.t("textReport.code").padStart(10)} ${i18n.t("textReport.comments").padStart(10)} ${i18n.t("textReport.blanks").padStart(10)}`,
  ];
  for (const row of report.languages) {
    lines.push(
      `${row.name.padEnd(14)} ${String(row.stats.files).padStart(6)} ${String(row.stats.lines).padStart(10)} ${String(row.stats.code).padStart(10)} ${String(row.stats.comments).padStart(10)} ${String(row.stats.blanks).padStart(10)}`
    );
  }
  const totalLabel = i18n.t("textReport.total");
  lines.push(
    `${totalLabel.padEnd(14)} ${String(report.total.files).padStart(6)} ${String(report.total.lines).padStart(10)} ${String(report.total.code).padStart(10)} ${String(report.total.comments).padStart(10)} ${String(report.total.blanks).padStart(10)}`
  );
  return lines.join("\n");
}

export function policySummary(report: Report) {
  const policy = report.countingPolicy;
  if (!policy) return i18n.t("countingPolicy.legacy");
  return [
    i18n.t(`analysisOptions.profiles.${report.analysisOptions.profile}`),
    ...(["docs", "tests", "generated"] as const).map((kind) => {
      const included = kind === "docs" ? policy.includeDocs : kind === "tests" ? policy.includeTests : policy.includeGenerated;
      return i18n.t(`countingPolicy.${kind}.${included ? "included" : "excluded"}`);
    }),
    i18n.t(`countingPolicy.attributeSummary.${policy.repositoryAttributes.status}`),
    i18n.t("countingPolicy.exclusionSummary", { dirs: policy.ignoredDirs.length, languages: new Set(policy.ignoredLanguages.map((language) => language.toLowerCase())).size }),
  ].join(" · ");
}

// One-line counting-scope label for the summary grid: states the exclusion
// principle on canonical pages (the default since the profile unification)
// and, on custom snapshots, names what the visitor opted back in so their
// numbers are never silently compared against a default-scope count. Null
// when there is nothing responsible to claim (pre-policy legacy reports).
export function summaryScopeLabel(report: Report): string | null {
  const policy = report.countingPolicy;
  if (!policy) return null;
  if (isCanonicalAnalysisOptions(report.analysisOptions)) {
    return i18n.t("summary.scopeCanonical");
  }
  if (report.analysisOptions.profile === "production") {
    return i18n.t("summary.scopeProduction");
  }
  const included = (["docs", "tests", "generated"] as const).filter((kind) =>
    kind === "docs" ? policy.includeDocs : kind === "tests" ? policy.includeTests : policy.includeGenerated,
  );
  if (included.length === 0) return i18n.t("summary.scopeSourceOnly");
  return i18n.t("summary.scopeCustom", {
    includes: included.map((kind) => i18n.t(`summary.scopeIncludes.${kind}`)).join(i18n.t("summary.scopeIncludes.separator")),
  });
}

export function commandText(repoUrl: string, refName: string, forceRefresh: boolean) {
  return i18n.t("runner.command", {
    repo: repoUrl.trim() || "<repo>",
    ref: refName.trim() ? ` --ref ${refName.trim()}` : "",
    force: forceRefresh ? " --force" : "",
  });
}

export async function copyText(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Some embedded/privacy contexts expose Clipboard but reject writes. Fall
    // through to the legacy path and report its real result to the caller.
  }
  return fallbackCopyText(value);
}

function fallbackCopyText(value: string) {
  const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    // Selecting the temporary control must not strand keyboard users on a
    // removed node. Only restore if it is still connected and focusable.
    if (activeElement?.isConnected) activeElement.focus({ preventScroll: true });
  }
}

export function downloadDataUrl(dataUrl: string, filename: string) {
  const link = document.createElement("a");
  link.download = filename;
  link.href = dataUrl;
  link.click();
}

// Reports and leaderboards format many cells with the same locale and options.
const numberFormats = new Map<string, Intl.NumberFormat>();
const compactFormats = new Map<string, Intl.NumberFormat>();
const relativeFormats = new Map<string, Intl.RelativeTimeFormat>();

export function formatNumber(value: number, locale = i18n.language) {
  let formatter = numberFormats.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale);
    numberFormats.set(locale, formatter);
  }
  return formatter.format(value);
}

// Relative timestamps for the runner head ("3 days ago" / 「3 天前」).
// Intl.RelativeTimeFormat handles the phrasing; the ladder picks the largest
// unit that fits, anything under a minute collapses to "now", and future or
// very old dates simply resolve to their natural unit instead of breaking.
export function formatRelativeTime(date: string | Date, locale: string, now = Date.now()): string {
  const time = typeof date === "string" ? new Date(date) : date;
  const timeMs = time.getTime();
  if (Number.isNaN(timeMs)) return "";
  const diffMs = timeMs - now;
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["year", 31_536_000_000],
    ["month", 2_592_000_000],
    ["week", 604_800_000],
    ["day", 86_400_000],
    ["hour", 3_600_000],
    ["minute", 60_000],
  ];
  try {
    let formatter = relativeFormats.get(locale);
    if (!formatter) {
      formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
      relativeFormats.set(locale, formatter);
    }
    for (const [unit, unitMs] of units) {
      if (Math.abs(diffMs) >= unitMs) return formatter.format(Math.round(diffMs / unitMs), unit);
    }
    return formatter.format(0, "minute");
  } catch {
    // Environments without RelativeTimeFormat still get a readable date.
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(time);
  }
}

export function formatCompactNumber(value: number, locale = i18n.language) {
  if (value <= 99_999) return formatNumber(value, locale);
  let formatter = compactFormats.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
    compactFormats.set(locale, formatter);
  }
  return formatter.format(value);
}

export function formatPercent(value: number, total: number) {
  if (value === 0 || total === 0) return "0%";
  const pct = (value / total) * 100;
  if (pct < 0.1) return "<0.1%";
  const fixed = pct.toFixed(1);
  return fixed.endsWith(".0") ? `${Math.round(pct)}%` : `${fixed}%`;
}
