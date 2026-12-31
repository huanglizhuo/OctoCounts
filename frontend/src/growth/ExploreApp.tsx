import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { skipToken, useQuery } from "@tanstack/react-query";
import { ExploreContext, type ExploreBootstrap } from "./ExploreContext";
import { ExploreFrame } from "./ExploreRoute";
import { exploreKind, type ExploreKind } from "./explorePages";
import { StatsPage, ReportListPage, TrendingPage, trendingSnapshotQueryOptions } from "../pages/explore";
import { EXPLORE_BREADCRUMB_LABELS, EXPLORE_COLLECTION_META, TRENDING_TITLE, statsDescription, statsUpdatedAt, trendingDescription, trendingOgImage, trendingOgImageAlt } from "../../functions/explore-meta.js";
import { trendingReportPath } from "../../functions/trending-sloc.js";
import { withReferencedEntities } from "../../functions/report-schema.js";

export function ExploreApp({ bootstrap }: { bootstrap?: ExploreBootstrap }) {
  const { i18n } = useTranslation();
  const [route, setRoute] = useState(() => bootstrap ?? {
    pathname: window.location.pathname, search: window.location.search, now: Date.now(), seeds: {},
  });
  const initial = useRef(true);
  const scrollTarget = useRef(0);
  const kind = exploreKind(route.pathname)!;

  useEffect(() => {
    const root = document.getElementById("root")!;
    root.dataset.ocReady = "explore";
    const previous = history.scrollRestoration;
    history.scrollRestoration = "manual";
    let scrollFrame = 0;
    const saveScroll = () => {
      cancelAnimationFrame(scrollFrame);
      scrollFrame = requestAnimationFrame(() => history.replaceState({ ...history.state, exploreScroll: window.scrollY }, ""));
    };
    const navigate = (url: URL, scroll: number) => {
      scrollTarget.current = scroll;
      setRoute((current) => ({ ...current, pathname: url.pathname, search: url.search, now: Date.now() }));
    };
    const click = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
      const url = new URL(link.href);
      if (url.origin !== location.origin || !exploreKind(url.pathname) || url.hash) return;
      const page = url.searchParams.get("page");
      if (page && (!/^[1-9]\d*$/.test(page) || !Number.isSafeInteger(Number(page)))) return;
      if (i18n.language === "zh") url.searchParams.set("lng", "zh");
      event.preventDefault();
      if (url.href === location.href) return;
      cancelAnimationFrame(scrollFrame);
      history.replaceState({ ...history.state, exploreScroll: window.scrollY }, "");
      history.pushState({ exploreScroll: 0 }, "", url);
      navigate(url, 0);
    };
    const pop = async (event: PopStateEvent) => {
      if (!exploreKind(location.pathname)) { location.reload(); return; }
      cancelAnimationFrame(scrollFrame);
      const url = new URL(location.href);
      const language = url.searchParams.get("lng");
      if (language && language !== i18n.language) {
        const { setLanguageForRender } = await import("../i18n");
        await setLanguageForRender(language === "zh" ? "zh" : "en");
      }
      if (url.href === location.href) navigate(url, Number(event.state?.exploreScroll) || 0);
    };
    document.addEventListener("click", click);
    window.addEventListener("popstate", pop);
    window.addEventListener("scroll", saveScroll, { passive: true });
    return () => {
      cancelAnimationFrame(scrollFrame);
      history.scrollRestoration = previous;
      delete root.dataset.ocReady;
      document.removeEventListener("click", click);
      window.removeEventListener("popstate", pop);
      window.removeEventListener("scroll", saveScroll);
    };
  }, [i18n]);

  useEffect(() => {
    if (initial.current) { initial.current = false; return; }
    const frame = requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(".growth-hero h1")?.focus({ preventScroll: true });
      window.scrollTo({ top: scrollTarget.current, behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  }, [route.pathname, route.search]);

  // Mirrors the trending snapshot the page component loads (same query key,
  // never fetching itself) so the metadata effect below re-runs once the
  // snapshot lands — the trending OG card and description need it.
  const trendingSnapshot = useQuery({ ...trendingSnapshotQueryOptions(), enabled: false }).data;

  const stats = useQuery<import("../types").GrowthStats>({ queryKey: ["growth-stats"], queryFn: skipToken }).data;

  useEffect(() => {
    if (bootstrap && route.pathname === bootstrap.pathname && route.search === bootstrap.search && i18n.language === "en") return;
    const url = new URL(location.href);
    if (i18n.language === "zh" || url.searchParams.has("lng")) {
      url.searchParams.set("lng", i18n.language === "zh" ? "zh" : "en");
      history.replaceState(history.state, "", url);
    }
    // SSR and client metadata must agree: the head the edge injects for each
    // collection page is the fixed copy in functions/explore-meta.js (not the
    // localized hero strings), so a client navigation re-applies exactly
    // that — a /stats → /trending hop lands on the trending title, the
    // trending OG card, and the trending .md twin, never the previous page's.
    const meta = EXPLORE_COLLECTION_META[kind];
    const title = meta.title;
    const description = kind === "trending"
      ? (trendingSnapshot ? trendingDescription(trendingSnapshot) : "Daily GitHub Trending repositories with stable OctoCounts source line count report links.")
      : kind === "stats" ? statsDescription(stats) : meta.description!;
    const canonical = new URL(route.pathname, "https://octocounts.com");
    const page = Number(new URLSearchParams(route.search).get("page"));
    if (page > 1) canonical.searchParams.set("page", String(page));
    const image = kind === "trending" && trendingSnapshot ? trendingOgImage(trendingSnapshot) : "https://octocounts.com/og-image.jpg";
    const imageAlt = kind === "trending" && trendingSnapshot
      ? trendingOgImageAlt(trendingSnapshot)
      : "OctoCounts source line count report preview";
    document.title = title;
    document.querySelector('link[rel="canonical"]')?.setAttribute("href", canonical.href);
    for (const [selector, value] of [
      ['meta[name="description"]', description], ['meta[property="og:description"]', description],
      ['meta[property="og:title"]', title], ['meta[name="twitter:title"]', title],
      ['meta[name="twitter:description"]', description], ['meta[property="og:url"]', canonical.href],
      ['meta[property="og:image"]', image], ['meta[property="og:image:alt"]', imageAlt],
      ['meta[name="twitter:image"]', image], ['meta[name="twitter:image:alt"]', imageAlt],
      ['meta[name="robots"]', url.searchParams.get("lng") === "zh" ? "noindex,follow" : page > 1 ? "noindex,follow,max-image-preview:large" : "index,follow,max-image-preview:large,max-snippet:-1"],
    ]) document.querySelector(selector)?.setAttribute("content", value);
    // The markdown twin follows the route; every collection page has a .md
    // alternate the edge advertises, so a client navigation re-points it.
    let alternate = document.head.querySelector<HTMLLinkElement>('link[rel="alternate"][type="text/markdown"]');
    if (!alternate) {
      alternate = document.createElement("link");
      alternate.rel = "alternate";
      alternate.type = "text/markdown";
      document.head.appendChild(alternate);
    }
    alternate.href = meta.mdAlternate;
    // A client navigation must not leave the previous collection's schema (or
    // its alternate links) in the head: re-emit this page's CollectionPage
    // JSON-LD and, on /trending, the RSS alternate the SSR head carries.
    if (bootstrap && (route.pathname !== bootstrap.pathname || route.search !== bootstrap.search)) {
      document.querySelectorAll('script[type="application/ld+json"], link[rel="alternate"][type="application/rss+xml"]').forEach((node) => node.remove());
      const script = document.createElement("script");
      script.type = "application/ld+json";
      script.textContent = JSON.stringify(withReferencedEntities(exploreCollectionJsonLd(kind, canonical.href, title, description, trendingSnapshot, statsUpdatedAt(stats)))).replace(/</g, "\\u003c");
      document.head.appendChild(script);
      if (kind === "trending") {
        const rss = document.createElement("link");
        rss.rel = "alternate";
        rss.type = "application/rss+xml";
        rss.title = TRENDING_TITLE;
        rss.href = "https://octocounts.com/trending.xml";
        document.head.appendChild(rss);
      }
    }
  }, [route.pathname, route.search, i18n.language, kind, bootstrap, trendingSnapshot, stats]);

  return <ExploreContext.Provider value={route}>
    <ExploreFrame kind={kind}>
      {kind === "stats" ? <StatsPage /> : kind === "trending" ? <TrendingPage /> : <ReportListPage kind={kind} />}
    </ExploreFrame>
  </ExploreContext.Provider>;
}

/// The JSON-LD a client navigation re-emits for the collection it lands on,
/// mirroring the SSR head's shape: CollectionPage for the four collections
/// (plus the snapshot-dependent ItemList when the trending data is already in
/// the query cache) and a WebPage for /stats, whose SSR head is a WebPage
/// with the stats Dataset as mainEntity.
function exploreCollectionJsonLd(kind: ExploreKind, canonical: string, title: string, description: string, trendingSnapshot: import("../../functions/trending-sloc.js").TrendingSnapshot | undefined, statsDate: string) {
  const breadcrumb = {
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "OctoCounts", item: "https://octocounts.com/" },
      { "@type": "ListItem", position: 2, name: EXPLORE_BREADCRUMB_LABELS[kind], item: canonical },
    ],
  };
  const node = kind === "stats"
    ? { "@type": "WebPage", mainEntity: { "@type": "Dataset", name: title, description, url: canonical, isAccessibleForFree: true, ...(statsDate ? { dateModified: statsDate } : {}) } }
    : {
      "@type": "CollectionPage",
      ...(kind === "trending" && trendingSnapshot ? {
        datePublished: trendingSnapshot.date,
        mainEntity: {
          "@type": "ItemList",
          itemListElement: trendingSnapshot.repositories.map((repo) => ({
            "@type": "ListItem",
            position: repo.rank,
            url: `https://octocounts.com${trendingReportPath(repo)}`,
            name: repo.fullName,
          })),
        },
      } : {}),
    };
  return {
    "@context": "https://schema.org",
    "@id": `${canonical}#webpage`,
    name: title,
    description,
    url: canonical,
    inLanguage: "en",
    publisher: { "@id": "https://octocounts.com/#organization" },
    isPartOf: { "@id": "https://octocounts.com/#website" },
    breadcrumb,
    ...node,
  };
}
