// The route tree: homepage (form + example report), report routes, and the
// lazy tool/marketing pages. Split from main.tsx so the build-time prerender
// (scripts/prerender-home.mjs -> src/prerender-entry.tsx) can render the same
// App with react-dom/server without pulling in the client mount logic.
//
// Render-phase purity contract (see src/prerenderContext.ts): while the
// PrerenderedHomeProvider is active — during prerender and during the client's
// first hydration render — this tree must not read window.location-derived
// state the server cannot know (localStorage, matchMedia, Date.now). The
// prerender entry mocks a bare `window.location` at "/" before importing this
// module, so pathname reads stay valid in both environments.
import { QueryClient, useQuery } from "@tanstack/react-query";
import { History, Loader2, Play } from "lucide-react";
import React, { FormEvent, ReactNode, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { defaultRepoUrl, defaultRefName, siteLastUpdated, sourceRepoUrl } from "./constants";
import { fetchGrowthStats } from "./api";
import { isHostDegraded, useGithubStatus } from "./githubStatus";
import { trackEvent, providerFromRepoUrl } from "./analytics";
import { Topbar, publicReportLinks } from "./Topbar";
import { buildPublicReportUrl, parsePublicRepo } from "./badges";
import { Runner } from "./report/Runner";
import { ExploreRoute } from "./growth/ExploreRoute";
import { exploreKind } from "./growth/explorePages";
import { usePrerenderedHome, useExtensionPromo } from "./prerenderContext";
import { faqForLanguage, faqJsonLdScript } from "./homeFaq";
import { reportJsonLd } from "../functions/report-schema.js";
import { CORE_REPORT_INDEX_MIN_STARS, isCanonicalAnalysisOptions, MIN_INDEXABLE_REPORT_FILES, MIN_INDEXABLE_TAIL_CODE_LINES, reportCapsuleText, reportPageDescription, reportPageTitle } from "../functions/report-copy.js";
import { buildSnapshotReportUrl } from "./report/shared";
import "./styles.css";
// Core, not the lazy Explore chunk: the edge renders Explore markup before any script.
import "./styles/explore.css";
import initialReportData from "./initialReport.json";
import {
  commandText,
  formatCompactNumber,
  normalizedProvider,
} from "./reportUtils";
import type { AnalysisOptions, Report, Stats } from "./types";
import { useAnalysisRunner } from "./useAnalysisRunner";
import { AnalysisOptionsPanel, defaultAnalysisOptions, detectAnalysisPreset, legacyAnalysisOptions, parseAnalysisOptions } from "./AnalysisOptionsPanel";
import type { NamedAnalysisPresetId } from "./AnalysisOptionsPanel";

// The homepage extension promo comes from the injection context (see
// prerenderContext.ts): lazy on plain SPA loads, eager on the prerendered
// home so the served markup and the hydration render are identical.
// Marketing/tool pages are separate chunks; the home bundle no longer carries them.
const ComparePage = React.lazy(() => import("./pages/marketing").then((m) => ({ default: m.ComparePage })));
const CuratedComparePage = React.lazy(() => import("./pages/marketing").then((m) => ({ default: m.CuratedComparePage })));
const DiffPage = React.lazy(() => import("./pages/marketing").then((m) => ({ default: m.DiffPage })));
const BadgesPage = React.lazy(() => import("./pages/marketing").then((m) => ({ default: m.BadgesPage })));
const ExtensionPage = React.lazy(() => import("./pages/marketing").then((m) => ({ default: m.ExtensionPage })));
const LanguagePage = React.lazy(() => import("./pages/marketing").then((m) => ({ default: m.LanguagePage })));
const EmbedPage = React.lazy(() => import("./embed").then((m) => ({ default: m.EmbedPage })));

function GrowthLoadingBars() {
  return (
    <span className="growth-loading-bars" aria-hidden="true">
      <span />
      <span />
      <span />
      <span />
      <span />
    </span>
  );
}

function PageFallback() {
  const { t } = useTranslation();
  return (
    <div className="growth-state" role="status">
      <GrowthLoadingBars />
      {t("growth.loading")}
    </div>
  );
}

function RoutedPage({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={<PageFallback />}>
      {children}
    </Suspense>
  );
}

export function createAppQueryClient() {
  return new QueryClient({
    defaultOptions: {
      // refetchOnWindowFocus off: tab refocuses used to re-hit /api/stats and
      // friends after staleTime expired; the app refetches explicitly where it
      // matters, and polling jobs carry their own interval.
      queries: { staleTime: 60_000, retry: 1, refetchOnWindowFocus: false },
    },
  });
}

const samples = [
  { label: "react", repoUrl: defaultRepoUrl, refName: defaultRefName },
  { label: "vscode", repoUrl: "https://github.com/microsoft/vscode", refName: "" },
  { label: "vite", repoUrl: "https://github.com/vitejs/vite", refName: "" },
  { label: "axum", repoUrl: "https://github.com/tokio-rs/axum", refName: "" },
];

const RECENT_KEY = "octocounts.recentRepos";
const RECENT_MAX = 5;

type RecentEntry = { repoUrl: string; refName: string; label: string };

function loadRecentRepos(): RecentEntry[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is RecentEntry => typeof entry?.repoUrl === "string" && typeof entry?.label === "string")
      .map((entry) => ({ repoUrl: entry.repoUrl, refName: typeof entry.refName === "string" ? entry.refName : "", label: entry.label }))
      .slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

function saveRecentRepos(entries: RecentEntry[]) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(entries.slice(0, RECENT_MAX)));
  } catch {
    /* storage unavailable (private mode) — history is a nice-to-have */
  }
}

function useNearViewport<T extends HTMLElement>(rootMargin = "600px") {
  const ref = useRef<T>(null);
  // Prerendered home: the deferred sections' HTML already shipped inside the
  // page, so the first render (server and hydration) must include them; the
  // hydration contract forbids the client's first render from being emptier
  // than the served markup. Eager is also the steady state there — unmounting
  // already-painted content after hydration would collapse the page.
  const prerendered = usePrerenderedHome();
  const [isNear, setIsNear] = useState(prerendered);
  const [isFetchNear, setIsFetchNear] = useState(false);

  useEffect(() => {
    if (isFetchNear) return;
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setIsNear(true);
      setIsFetchNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setIsNear(true);
        setIsFetchNear(true);
        observer.disconnect();
      },
      { rootMargin },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [rootMargin, isFetchNear]);

  return { ref, isNear, isFetchNear };
}

// Wraps below-fold sections for IntersectionObserver-deferred mounting.
// `estimatePx` feeds the slot's content-visibility intrinsic size so the
// scrollbar approximates each section's real height before it mounts —
// sized per call site because the sections differ a lot (a one-line link
// grid vs. a multi-row tools grid), so no single value fits all.
function DeferredContent({ children, rootMargin = "300px", estimatePx = 240 }: { children: ReactNode; rootMargin?: string; estimatePx?: number }) {
  const { ref, isNear } = useNearViewport<HTMLDivElement>(rootMargin);
  return (
    <div className="deferred-slot" ref={ref} style={{ "--deferred-estimate": `${estimatePx}px` } as React.CSSProperties}>
      {isNear ? children : null}
    </div>
  );
}



// On report deep links the edge function server-renders the facts and embeds a
// machine-readable summary (#octocounts-report-summary). Seeding the runner
// from it shows the full report instantly and halves the perceived double
// download; the auto-run analysis then refreshes it from the live API.
function seedReportFromSsrSummary(): (Report & { canonicalUrl?: string }) | null {
  const node = document.getElementById("octocounts-report-summary");
  if (!node) return null;
  try {
    const summary = JSON.parse(node.textContent ?? "");
    // The URL is the only authority for which report this page is. A summary
    // describing any other repository (contaminated edge-cached HTML, a wrong
    // pairing upstream) must never drive the page — accepting it would render
    // another repo's line counts and meta description under this URL, the
    // exact "duplicate meta description" failure search consoles flag.
    const route = parsePublicReportPath(window.location.pathname);
    const parsedRoute = route ? parsePublicRepo(route.repoUrl) : null;
    if (!parsedRoute) return null;
    const summaryOwner = String(summary.repository?.owner ?? "").toLowerCase();
    const summaryRepo = String(summary.repository?.repo ?? "").toLowerCase();
    if (summaryOwner !== parsedRoute.owner.toLowerCase() || summaryRepo !== parsedRoute.repo.toLowerCase()) return null;
    return {
      canonicalUrl: summary.canonicalUrl,
      id: summary.reportId ?? "",
      repository: {
        owner: summary.repository.owner,
        name: summary.repository.repo,
        htmlUrl: summary.repository.htmlUrl,
        provider: summary.repository.provider,
      },
      refName: summary.refName,
      commitSha: summary.commitSha,
      generatedAt: summary.generatedAt,
      durationMs: summary.durationMs ?? 0,
      cached: true,
      tokeiVersion: summary.tokeiVersion ?? "",
      analysisKey: summary.analysisKey ?? "",
      analysisOptions: summary.analysisOptions ?? defaultAnalysisOptions,
      snapshotUrl: summary.snapshotUrl,
      countingPolicy: summary.countingPolicy,
      languageCount: summary.languageCount,
      languages: (summary.languages ?? []).map((language: { name: string; stats: Stats }) => ({
        name: language.name,
        stats: language.stats,
        children: [],
      })),
      total: summary.totals,
      stars: typeof summary.stars === "number" ? summary.stars : undefined,
    } as Report;
  } catch {
    return null;
  }
}

// Node (build-time prerender) has no document/window: there is no SSR summary
// and no route, which is exactly the homepage case — the bundled demo report
// is the prerender's seed, matching the client hydration render on "/".
const ssrSeed = typeof document === "undefined" ? null : seedReportFromSsrSummary();

/// The edge function decides a report URL's indexability when it server-
/// renders the page: saved snapshots, commit views and the low-star long tail
/// get noindex,follow, and that decision is stamped both into the robots meta
/// and the #octocounts-report-summary payload (`noindex`, with `stars`).
/// Captured once at module load so client-side metadata sync can never
/// upgrade an SSR noindex,follow page — a later report payload does not carry
/// the edge's inventory-aware computation (which curated-comparison repos are
/// exempt), so it cannot re-derive it either. The DOM robots value is the
/// fallback for SSR'd pages whose summary predates the flag.
function readSsrIndexability(): { noindex: boolean | undefined; stars: number | undefined } {
  if (typeof document === "undefined") return { noindex: undefined, stars: undefined };
  let noindex: boolean | undefined;
  let stars: number | undefined;
  try {
    const summary: unknown = JSON.parse(document.getElementById("octocounts-report-summary")?.textContent ?? "null");
    if (summary && typeof summary === "object") {
      const flag = (summary as { noindex?: unknown }).noindex;
      if (typeof flag === "boolean") noindex = flag;
      const starCount = (summary as { stars?: unknown }).stars;
      if (typeof starCount === "number") stars = starCount;
    }
  } catch {
    /* Corrupt summary: the robots meta below is the authority. */
  }
  if (noindex === undefined && window.location.pathname.startsWith("/github/")) {
    // Report routes only: there the robots meta IS the edge's decision for
    // this URL. Any other entry page (the home) says nothing about a report
    // URL the visitor analyzes next, so the flag stays unknown and the
    // client-side tail heuristic below may apply.
    noindex = /\bnoindex\b/.test(document.head.querySelector('meta[name="robots"]')?.getAttribute("content") ?? "");
  }
  return { noindex, stars };
}
const ssrIndexability = readSsrIndexability();

// On a report route with no URL-matching SSR seed, no seed at all beats the
// bundled demo repository: metadata falls back to the per-repo "Source line
// count report for owner/repo" line while the auto-run fetches the real
// report, so this URL can never present another repository's numbers. The
// demo seed stays for the homepage, where it is the point.
const seedReport = ssrSeed
  ? normalizeReport(ssrSeed)
  : typeof window === "undefined" || !window.location.pathname.startsWith("/github/")
    ? normalizeReport(initialReportData as unknown as Report)
    : null;

// Reads the pre-hydration DOM value of a form field so a visitor who typed
// into the prerendered page before React arrives keeps their text. This CANNOT
// happen in the useState initializer: the first client render must match the
// served tree byte for byte (the server rendered with the URL-derived value,
// and structure below the form — the demo note, the auto-run — depends on it),
// so adoption runs in a layout effect instead. React's hydration-time
// restoreControlledState rewrites the input to the server value first; the
// layout effect then re-writes the typed value back, both synchronously before
// the browser paints, so the visitor never sees the round trip.
function adoptPreHydrationInput(id: string, current: string): string {
  if (typeof document === "undefined") return current;
  const element = document.getElementById(id);
  return element instanceof HTMLInputElement && element.value !== current ? element.value : current;
}

export function App() {
  const { t, i18n } = useTranslation();
  const ExtensionPromo = useExtensionPromo();
  const [routePath, setRoutePath] = useState(() => window.location.pathname);
  // A visitor who lands directly on a specific report from search sees the
  // full marketing hero (tagline, subtitle, definition, install buttons,
  // sample chips) before any repository data — on mobile that pushed the
  // actual report over a screen down. Collapse the search form on report
  // routes; the homepage keeps the full pitch for first-time
  // visitors who have nothing else to look at yet.
  const isReportRoute = routePath.startsWith("/github/");
  // Report deep links name the repository in the URL, so the h1 is that
  // repository — parsed from the pathname, not the report payload, so it
  // renders before the analysis lands and never flashes a different repo.
  const reportRoute = isReportRoute ? parsePublicReportPath(routePath) : null;
  const reportRouteRepo = reportRoute ? parsePublicRepo(reportRoute.repoUrl) : null;
  useEffect(() => {
    let frame = 0;
    let attempts = 0;
    const scrollToLandingAnchor = () => {
      cancelAnimationFrame(frame);
      const id = window.location.hash.slice(1);
      if (id !== "extension" && id !== "badges") return;
      const locate = () => {
        const target = document.getElementById(id);
        if (target) {
          target.scrollIntoView({ block: "start" });
          return;
        }
        if (attempts++ < 12) frame = requestAnimationFrame(locate);
      };
      frame = requestAnimationFrame(locate);
    };
    scrollToLandingAnchor();
    window.addEventListener("hashchange", scrollToLandingAnchor);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", scrollToLandingAnchor);
    };
  }, []);
  const explore = exploreKind(routePath);
  if (explore) return <ExploreRoute kind={explore} />;
  // Two page contracts (SG-01): /compare is the generic tool; /compare/:slug
  // is a curated comparison whose facts the Pages Function server-renders and
  // re-injects as #octocounts-compare-data. The curated page renders from that
  // model so enabling JS keeps the comparison instead of discarding it.
  if (routePath === "/compare") return <RoutedPage><ComparePage /></RoutedPage>;
  // /languages and /languages/:slug: leaderboards whose model the Pages
  // Function server-renders and re-injects as #octocounts-language-data.
  if (routePath === "/languages" || routePath.startsWith("/languages/")) return <RoutedPage><LanguagePage /></RoutedPage>;
  if (routePath.startsWith("/compare/")) return <RoutedPage><CuratedComparePage /></RoutedPage>;
  if (routePath === "/diff") return <RoutedPage><DiffPage /></RoutedPage>;
  if (routePath === "/badges") return <RoutedPage><BadgesPage /></RoutedPage>;
  if (routePath === "/extension") return <RoutedPage><ExtensionPage /></RoutedPage>;
  if (routePath.startsWith("/embed/")) return <RoutedPage><EmbedPage /></RoutedPage>;

  const initialRequest = useMemo(() => initialRequestFromLocation(), []);
  const [repoUrl, setRepoUrl] = useState(() => initialRequest.repoUrl);
  const [refName, setRefName] = useState(() => initialRequest.refName);
  const [ambiguousRef, setAmbiguousRef] = useState(() => hasAmbiguousRefPath(initialRequest.repoUrl));
  // Pre-hydration typing adoption (see adoptPreHydrationInput). This also
  // means an adopted (typed) value does NOT trigger the auto-run below: the
  // [] effect closes over the first render's URL-derived repoUrl, and typing
  // is not a submit.
  useLayoutEffect(() => {
    const typedUrl = adoptPreHydrationInput("repo-url", repoUrl);
    const typedRef = adoptPreHydrationInput("repo-ref", refName);
    if (typedUrl !== repoUrl) setRepoUrl(typedUrl);
    if (typedRef !== refName) setRefName(typedRef);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A blank ref means "resolve the repository's default branch" — the form
  // never guesses one on the user's behalf. Once someone supplies a ref by
  // hand (including an intentional blank), opens a report/deep link, or
  // chooses a recent result, URL edits leave that choice alone. A newly
  // pasted unambiguous tree/commit URL is also explicit.
  const refIsExplicit = useRef(!initialRequest.freshHomepageForm);
  const [analysisOptions, setAnalysisOptions] = useState<AnalysisOptions>(() => initialRequest.analysisOptions ?? defaultAnalysisOptions);
  const [optionsPanelKey, setOptionsPanelKey] = useState(0);
  const {
    report,
    presetReports,
    waitingMessage,
    error,
    errorCode,
    isSubmitting,
    isFetchingReport,
    lastCommand,
    status,
    setLastCommand,
    runAnalysis,
    selectPresetReport,
    reset,
  } = useAnalysisRunner({
    repoUrl,
    // Analyze must use the ref the form displays, even when an empty repository
    // falls back to the demo repository. defaultRefName remains the runner's
    // fallback only when the form itself has no ref.
    refName,
    defaultRepoUrl,
    defaultRefName,
    // A server seed represents the default report URL only. A snapshot URL
    // carries explicit analysis options and must fetch that exact configuration
    // instead of briefly presenting the unrelated default SSR report.
    seedReport: initialRequest.analysisOptions || initialRequest.reportId ? null : seedReport,
    analysisOptions,
  });

  const autoRan = useRef(false);
  useEffect(() => {
    if (report?.analysisOptions && new URLSearchParams(window.location.search).has("reportId")) {
      setAnalysisOptions(report.analysisOptions);
      setOptionsPanelKey((key) => key + 1);
    }
  }, [report]);
  // A run occupies the button from submit through queued/running until the
  // report (or failure) lands — not just the initial POST. That includes the
  // report download after the job poll says "completed": isFetchingReport
  // keeps the run active so the button cannot restart it mid-fetch. The
  // terminal failure states (failed, timedOut) release it.
  const runActive = isSubmitting || isFetchingReport || status === "queued" || status === "running";

  // Profile pills recount with preserveReport, so the finished report stays
  // on screen while the new one is computed — runnerStatus keeps reporting
  // "cached" against the preserved report, so isWorking never fires and the
  // pills alone would look simply stuck. pendingProfile names the pill that
  // started the recount and clears when that profile's report lands, the run
  // fails, or the report goes away (fresh run or reset).
  const [pendingProfile, setPendingProfile] = useState<NamedAnalysisPresetId | null>(null);
  useEffect(() => {
    if (pendingProfile === null) return;
    const landed = report?.analysisOptions ? detectAnalysisPreset(report.analysisOptions) === pendingProfile : false;
    if (!report || error || landed) setPendingProfile(null);
  }, [report, error, pendingProfile]);

  // Shown only while GitHub self-reports a disruption, so users hitting a
  // failed analysis see the cause before they submit, not after.
  const hostStatus = useGithubStatus();

  // Recent chips start empty and load from localStorage after mount: the
  // stored list is visitor-private state the prerendered HTML cannot contain,
  // and reading it during the first render would make the hydration tree
  // diverge from the served markup. The chips appear once hydration settles.
  const [recentRepos, setRecentRepos] = useState<RecentEntry[]>([]);
  useEffect(() => {
    setRecentRepos(loadRecentRepos());
  }, []);
  useEffect(() => {
    if (!report || report === seedReport) return;
    if (report.repository.htmlUrl === defaultRepoUrl) return;
    const entry: RecentEntry = {
      repoUrl: report.repository.htmlUrl,
      refName: report.refName,
      label: `${report.repository.owner}/${report.repository.name}${report.refName ? ` @ ${report.refName}` : ""}`,
    };
    setRecentRepos((current) => {
      const next = [entry, ...current.filter((item) => item.repoUrl !== entry.repoUrl || item.refName !== entry.refName)].slice(0, RECENT_MAX);
      saveRecentRepos(next);
      return next;
    });
  }, [report]);

  useEffect(() => {
    if (!report || report === seedReport) return;
    const path = window.location.pathname;
    if (path === "/compare" || path === "/diff") return;
    const canonical = new URL(buildPublicReportUrl(report.repository.owner, report.repository.name, report.refName));
    const params = new URLSearchParams(window.location.search);
    params.delete("q");
    params.delete("url");
    params.delete("ref");
    if (params.has("reportId")) return;
    if (report.analysisOptions && !isCanonicalAnalysisOptions(report.analysisOptions)) {
      const snapshot = new URL(buildSnapshotReportUrl(report));
      snapshot.searchParams.forEach((value, key) => params.set(key, value));
      canonical.pathname = snapshot.pathname;
    }
    const query = params.toString();
    window.history.replaceState(null, "", canonical.pathname + (query ? `?${query}` : ""));
    setRoutePath(canonical.pathname);
  }, [report]);

  const playRecent = (entry: RecentEntry) => {
    trackEvent("recent_chip_clicked", { provider: providerFromRepoUrl(entry.repoUrl) });
    setRepoUrl(entry.repoUrl);
    // A chip owns both fields, so whatever was typed into the ref box is gone
    // on purpose and the next URL edit is free to derive again.
    refIsExplicit.current = true;
    setRefName(entry.refName);
    void runAnalysis(false, { repoUrl: entry.repoUrl, refName: entry.refName });
  };

  useEffect(() => {
    if (!autoRan.current && repoUrl) {
      autoRan.current = true;
      // A report deep link already carries the server-rendered report as the
      // seed (same data the edge page rendered from, at most 1h old). Skip the
      // auto-run: it would clear the seed, flash the runner, and re-download
      // what the page already has. Force refresh is still available by hand.
      if (ssrSeed && !initialRequest.analysisOptions && !initialRequest.reportId) return;
      // Trending's missing-count link is an explicit Analyze action. A direct
      // visit or reload of the same report URL only looks up a saved result.
      const fromTrending = document.referrer && new URL(document.referrer);
      const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      const analyzeTrending = navigation?.type === "navigate" && fromTrending
        && fromTrending.origin === window.location.origin && fromTrending.pathname === "/trending";
      void runAnalysis(false, initialRequest.reportId ? { reportId: initialRequest.reportId } : { cacheOnly: !analyzeTrending });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A sample chip fills the form and submits in one click — no typewriter
  // animation between the click and the request. busySample keeps the chip
  // visibly "working" and disables the row so an in-flight run cannot be
  // double-submitted by another chip.
  const [busySample, setBusySample] = useState<string | null>(null);

  const playSample = (sample: (typeof samples)[number]) => {
    trackEvent("sample_chip_clicked", { sample: sample.label, provider: providerFromRepoUrl(sample.repoUrl) });
    setBusySample(sample.repoUrl);
    refIsExplicit.current = false;
    setRefName(sample.refName);
    setRepoUrl(sample.repoUrl);
    setLastCommand(commandText(sample.repoUrl, sample.refName, false));
    void runAnalysis(false, { repoUrl: sample.repoUrl, refName: sample.refName })
      .finally(() => setBusySample(null));
  };

  // Page metadata only needs the settled input, not every keystroke.
  const [debouncedRepoUrl, setDebouncedRepoUrl] = useState(repoUrl);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedRepoUrl(repoUrl), 300);
    return () => window.clearTimeout(timer);
  }, [repoUrl]);

  useEffect(() => {
    syncPageMetadata({ report, repoUrl: debouncedRepoUrl, refName, defaultTitle: t("app.title"), defaultDescription: t("app.description"), defaultImageAlt: t("app.ogImageAlt") });
  }, [report, debouncedRepoUrl, refName, t, i18n.language]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void runAnalysis(false);
  };

  // Demo state = the bundled seed report is showing and no user run has
  // happened (any run nulls `report` before its own result lands).
  const demoActive = !isReportRoute && report === seedReport;

  const reportSearchRef = useRef<HTMLDetailsElement>(null);
  const analysisOptionsRef = useRef<HTMLDivElement>(null);
  const editAnalysisOptions = () => {
    if (reportSearchRef.current) reportSearchRef.current.open = true;
    const panel = analysisOptionsRef.current?.querySelector("details");
    if (panel) panel.open = true;
    // Center the options block first: the page-level .sticky-bar would
    // otherwise scroll the focused <select> under it. preventScroll keeps
    // native focus-into-view from cancelling or fighting the smooth scroll.
    analysisOptionsRef.current?.scrollIntoView({
      block: "center",
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
    analysisOptionsRef.current?.querySelector("select")?.focus({ preventScroll: true });
  };
  const analysisForm = (
    <>
      <form className="input-row" onSubmit={submit} aria-busy={runActive}>
        <span className="prompt" aria-hidden="true">$</span>
        <input
          id="repo-url"
          name="repoUrl"
          autoCapitalize="none"
          spellCheck={false}
          value={repoUrl}
          onChange={(event) => {
            const next = event.target.value;
            setRepoUrl(next);
            setAmbiguousRef(hasAmbiguousRefPath(next));
            // Only a fresh homepage form may derive a ref from the URL.
            // A hand-entered value — including an intentional blank — is
            // a stronger choice than any pasted tree path. A plain
            // repository URL leaves the ref blank: the backend resolves
            // the actual default branch (which may not be `main`).
            if (!refIsExplicit.current) {
              const urlRef = refFromRepoUrl(next);
              if (urlRef) {
                refIsExplicit.current = true;
                setRefName(urlRef);
              } else if (hasAmbiguousRefPath(next)) {
                // An ambiguous /tree/:ref/path URL asks the backend for
                // the repository default branch instead of guessing.
                refIsExplicit.current = true;
                setRefName("");
              }
            }
          }}
          placeholder={t("hero.placeholderUrl")}
          aria-label={t("hero.ariaUrl")}
        />
        <label className="ref">
          {t("hero.refLabel")}
          <input id="repo-ref" name="refName" autoCapitalize="none" spellCheck={false} value={refName} onChange={(event) => { refIsExplicit.current = true; setRefName(event.target.value); }} placeholder={t("hero.refPlaceholder")} aria-label={t("hero.ariaRef")} />
        </label>
        {/* Disabled for the entire run (not just the POST): a second
            click during queued/running would silently abort and restart
            the job. Cancel is the explicit escape hatch instead. */}
        <button className="btn" disabled={runActive}>
          {runActive ? <Loader2 className="spin" size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
          {t("hero.analyze")}
        </button>
        {runActive ? (
          <button type="button" className="copybtn input-cancel-btn" onClick={() => reset()}>
            {t("runner.cancel")}
          </button>
        ) : null}
      </form>
      <div ref={analysisOptionsRef}>
        <AnalysisOptionsPanel key={optionsPanelKey} options={analysisOptions} setOptions={setAnalysisOptions} hidePresets={isReportRoute} />
      </div>
      {ambiguousRef ? <p className="input-hint" role="status">{t("hero.ambiguousRef")}</p> : null}
    </>
  );

  return (
    <>
      <a className="skip-link" href="#main">{t("common.skipToContent")}</a>
      <main id="main" className="page">
        <Topbar />
        <section className={`hero ${isReportRoute ? "hero-compact" : ""}`} aria-labelledby="hero-title">
          <div className="hero-left">
            {isReportRoute ? (
              reportRouteRepo ? (
                <>
                  <h1 id="hero-title" className="title title-compact">{reportRouteRepo.owner}/<wbr />{reportRouteRepo.repo} {t("hero.reportHeadingSuffix")}</h1>
                  {report && `${report.repository.owner}/${report.repository.name}`.toLowerCase() === `${reportRouteRepo.owner}/${reportRouteRepo.repo}`.toLowerCase() ? (
                    // The server page's first paragraph, word for word.
                    <p className="report-route-sub" lang="en">{reportCapsuleText({ ...report, repoFullName: `${report.repository.owner}/${report.repository.name}` })}</p>
                  ) : (
                    <p className="report-route-sub">
                      {reportRoute?.refName ? t("hero.reportSubtitleRef", { ref: reportRoute.refName }) : t("hero.reportSubtitle")}
                    </p>
                  )}
                </>
              ) : (
                <h1 id="hero-title" className="title title-compact">OctoCounts</h1>
              )
            ) : (
              <>
                <h1 id="hero-title" className="title">{t("hero.title")}</h1>
                <p className="subtitle">
                  {t("hero.subtitle")}
                </p>
                <p className="hero-trust">
                  <Trans i18nKey="hero.trustLine" components={{ 1: <a href="https://github.com/huanglizhuo/blood-tokei" target="_blank" rel="noreferrer" /> }} />
                </p>
              </>
            )}
            {isHostDegraded(hostStatus) ? (
              <p className="host-status-hint" role="status">
                {hostStatus.description} — {t("githubStatus.degradedHint")}{" "}
                <a href="https://www.githubstatus.com" target="_blank" rel="noreferrer">{t("githubStatus.link")}</a>
              </p>
            ) : null}
            {isReportRoute ? (
              <details className="report-search" ref={reportSearchRef} open={!report || undefined}>
                <summary>{t("hero.editReport")}</summary>
                {analysisForm}
              </details>
            ) : analysisForm}
            {!isReportRoute && (
              <>
                <div className="quick-rows samples-row" role="group" aria-label={t("hero.ariaSamples")}>
                  <span className="samples-try">{t("samples.try")}</span>
                  {samples.map((sample) => (
                    <button
                      className={`chip ${busySample === sample.repoUrl ? "busy" : ""}`}
                      key={sample.repoUrl}
                      type="button"
                      disabled={runActive || busySample !== null}
                      aria-busy={busySample === sample.repoUrl}
                      onClick={() => playSample(sample)}
                    >
                      {sample.label}
                    </button>
                  ))}
                </div>
                {/* Secondary path to the extension: a plain text link to the
                    landing page. Install CTAs live in exactly one surface —
                    the promo panel below the example report — plus the
                    always-available topbar Install menu, so the same store
                    link is not repeated across the page. Analyze stays the
                    only solid primary button on the first screen. */}
                <div className="hero-paths hero-paths-line">
                  <span>{t("hero.alsoLine")}</span>
                  <a href="/extension">{t("extensionSection.learnMore")}</a>
                </div>
                {recentRepos.length > 0 ? (
                  <div className="quick-rows recent-rows" role="group" aria-label={t("recent.ariaLabel")}>
                    {recentRepos.map((entry) => (
                      <button
                        className="chip recent-chip"
                        key={`${entry.repoUrl}@${entry.refName}`}
                        type="button"
                        title={entry.repoUrl}
                        disabled={runActive}
                        onClick={() => playRecent(entry)}
                      >
                        <History size={12} aria-hidden="true" />
                        <span className="k">{t("recent.label")}</span>{entry.label}
                      </button>
                    ))}
                    <button
                      className="chip recent-clear"
                      type="button"
                      onClick={() => { setRecentRepos([]); saveRecentRepos([]); }}
                    >
                      {t("recent.clear")}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>
        </section>

        {/* The homepage runner starts as a read-only example report (the bundled
            seed); the moment a visitor starts a real analysis Runner drops the
            demo trim and renders the full report. */}
        <section>
          <div className={`section-h${report && !demoActive ? " visually-hidden" : ""}`}>
            <h2>{demoActive ? t("runner.exampleReport") : t("runner.title")}</h2>
            {demoActive ? null : <span className="sub">{t("runner.status." + status)}</span>}
          </div>
          <Runner
            command={lastCommand}
            status={status}
            report={report}
            error={error}
            waitingMessage={waitingMessage}
            errorCode={errorCode}
            onReset={reset}
            onEditOptions={editAnalysisOptions}
            onSelectProfile={(nextOptions) => {
              setAnalysisOptions(nextOptions);
              setOptionsPanelKey((key) => key + 1);
              const preset = detectAnalysisPreset(nextOptions);
              if (preset !== "custom" && selectPresetReport(preset)) {
                setPendingProfile(null);
                const url = new URL(window.location.href);
                url.searchParams.delete("reportId");
                url.searchParams.delete("analysis");
                window.history.replaceState(null, "", url);
                return;
              }
              setPendingProfile(preset === "custom" ? null : preset);
              void runAnalysis(false, { options: nextOptions, preserveReport: true });
            }}
            pendingProfile={pendingProfile}
            onRerun={() => void runAnalysis(true)}
            canonicalReport={presetReports.standard ?? (ssrSeed && reportRoute && !reportRoute.refName && !initialRequest.analysisOptions && !initialRequest.reportId ? seedReport ?? undefined : undefined)}
            variant={isReportRoute ? "full" : "demo"}
          />
        </section>

        {!isReportRoute ? <section id="extension" className="extension-promo">
          <div className="section-h"><h2>{t("extensionSection.title")}</h2><span className="sub">{t("extensionSection.subtitle")}</span></div>
          <Suspense fallback={null}><ExtensionPromo compact /></Suspense>
        </section> : null}

        {!isReportRoute ? <section className="section-compact home-answer">
          <div className="section-h"><h2>{t("homeAnswer.title")}</h2></div>
          <p>{t("homeAnswer.text")}</p>
          <p>
            <Trans i18nKey="homeAnswer.research" components={{ 1: <a href={`${i18n.language.startsWith("zh") ? "/zh" : ""}/research#cross-language-2026-10-27`} /> }} />
          </p>
        </section> : null}

        {!isReportRoute && <>
        {/* Section height estimates (desktop layout; the browser swaps in the
            remembered real size after first render): one row of index cards,
            a 3-row tools grid, a one-row use-case strip, and the pipeline +
            two rows of steps. */}
        <DeferredContent estimatePx={160}><PublicReportIndex /></DeferredContent>

        {/* One Tools grid replaces the four full forms that used to be embedded
            here (badge builder + wall, developer tools, compare, ref diff).
            Each card is a whole-click link to the page that owns the tool. */}
        <section id="tools">
          <div className="section-h">
            <h2>{t("tools.title")}</h2>
            <span className="sub">{t("tools.subtitle")}</span>
          </div>
          <DeferredContent estimatePx={480}><ToolsGrid /></DeferredContent>
        </section>

        <section className="section-compact">
          <div className="section-h">
            <h2>{t("useCases.title")}</h2>
            <span className="sub">{t("useCases.subtitle")}</span>
          </div>
          <DeferredContent estimatePx={220}>
            <div className="how">
              {(t("useCases.cases", { returnObjects: true }) as Array<{ title: string; text: string }>).map((item, idx) => (
                <div className="step" key={idx}>
                  <h3>{item.title}</h3>
                  <p>{item.text}</p>
                </div>
              ))}
            </div>
          </DeferredContent>
        </section>

        <section className="section-compact">
          <div className="section-h">
            <h2>{t("howItWorks.title")}</h2>
            <span className="sub">{t("howItWorks.subtitle")}</span>
          </div>
          <DeferredContent estimatePx={520}>
            <Pipeline />
            <div className="how">
              {(t("howItWorks.steps", { returnObjects: true }) as Array<{ num: string; title: string; text: string; code: string }>).map((step) => (
                <div className="step" key={step.num}>
                  <span className="n">{step.num}</span>
                  <h3>{step.title}</h3>
                  <p>{step.text}</p>
                  <div className="codeline">
                    <Trans i18nKey={`howItWorks.steps.${Number(step.num) - 1}.code`} components={{ 1: <span className="c" /> }} />
                  </div>
                </div>
              ))}
            </div>
          </DeferredContent>
        </section>

        {/* Real page content, not crawler-only markup: the homepage FAQ renders
            from the same shared module (src/homeFaq.ts) as the FAQPage JSON-LD
            below, so the visible answers and the structured data cannot drift.
            Replaces the request-time FAQ injection the Pages Function used to
            perform — the prerendered page ships it as first-class HTML. */}
        <HomeFaqSection />
        </>}

        <footer>
          <div className="footer-meta">
            <span>{t("footer.tagline")}</span>
            <p>
              <Trans i18nKey="footer.builtBy" components={{ 1: <a href="https://github.com/huanglizhuo" target="_blank" rel="noreferrer" /> }} />
              {" "}{t("footer.copyright")}
            </p>
            {/* Freshness/maintainer line moved out of the hero: the "last
                updated" fact serves returning visitors and crawlers, not the
                first screen's core path. The maintainer is already linked in
                the builtBy line directly above. */}
            <p className="footer-freshness">
              {t("hero.freshnessLabel")}: <time dateTime={siteLastUpdated}>{siteLastUpdated}</time>
            </p>
          </div>
          <nav className="footer-cols" aria-label={t("footer.navAria")}>
            <div className="footer-col">
              <h2>{t("footer.product")}</h2>
              <ul>
                <li><a href="/stats">{t("growth.nav.stats.label")}</a></li>
                <li><a href="/popular">{t("growth.nav.popular.label")}</a></li>
                <li><a href="/trending">{t("growth.nav.trending.label")}</a></li>
                <li><a href="/badges">{t("footer.badges")}</a></li>
                <li><a href="/extension">{t("footer.extension")}</a></li>
              </ul>
            </div>
            <div className="footer-col">
              <h2>{t("footer.docsCol")}</h2>
              <ul>
                <li><a href="/docs/api">{t("footer.apiDocs")}</a></li>
                <li><a href={i18n.language === "zh" ? "/zh/docs/github-sloc-counter" : "/docs/github-sloc-counter"}>{t("footer.slocGuide")}</a></li>
                <li><a href="/docs/github-token-counter">{t("footer.tokenCounter")}</a></li>
                <li><a href="/docs/codebase-cost-estimator">{t("footer.costEstimator")}</a></li>
                <li><a href="/docs/faq">{t("footer.faq")}</a></li>
                <li><a href="/docs/count-lines-of-code-github">{t("footer.countLines")}</a></li>
                <li><a href="/docs/github-language-bar-alternative">{t("footer.languageBar")}</a></li>
                <li><a href={i18n.language === "zh" ? "/zh/docs/methodology" : "/docs/methodology"}>{t("footer.methodology")}</a></li>
                <li><a href="/docs">{t("footer.allGuides")}</a></li>
              </ul>
            </div>
            <div className="footer-col">
              <h2>{t("footer.aboutCol")}</h2>
              <ul>
                <li><a href="/about">{t("footer.about")}</a></li>
                <li><a href="/privacy">{t("footer.privacy")}</a></li>
                <li><a href="/contact">{t("footer.contact")}</a></li>
                <li><a href={sourceRepoUrl} target="_blank" rel="noreferrer">{t("footer.github")}</a></li>
              </ul>
            </div>
          </nav>
        </footer>
      </main>
    </>
  );
}

// The homepage FAQ. Renders the shared FAQ module (src/homeFaq.ts) as
// collapsible question/answer rows (closed by default; click a question to
// expand its answer) plus the matching FAQPage JSON-LD; both switch with the
// active language. Deterministic: no date, storage, or viewport reads, so it
// prerenders and hydrates byte-identically.
function HomeFaqSection() {
  const { t, i18n } = useTranslation();
  const faq = faqForLanguage(i18n.language);
  return (
    <section className="section-compact home-faq" id="faq">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: faqJsonLdScript(i18n.language) }} />
      <div className="section-h">
        <h2>{t("homeFaq.title")}</h2>
        <span className="sub">{t("homeFaq.subtitle")}</span>
      </div>
      <div className="faq-list">
        {faq.map((item) => (
          <details className="faq-item" key={item.question}>
            <summary>
              <h3>{item.question}</h3>
              <span className="faq-marker" aria-hidden="true" />
            </summary>
            {item.answer.split(/\n\n+/).map((paragraph, index) => (
              <p key={index}>{paragraph}</p>
            ))}
          </details>
        ))}
      </div>
    </section>
  );
}

function PublicReportIndex() {
  const { t } = useTranslation();
  const { ref, isFetchNear } = useNearViewport<HTMLElement>();
  const query = useQuery({ queryKey: ["growth-stats"], queryFn: ({ signal }) => fetchGrowthStats(signal), staleTime: 5 * 60 * 1000, enabled: isFetchNear });
  const totals = query.data?.totals;
  const statsCopy = totals
    ? t("growth.index.stats", {
      reports: formatCompactNumber(totals.reportsGenerated),
      repos: formatCompactNumber(totals.repositoriesAnalyzed),
      lines: formatCompactNumber(totals.codeLinesCounted),
    })
    : t("growth.index.fallback");

  return (
    <section className="report-index" aria-label={t("growth.index.ariaLabel")} ref={ref}>
      <div className="report-index-head">
        <p>{statsCopy}</p>
      </div>
      <nav className="report-index-grid" aria-label={t("growth.index.navAria")}>
        {publicReportLinks.map((item) => (
          <a key={item.href} href={item.href} className={item.href === "/stats" ? "report-index-link primary" : "report-index-link"}>
            <strong>{t(`growth.nav.${item.key}.label`)}</strong>
            <em>{t(`growth.nav.${item.key}.detail`)}</em>
          </a>
        ))}
      </nav>
    </section>
  );
}

// Whole-click cards to the real tool pages. SPA routes first (they render the
// tool instantly); CLI / Action / MCP live in the source repository. Stats has
// no card here on purpose: the public report index above already links it.
function ToolsGrid() {
  const { t } = useTranslation();
  const tools = [
    { key: "badges", command: "[![SLOC](https://api.octocounts.com/badge/:owner/:repo)](...)", href: "/badges" },
    { key: "compare", command: "open /compare?left=…&right=…", href: "/compare" },
    { key: "diff", command: "open /diff?repo=…&base=v1.0&head=v1.1", href: "/diff" },
    { key: "api", command: "GET https://api.octocounts.com/api/stats", href: "/docs/api" },
    // Each tool links to its own guide rather than to a source directory, so
    // a visitor lands on usage, options and limits before the code.
    { key: "cli", command: "npx octocounts https://github.com/owner/repo --json", href: "/docs/cli" },
    { key: "action", command: "uses: huanglizhuo/octocounts-sloc-diff-action@v1", href: "/docs/github-action" },
    { key: "mcp", command: "npx octocounts-mcp", href: "/docs/mcp-server" },
  ];

  return (
    <div className="developer-tools tools-grid">
      {tools.map((tool) => (
        <a className="developer-tool" href={tool.href} key={tool.key}>
          <span className="chart-tag">{t(`tools.items.${tool.key}.title`)}</span>
          <p>{t(`tools.items.${tool.key}.text`)}</p>
          <code>{tool.command}</code>
        </a>
      ))}
    </div>
  );
}

// Path segments after which a github.com URL names a ref.
const githubRefMarkers = new Set(["tree", "blob", "commit", "commits"]);

/**
 * Reads the ref out of a pasted browse URL, so pasting
 * `https://github.com/owner/repo/tree/master` and pressing Analyze counts
 * `master`. The scheme is part of that: `new URL` throws without one, and the
 * catch below returns `""`. Nothing is lost by it — `parse_repo_url` rejects a
 * scheme-less string as `invalid_url`, so the submit fails either way, and the
 * `git@github.com:` form `parsePublicRepo` accepts cannot carry a browse path.
 *
 * Only the unambiguous shape counts: exactly one segment after the marker.
 * `/tree/main/src` is either branch `main` plus a directory or a branch named
 * `main/src`, and neither side can tell which: the API takes `refName` as an
 * opaque string, and `parse_repo_url` in `backend/src/github.rs` keeps only the
 * first two path segments, so the browse suffix never reaches the resolver.
 *
 * An ambiguous URL therefore leaves the field empty, which is a request, not a
 * guess: `resolve_github_ref` drops a blank ref and resolves the repository's
 * `default_branch` instead. The cost is that `/tree/develop/src` is counted on
 * the default branch rather than on `develop` — and succeeds, so there is no
 * error to notice. What there is instead is the ref itself: `report.refName` is
 * the ref the server resolved, and both the runner header and the trust panel's
 * REF row print it with no interaction, so the mismatch with the pasted URL is
 * on the page rather than only in the request. (`RunnerLog`'s
 * `resolved <ref> -> <sha>` repeats it, but that one is behind the collapsed
 * `run details` disclosure and does not count as surfaced.)
 *
 * Guessing `segments[3]` instead would send `release` for `/tree/release/1.0`
 * and turn a URL that names its ref exactly into a `ref_not_found`; slashes are
 * legal in a ref name and there is no local way to tell one from a directory.
 */
function refFromRepoUrl(value: string) {
  try {
    const url = new URL(value.trim());
    if (url.hostname !== "github.com") return "";
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length !== 4 || !githubRefMarkers.has(segments[2])) return "";
    return decodeRefSegment(segments[3]);
  } catch {
    return "";
  }
}

function hasAmbiguousRefPath(value: string) {
  try {
    const url = new URL(value.trim());
    const segments = url.pathname.split("/").filter(Boolean);
    return url.hostname === "github.com" && segments.length > 4 && githubRefMarkers.has(segments[2]);
  } catch {
    return false;
  }
}

/**
 * `url.pathname` is percent-encoded, but the ref goes to the API as data and is
 * re-encoded by `encodeRefPath` on the way into links. Decoded here it matches
 * what `parsePublicReportPath` produces from the same ref; left encoded it
 * became the ref name `release%2020.1` and double-encoded from there.
 *
 * A bare `%` throws and is not an error: `100%` is a legal branch name, so an
 * undecodable segment is kept rather than silently falling back to the default
 * branch.
 */
function decodeRefSegment(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function initialRequestFromLocation() {
  const params = new URLSearchParams(window.location.search);
  const queryRepo = params.get("q") ?? params.get("url");
  const queryRef = params.get("ref") ?? "";
  const analysisOptions = parseAnalysisOptions(params.get("analysis"));
  const reportId = params.get("reportId") || undefined;
  if (queryRepo) return { repoUrl: queryRepo, refName: queryRef, analysisOptions, reportId };

  const route = parsePublicReportPath(window.location.pathname);
  if (route) return { ...route, analysisOptions, reportId };

  // A brand-new homepage form starts with a blank ref (blank = the
  // repository's default branch); the flag only marks the form as fresh so
  // URL edits may still derive a ref from a pasted tree/commit path. Query
  // and report routes carry whatever ref their URL states, blank included.
  return { repoUrl: "", refName: "", analysisOptions, reportId, freshHomepageForm: true };
}


function normalizeReport(report: Report): Report {
  return {
    ...report,
    repository: { ...report.repository, provider: normalizedProvider(report) },
    analysisKey: report.analysisKey || report.tokeiVersion,
    // Legacy reports (options never persisted) were counted with docs, tests
    // and generated files included — filling them with today's canonical
    // default would pass isCanonicalAnalysisOptions and mislabel include-all
    // numbers as the public profile. legacyAnalysisOptions keeps the era's
    // semantics; see its definition in AnalysisOptionsPanel.
    analysisOptions: { ...legacyAnalysisOptions, ...(report.analysisOptions ?? {}) },
  };
}

function parsePublicReportPath(pathname: string) {
  const segments = pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (segments[0] === "github" && segments[1] && segments[2]) {
    const owner = segments[1];
    const repo = segments[2];
    const marker = segments[3];
    const refName = marker === "tree" || marker === "commit" ? segments.slice(4).join("/") : "";
    return { repoUrl: `https://github.com/${owner}/${repo}`, refName };
  }
  return null;
}

function syncPageMetadata({
  report,
  repoUrl,
  refName,
  defaultTitle,
  defaultDescription,
  defaultImageAlt,
}: {
  report: Report | null;
  repoUrl: string;
  refName: string;
  defaultTitle: string;
  defaultDescription: string;
  defaultImageAlt: string;
}) {
  const path = window.location.pathname;
  const isPublicReportPath = path.startsWith("/github/");
  if (!isPublicReportPath) {
    applyPageMetadata({
      title: defaultTitle,
      description: defaultDescription,
      canonical: `${window.location.origin}${path === "/zh" ? "/zh" : "/"}`,
      extraRobots: ",max-video-preview:-1",
      imageAlt: defaultImageAlt,
    });
    return;
  }

  const parsed = report ? { owner: report.repository.owner, repo: report.repository.name } : parsePublicRepo(repoUrl);
  const effectiveRef = report?.refName || refName.trim();
  const publicRoute = parsePublicReportPath(path);
  const refKind = path.split("/")[3];
  // A loaded report uses the edge function's own title/description builder,
  // so the rendered DOM keeps the metadata the server sent.
  const copy = report ? { repoFullName: `${report.repository.owner}/${report.repository.name}`, total: report.total, languages: report.languages, languageCount: report.languageCount, analysisOptions: report.analysisOptions, refKind, requestedRef: publicRoute?.refName } : null;
  const title = copy ? reportPageTitle(copy) : parsed ? `${parsed.owner}/${parsed.repo} SLOC report | OctoCounts` : defaultTitle;
  const description = copy
    ? reportPageDescription(copy)
    : parsed
      ? `Source line count report for ${parsed.owner}/${parsed.repo}: files, code lines, comments, blanks, and language totals.`
      : defaultDescription;
  const canonical = report
    ? buildCanonicalReportUrl(report, effectiveRef)
    : parsed
      ? buildCanonicalUrlForParsedRepo(parsed, repoUrl, effectiveRef)
      : window.location.origin + "/";

  // Keep the edge's noindex while a missing/custom report is still loading,
  // and never upgrade an SSR noindex,follow page: the edge's decision
  // (snapshot / commit view / low-star tail, including the curated-comparison
  // inventory exception) is captured at module load and always wins. The
  // client-side tail heuristic — sub-500 code lines, or stars below the core
  // threshold when known — only fires on reports no SSR decision covers, so
  // it cannot disagree with the server-rendered head either.
  const ssrDecided = typeof ssrIndexability.noindex === "boolean";
  const stars = report?.stars ?? ssrIndexability.stars;
  const noindex = refKind === "commit"
    || new URL(canonical).searchParams.has("reportId")
    || new URLSearchParams(window.location.search).has("analysis")
    || (ssrDecided ? ssrIndexability.noindex! : false)
    || (report ? report.total.files < MIN_INDEXABLE_REPORT_FILES
      || report.total.code < MIN_INDEXABLE_TAIL_CODE_LINES
      || (!ssrDecided && typeof stars === "number" && stars < CORE_REPORT_INDEX_MIN_STARS)
      : /\bnoindex\b/.test(document.head.querySelector('meta[name="robots"]')?.getAttribute("content") ?? ""));
  const image = report && !noindex
    ? `${import.meta.env.VITE_BADGE_API_BASE ?? "https://api.octocounts.com"}/og/${encodeURIComponent(normalizedProvider(report))}/${encodeURIComponent(report.repository.owner)}/${encodeURIComponent(report.repository.name)}`
    : `${window.location.origin}/og-image.jpg`;
  applyPageMetadata({ title, description, canonical, noindex, image, imageAlt: report && !noindex ? description : defaultImageAlt, extraRobots: ",max-video-preview:-1" });
  // Replace shell/previous-report markup even when the title and totals are unchanged.
  document.head.querySelectorAll('script[type="application/ld+json"]').forEach((node) => node.remove());
  if (report) {
    const script = document.createElement("script");
    script.type = "application/ld+json";
    script.textContent = JSON.stringify(reportJsonLd({
      ...report,
      reportId: report.id,
      provider: normalizedProvider(report),
      owner: report.repository.owner,
      repo: report.repository.name,
      repoFullName: `${report.repository.owner}/${report.repository.name}`,
      htmlUrl: report.repository.htmlUrl,
      canonicalUrl: canonical,
      description,
    })).replace(/</g, "\\u003c");
    document.head.appendChild(script);
  }
}

function buildCanonicalReportUrl(report: Report, ref: string) {
  // The edge seed already belongs to this public URL; legacy seeds can omit options.
  if (new URLSearchParams(window.location.search).has("reportId")
    || (report !== seedReport && report.analysisOptions && !isCanonicalAnalysisOptions(report.analysisOptions))) {
    return buildSnapshotReportUrl(report);
  }
  if (report === seedReport && window.location.pathname.split("/")[4] === "tree") {
    const root = new URL(buildPublicReportUrl(report.repository.owner, report.repository.name, ""));
    if (ssrSeed?.canonicalUrl === `https://octocounts.com${root.pathname}`) return root.href;
  }
  return buildCanonicalUrlForParsedRepo({ owner: report.repository.owner, repo: report.repository.name }, report.repository.htmlUrl, ref);
}

function buildCanonicalUrlForParsedRepo(parsed: { owner: string; repo: string }, _repoUrl: string, ref: string) {
  const route = parsePublicReportPath(window.location.pathname);
  const routeRepo = route ? parsePublicRepo(route.repoUrl) : null;
  // The route owns whether this is the default report, a branch, or a commit.
  // A cached report's resolved refName cannot recover that distinction (and a
  // hexadecimal branch name must not silently become a commit URL).
  if (routeRepo?.owner.toLowerCase() === parsed.owner.toLowerCase()
    && routeRepo.repo.toLowerCase() === parsed.repo.toLowerCase()) {
    return new URL(window.location.pathname, buildPublicReportUrl(parsed.owner, parsed.repo, "")).href;
  }
  return buildPublicReportUrl(parsed.owner, parsed.repo, ref);
}

// Applies title/description/og/twitter/canonical in one call; the per-branch
// og/twitter boilerplate used to be copy-pasted three times through this file.
let lastMetaFingerprint = "";
function applyPageMetadata({ title, description, canonical, extraRobots, noindex = false, image = `${window.location.origin}/og-image.jpg`, imageAlt = "OctoCounts" }: { title: string; description: string; canonical: string; extraRobots?: string; noindex?: boolean; image?: string; imageAlt?: string }) {
  // Fingerprint every value, not just the title: on report pages the title is
  // identical before and after the report arrives while the description (with
  // live line counts) and canonical change -- a title-only guard would skip
  // those updates entirely.
  const snapshot = new URLSearchParams(window.location.search).has("reportId");
  const fingerprint = JSON.stringify([title, description, canonical, extraRobots ?? "", snapshot, noindex, image, imageAlt]);
  if (fingerprint === lastMetaFingerprint) return;
  const previousFingerprint = lastMetaFingerprint;
  lastMetaFingerprint = fingerprint;
  const robots = snapshot || noindex ? "noindex,follow" : `index,follow,max-image-preview:large,max-snippet:-1${extraRobots ?? ""}`;
  const metas: Array<["name" | "property", string, string]> = [
    ["name", "description", description],
    ["name", "robots", robots],
    ["property", "og:title", title],
    ["property", "og:description", description],
    ["property", "og:url", canonical],
    ["property", "og:image", image],
    ["property", "og:image:alt", imageAlt],
    ["name", "twitter:title", title],
    ["name", "twitter:description", description],
    ["name", "twitter:image", image],
    ["name", "twitter:image:alt", imageAlt],
  ];
  // The prerendered homepage hydrates with a head that already carries the
  // active locale's metadata (and SSR-only tags like og:image dimensions
  // this writer never sets). When every value matches, skip the writes
  // entirely: mutating anyway would only risk clobbering the served head.
  if (previousFingerprint === "" && document.title === title && headMetadataMatches(metas, canonical)) return;
  if (!["/", "/zh"].includes(new URL(canonical).pathname)) {
    document.querySelectorAll('link[hreflang], #octocounts-home-page').forEach((node) => node.remove());
  }
  document.title = title;
  for (const [attr, key, content] of metas) setMeta(attr, key, content);
  setCanonical(canonical);
}

/// True when every meta this writer owns plus the canonical link already hold
/// the target values in the live DOM.
function headMetadataMatches(metas: Array<["name" | "property", string, string]>, canonical: string): boolean {
  const canonicalLink = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!canonicalLink || canonicalLink.href !== canonical) return false;
  for (const [attr, key, content] of metas) {
    const element = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
    if (!element || element.content !== content) return false;
  }
  return true;
}

function setMeta(attr: "name" | "property", key: string, content: string) {
  let element = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
  if (!element) {
    element = document.createElement("meta");
    element.setAttribute(attr, key);
    document.head.appendChild(element);
  }
  element.content = content;
}

function setCanonical(href: string) {
  let element = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!element) {
    element = document.createElement("link");
    element.rel = "canonical";
    document.head.appendChild(element);
  }
  element.href = href;
  const canonical = new URL(href);
  if (canonical.pathname.startsWith("/github/")) {
    const markdown = new URL(canonical);
    markdown.searchParams.set("format", "md");
    let alternate = document.head.querySelector<HTMLLinkElement>('link[rel="alternate"][type="text/markdown"]');
    if (!alternate) {
      alternate = document.createElement("link");
      alternate.rel = "alternate";
      alternate.type = "text/markdown";
      document.head.appendChild(alternate);
    }
    alternate.href = markdown.href;
  }
}

function Pipeline() {
  const { t } = useTranslation();
  const stages = ["url", "tarball", "tokei", "report"] as const;
  return (
    <div className="pipeline" aria-hidden="true">
      {stages.map((stage, index) => (
        <React.Fragment key={stage}>
          {index > 0 ? <span className="pipe-link"><i /></span> : null}
          <span className={`pipe-node ${stage === "report" ? "accent" : ""}`}>{t("howItWorks.pipeline." + stage)}</span>
        </React.Fragment>
      ))}
    </div>
  );
}
