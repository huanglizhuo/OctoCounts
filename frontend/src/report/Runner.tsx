// Report-page runner, restructured from the flat sibling stack in main.tsx.
// Section order: runner head (repo + GitHub link + ref/sha/relative time),
// the action bar (copy link / export / re-analyze / more), Summary, Charts,
// growth animation, Share & embed, Similar repositories, and a collapsed
// Technical details disclosure (verification facts only — actions moved up).
import React, { Suspense, useEffect, useRef, useState } from "react";
import { ArrowUp, ExternalLink, Share2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import i18n from "../i18n";
import { fetchJson } from "../api";
import { AnalyticsEvents, trackEvent } from "../analytics";
import { downloadDataUrl, formatNumber, formatRelativeTime, isCanonicalAnalysisOptions, logLines, normalizedProvider, progressValue } from "../reportUtils";
import { isHostDegraded, useGithubStatus } from "../githubStatus";
import { usePrerenderedHome } from "../prerenderContext";
import type { AnalysisOptions, AppStatus, Report } from "../types";
import type { NamedAnalysisPresetId } from "../AnalysisOptionsPanel";
import { Charts } from "./Charts";
import { ReportActions } from "./ReportActions";
import { StarBadge } from "./shared";
import { Summary } from "./Summary";

// Deterministic replacement for the runner head's timestamp while the
// prerendered home has not hydrated yet: an explicit-UTC Intl format renders
// identically in the build-time prerender (Node) and in the browser's first
// hydration render, where the visitor's timezone and Date.now()-relative
// phrasing would otherwise mismatch the served markup.
function stableTimestamp(iso: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(new Date(iso));
  } catch {
    return iso;
  }
}

// The growth-animation section is its own lazy unit: GrowthSection pulls in
// buildScene + GrowthAnimation + the player + the GIF exporter, none of which
// the homepage entry needs (html-to-image/gifenc stay dynamically imported
// inside the exporter until an export actually runs).
const GrowthSection = React.lazy(() => import("./GrowthSection").then((m) => ({ default: m.GrowthSection })));

// Full-report-only extras, all below the fold of a finished report: the
// share-actions section, the offscreen capture card behind the sticky-bar PNG
// export, similar repositories, and the insights/trust readouts inside
// Technical details. None of them render in the demo variant, so loading them
// as chunks keeps the share/export code out of the homepage entry entirely.
// Both Share exports come from the same module, so the section and the
// capture card share one chunk; the export flow waits for that chunk below.
const ShareSection = React.lazy(() => import("./Share").then((m) => ({ default: m.ShareSection })));
const ShareTickerCard = React.lazy(() => import("./Share").then((m) => ({ default: m.ShareTickerCard })));
const SimilarRepos = React.lazy(() => import("./SimilarRepos").then((m) => ({ default: m.SimilarRepos })));
const ReportAbout = React.lazy(() => import("./ReportAbout").then((m) => ({ default: m.ReportAbout })));
const Insights = React.lazy(() => import("./Insights").then((m) => ({ default: m.Insights })));
const DirectoryStructure = React.lazy(() => import("./DirectoryStructure").then((m) => ({ default: m.DirectoryStructure })));
// The counting-policy card renders only for a finished, non-demo report —
// the homepage's first paint (demo) never shows it, so it rides its own
// chunk like the other report-only sections instead of the entry bundle.
// compare.tsx reaches this module through the same lazy chunk.
const CountingPolicyCard = React.lazy(() => import("./CountingPolicy").then((m) => ({ default: m.CountingPolicyCard })));

function DeferredGrowth({ report, canonicalReport }: { report: Report; canonicalReport?: Report }) {
  const ref = useRef<HTMLDivElement>(null);
  const [isNear, setIsNear] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setIsNear(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setIsNear(true);
      observer.disconnect();
    }, { rootMargin: "500px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <div className="deferred-slot" data-report-deferred="growth" ref={ref} style={{ "--deferred-estimate": "620px" } as React.CSSProperties}>
      {isNear ? <Suspense fallback={null}><GrowthSection report={report} canonicalReport={canonicalReport} /></Suspense> : null}
    </div>
  );
}

// The share-card chunk is lazy, so "mounted" is no longer two frames after
// setState — the chunk may still be downloading when the export click lands.
// Poll animation frames until the offscreen card commits (or the budget
// expires and the caller surfaces the retryable export error).
function waitForMountedCard(ref: React.RefObject<HTMLDivElement | null>, budgetMs: number): Promise<HTMLDivElement | null> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const tick = () => {
      if (ref.current) resolve(ref.current);
      else if (Date.now() - startedAt > budgetMs) resolve(null);
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

export function Runner({ command, status, report, error, errorCode, waitingMessage, onReset, onRerun, onEditOptions, onSelectProfile, pendingProfile, canonicalReport, variant = "full" }: { command: string; status: AppStatus; report: Report | null; error: string | null; errorCode?: string; waitingMessage?: string | null; onReset: () => void; onRerun: () => void; onEditOptions?: () => void; onSelectProfile?: (options: AnalysisOptions) => void; pendingProfile?: NamedAnalysisPresetId | null; canonicalReport?: Report; variant?: "demo" | "full" }) {
  const { t, i18n } = useTranslation();
  // Offscreen-but-laid-out mount of the share card, created only while a PNG
  // export is in flight. html-to-image needs a real layout; the visible
  // preview stays collapsed by default on every viewport, so the capture
  // source cannot depend on the user opening it first.
  const exportCardRef = useRef<HTMLDivElement>(null);
  const [exportMount, setExportMount] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  // A demo Runner presents a trimmed, read-only view of a seeded report. The
  // moment the visitor actually starts an analysis (or one fails) it must
  // behave like the full runner again: every run passes through
  // queued/running before a new report lands, while a seeded report arrives
  // already completed/cached — so that status transition is the switch and
  // it never flips on the seed itself.
  const [demoDismissed, setDemoDismissed] = useState(false);
  useEffect(() => {
    if (variant !== "demo" || demoDismissed) return;
    if (status === "queued" || status === "running" || status === "failed" || status === "timedOut") setDemoDismissed(true);
  }, [variant, status, demoDismissed]);
  const isDemo = variant === "demo" && !demoDismissed;

  const isWorking = status === "queued" || status === "running";
  // Remember the Standard (canonical) code total for the current repository so
  // switching to Full Repo or Production can display an exact delta vs Standard.
  const [standardBaseline, setStandardBaseline] = useState<{ repo: string; code: number } | null>(null);
  useEffect(() => {
    if (!report) return;
    const repoKey = `${report.repository.owner}/${report.repository.name}`.toLowerCase();
    if (isCanonicalAnalysisOptions(report.analysisOptions)) {
      // Identity-stable update: a fresh object here changes this effect's
      // own [report, standardBaseline] deps and re-fires the effect forever
      // (the "Maximum update depth" loop every canonical report page hit).
      setStandardBaseline((current) =>
        current?.repo === repoKey && current.code === report.total.code
          ? current
          : { repo: repoKey, code: report.total.code });
    } else if (standardBaseline && standardBaseline.repo !== repoKey) {
      setStandardBaseline(null);
    }
  }, [report, standardBaseline]);
  const repoKey = report ? `${report.repository.owner}/${report.repository.name}`.toLowerCase() : "";
  const baselineCode =
    canonicalReport?.total.code ??
    (standardBaseline?.repo === repoKey ? standardBaseline.code : null);
  // The report body carries the star snapshot from analysis time; a cached
  // report can be months old, so the share card refreshes through the server
  // (which holds the GitHub token and a short cache) before rendering. On any
  // failure it silently falls back to the snapshot, and to no badge at all
  // when neither is present.
  const [liveStars, setLiveStars] = useState<number | null>(null);
  useEffect(() => {
    setLiveStars(null);
    // Demo variant never refreshes stars: the only consumers (sticky bar,
    // share card, trust grid) are full-report UI, so the homepage example
    // must not pay the /api/repo-info round trip. A real run flips isDemo,
    // the effect re-runs, and the finished report refreshes as before.
    if (!report || isDemo) return;
    const controller = new AbortController();
    // 800ms was too tight from a cold browser: DNS + TLS + the Cloudflare
    // edge/tunnel path plus a cold GitHub fetch measured 0.8-1.4s end to end,
    // so the refresh aborted and the badge fell back to (often absent)
    // snapshots. The fetch is non-blocking; the share export happens well
    // after load, so a generous budget costs nothing.
    const timeout = window.setTimeout(() => controller.abort(), 2500);
    const query = `owner=${encodeURIComponent(report.repository.owner)}&repo=${encodeURIComponent(report.repository.name)}`;
    fetchJson<{ stars: number | null }>(`/api/repo-info?${query}`, { signal: controller.signal })
      .then((payload) => { if (typeof payload.stars === "number") setLiveStars(payload.stars); })
      .catch(() => {});
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, [report, isDemo]);
  const [elapsedSec, setElapsedSec] = useState(0);
  useEffect(() => {
    if (!isWorking) {
      setElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => setElapsedSec(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [isWorking]);

  const headRef = useRef<HTMLDivElement>(null);
  const [showSticky, setShowSticky] = useState(false);
  useEffect(() => {
    const head = headRef.current;
    if (!head || typeof IntersectionObserver === "undefined") return;
    const update = () => setShowSticky(head.getBoundingClientRect().bottom < 0);
    const observer = new IntersectionObserver(update);
    observer.observe(head);
    // IO fires only on viewport crossings, so an instant jump that skips the
    // viewport (reduced-motion "back to top", Home key) never re-triggers it.
    // scrollend recomputes the final position; unsupported browsers just no-op.
    document.addEventListener("scrollend", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("scrollend", update);
    };
  }, []);

  const exportPng = async () => {
    if (!report || isExporting) return;
    setIsExporting(true);
    setExportError(null);
    setExportMount(true);
    try {
      // The offscreen card lives in the lazy Share chunk; wait for it to
      // actually commit, then one more frame guarantees a layout pass
      // before anything reads geometry.
      const node = await waitForMountedCard(exportCardRef, 5000);
      if (!node) throw new Error("share card not mounted");
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      // Fonts must be resolved before capture or the PNG rasterizes fallback
      // glyphs. (The card embeds no raster images — its star mark is inline
      // SVG — so there is nothing further to decode.)
      await document.fonts.ready;
      const { toPng } = await import("html-to-image");
      const dataUrl = await toPng(node, {
        cacheBust: true,
        pixelRatio: 2,
        width: 1200,
        height: 630,
        backgroundColor: "#050a06",
      });
      downloadDataUrl(dataUrl, `octocount-${report.repository.owner}-${report.repository.name}-${report.commitSha.slice(0, 12)}.png`);
      trackEvent(AnalyticsEvents.pngExported, { provider: normalizedProvider(report) });
    } catch {
      setExportError(t("runner.exportPngFailed"));
    } finally {
      setExportMount(false);
      setIsExporting(false);
    }
  };

  const stars = liveStars ?? report?.repository.stars ?? null;
  // On the prerendered home, the head's meta line renders the deterministic
  // UTC form until mount, then switches to the live locale time + relative
  // phrasing — a controlled post-hydration update, never a mismatch.
  const prerenderedHome = usePrerenderedHome();
  const [liveMeta, setLiveMeta] = useState(!prerenderedHome);
  useEffect(() => {
    if (!liveMeta) setLiveMeta(true);
  }, [liveMeta]);
  const fullTimestamp = report
    ? liveMeta
      ? new Date(report.generatedAt).toLocaleString(i18n.language)
      : stableTimestamp(report.generatedAt, i18n.language)
    : "";

  return (
    <div className="runner">
      {report && showSticky && !isDemo ? (
        <div className="sticky-bar" role="region" aria-label={t("stickyBar.ariaLabel")}>
          <span className="sticky-repo">
            {report.repository.owner}/{report.repository.name}
            {typeof stars === "number" ? <StarBadge className="repo-stars" size={11} stars={stars} /> : null}
          </span>
          <span className="sticky-stats">
            {t("stickyBar.code", { count: report.total.code, code: formatNumber(report.total.code) })}
            {" · "}
            <span className={report.cached ? "ok" : ""}>{report.cached ? t("runner.cacheHit") : t("runner.freshRun")}</span>
          </span>
          <div className="sticky-actions">
            {/* Same component and callbacks as the in-flow action bar; the
                compact form keeps the fixed strip slim (core actions only). */}
            <ReportActions compact report={report} onRerun={onRerun} onReset={onReset} onExportPng={() => void exportPng()} isExporting={isExporting} exportError={exportError} placement="sticky" />
            <button
              type="button"
              className="copybtn sticky-jump-btn"
              onClick={() => document.getElementById("language-breakdown")?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" })}
            >
              {t("stickyBar.languages")}
            </button>
            <button
              type="button"
              className="copybtn sticky-jump-btn"
              onClick={() => document.getElementById("directory-structure")?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" })}
            >
              {t("stickyBar.structure")}
            </button>
            <button
              type="button"
              className="copybtn share-cta"
              onClick={() => {
                trackEvent(AnalyticsEvents.shareClicked, { share_type: "sticky_jump", placement: "sticky" });
                document.getElementById("share-showcase")?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
              }}
            >
              <Share2 size={13} /> {t("stickyBar.share")}
            </button>
            <button type="button" className="copybtn" onClick={() => window.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })} aria-label={t("stickyBar.top")}><ArrowUp size={13} /> {t("stickyBar.top")}</button>
          </div>
        </div>
      ) : null}
      <div className="runner-head" ref={headRef}>
        <div className="left">
          {report ? (
            <>
              <strong className="runner-repo">{report.repository.owner}/<wbr />{report.repository.name}</strong>
              {/* Source repository, moved up from the old bottom action row. */}
              <a className="runner-github-link" href={report.repository.htmlUrl} target="_blank" rel="noreferrer" aria-label={t("reportActions.githubAria", { repo: `${report.repository.owner}/${report.repository.name}` })}>
                <ExternalLink size={15} aria-hidden="true" />
              </a>
            </>
          ) : (
            <>
              <span className="pill"><span className={`dot ${status === "idle" ? "idle" : ""}`} />{t("runner.statusShort." + status)}</span>
              <code>$ {command}</code>
            </>
          )}
        </div>
        <div className="row-flex">
          {report ? (
            <span className="runner-meta">
              {report.refName} · {report.commitSha.slice(0, 7)} ·{" "}
              {/* 7-char sha for display only — URLs and exports keep the 12-char form. */}
              <time dateTime={report.generatedAt} title={liveMeta ? fullTimestamp : undefined}>{liveMeta ? formatRelativeTime(report.generatedAt, i18n.language) : fullTimestamp}</time>
            </span>
          ) : (
            <span>
              {t("runner.status." + status)}
              {isWorking && elapsedSec > 0 ? <b className="speed-val"> · {elapsedSec}s</b> : null}
            </span>
          )}
        </div>
      </div>
      <div className={`progress ${status === "queued" || status === "running" ? "indet" : ""}`}><i style={{ transform: `scaleX(${progressValue(status) / 100})` }} /></div>
      <span className="visually-hidden" aria-live="polite">{t("runner.status." + status)}</span>
      {!report ? <RunnerLog status={status} report={report} error={error} elapsedSec={elapsedSec} /> : null}
      {waitingMessage && isWorking ? <p className="retry-wait" role="status">{waitingMessage}</p> : null}
      {status === "failed" || status === "timedOut" ? <ErrorState code={errorCode} message={error} onRetry={onRerun} /> : null}
      {report ? (
        isDemo ? (
          <>
            <Summary stats={report.total} report={report} />
            <Charts report={report} variant="demo" />
          </>
        ) : (
          <>
            <Summary stats={report.total} report={report} baselineCode={baselineCode} />
            <ReportActions
              report={report}
              onRerun={onRerun}
              onReset={onReset}
              onExportPng={() => void exportPng()}
              isExporting={isExporting}
              exportError={exportError}
              placement="report_actions"
            />
            <Suspense fallback={null}>
              <CountingPolicyCard report={report} onEditOptions={onEditOptions} onSelectProfile={onSelectProfile} disabled={isWorking} pendingProfile={pendingProfile} />
            </Suspense>
            <div id="language-breakdown" className="report-anchor">
              <Charts report={report} variant="full" />
            </div>
            <Suspense fallback={null}>
              <DirectoryStructure report={report} onRerun={onRerun} />
            </Suspense>
            <Suspense fallback={null}>
              <ShareSection key={report.id} report={report} />
            </Suspense>
            {/* The animation downloads, queries and plays only when its
                below-fold section approaches the viewport. */}
            <DeferredGrowth report={report} canonicalReport={canonicalReport} />
            {/* Summary, Charts and the action bar stay eager: they are the
                content the visitor is waiting for. Everything below is a
                below-fold extra in its own Suspense boundary (null fallback —
                a shared boundary would flash siblings back to the fallback
                whenever a later chunk resolved). */}
            <Suspense fallback={null}>
              <SimilarRepos report={report} />
            </Suspense>
            <Suspense fallback={null}>
              <ReportAbout report={report} />
            </Suspense>
            <TechnicalDetails
              report={report}
              command={command}
              fullTimestamp={fullTimestamp}
              runLog={<RunnerLog status={status} report={report} error={error} />}
            />
          </>
        )
      ) : null}
      {exportMount && report ? (
        <div className="share-export-target" aria-hidden="true">
          {/* The capture card comes from the same lazy chunk as the share
              section; exportPng polls the ref until it commits. */}
          <Suspense fallback={null}>
            <ShareTickerCard ref={exportCardRef} report={report} stars={stars} />
          </Suspense>
        </div>
      ) : null}
    </div>
  );
}

// Collapsed-by-default home for everything a reader verifying the numbers
// needs: the speed/result readouts, the trust grid (commit, counter, ignored
// dirs), the run log and timing, and the counting-methodology note. The
// actions that used to live here moved to the ReportActions bar under the
// runner head.
function TechnicalDetails({
  report,
  command,
  fullTimestamp,
  runLog,
}: {
  report: Report;
  command: string;
  fullTimestamp: string;
  runLog: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <details className="report-details technical-details">
      <summary>{t("runner.technicalDetails")}</summary>
      <Suspense fallback={null}>
        <Insights report={report} />
      </Suspense>
      <div className="run-facts">
        <span>{t("runner.generated", { date: fullTimestamp, duration: report.durationMs, version: report.tokeiVersion })}</span>
        <span className={report.cached ? "ok" : ""}>{report.cached ? t("runner.cacheHit") : t("runner.freshRun")} · {report.durationMs}ms</span>
        <code>$ {command}</code>
      </div>
      {runLog}
      <p className="methodology-note">
        {t("runner.methodology")} <a href="/docs/methodology">{t("runner.methodologyLink")}</a>
      </p>
    </details>
  );
}

function ErrorState({ code, message, onRetry }: { code?: string; message: string | null; onRetry?: () => void }) {
  const { t } = useTranslation();
  // Fetched unconditionally (it is a single cached request) but rendered only
  // when the failure itself is attributed to the repository host, so the
  // official status backs up our attribution instead of the user taking our
  // word for it.
  const hostStatus = useGithubStatus();
  const helpKey = code && i18n.exists(`errorHelp.${code}`) ? `errorHelp.${code}` : "errorHelp.default";
  return (
    <div className="error-state" role="alert">
      <div>
        <span className="chart-tag">{code ?? t("error.failedCode")}</span>
        <h3>{message ?? t("runner.status.failed")}</h3>
        <p>{t(helpKey)}</p>
        {code === "github_unavailable" ? (
          <p className="host-status-line">
            {isHostDegraded(hostStatus)
              ? `${t("githubStatus.official")} ${hostStatus.description} `
              : `${t("githubStatus.officialOperational")} `}
            <a href="https://www.githubstatus.com" target="_blank" rel="noreferrer">{t("githubStatus.link")}</a>
          </p>
        ) : null}
        {onRetry ? <button type="button" className="copybtn retry-btn" onClick={onRetry}>{t("error.retry")}</button> : null}
      </div>
    </div>
  );
}

function RunnerLog({ status, report, error, elapsedSec = 0 }: { status: AppStatus; report: Report | null; error: string | null; elapsedSec?: number }) {
  return (
    <div className="log">
      {logLines(status, report, error, elapsedSec).map((line) => (
        <div key={line.text}><span className="ts">{line.ts}</span><span className={line.kind}>{line.text}</span></div>
      ))}
    </div>
  );
}
