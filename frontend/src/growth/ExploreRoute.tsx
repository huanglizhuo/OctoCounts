import React, { Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { MarketingShell } from "./MarketingShell";
import { ExploreModuleError, ExploreSkeleton } from "./ExploreLoading";
import { loadedExplorePages, loadExplorePages } from "./explorePages";
import type { ExploreKind } from "./explorePages";

const Explore = React.lazy(() => loadExplorePages().then((m) => ({ default: m.ExploreApp })));

class ExploreBoundary extends React.Component<{ children: React.ReactNode; kind: ExploreKind }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <ExploreFrame kind={this.props.kind}><ExploreModuleError /></ExploreFrame> : this.props.children; }
}

export function ExploreRoute({ kind }: { kind: ExploreKind }) {
  // Fixed for the life of this route. Once the page module has loaded, a render
  // that read it again would swap the lazy wrapper for the module's component:
  // a different element type, so React rebuilds the whole page, and keyboard
  // focus and scroll position go with it.
  const [Page] = useState(() => loadedExplorePages()?.ExploreApp ?? Explore);
  return <ExploreBoundary kind={kind}><Suspense fallback={<ExploreFrame kind={kind}><ExploreSkeleton kind={kind} /></ExploreFrame>}>
    <Page />
  </Suspense></ExploreBoundary>;
}

export function ExploreFrame({ kind, children }: { kind: ExploreKind; children: React.ReactNode }) {
  const { t } = useTranslation();
  const key = kind === "stats" ? "growth.stats" : `growth.pages.${kind === "monoliths" ? "hall" : kind}`;
  // Visible breadcrumb matching the page's BreadcrumbList JSON-LD (home +
  // this collection). Rendered inside the React tree so the SSR markup and
  // the hydrated tree stay byte-identical.
  const breadcrumbLabel = t(`growth.breadcrumbs.${kind === "monoliths" ? "hall" : kind}`);
  return <MarketingShell>
    <nav className="ssr-breadcrumb" aria-label="Breadcrumb">
      <ol>
        <li><a href="/">OctoCounts</a></li>
        <li aria-current="page">{breadcrumbLabel}</li>
      </ol>
    </nav>
    <section className={`growth-hero${kind === "stats" ? "" : " list-hero"}`} aria-label={t(`${key}.title`)}>
      <h1 tabIndex={-1}>{t(`${key}.title`)}</h1>
      <p>{t(`${key}.subtitle`)}</p>
      {kind !== "stats" ? <p className="explore-policy">{t(`growth.explore.${kind === "trending" ? "trendingOrder" : `${kind}Policy`}`)} {kind !== "trending" ? <a href="/docs/methodology">{t("growth.pages.trending.methodology")}</a> : null}</p> : null}
    </section>
    {children}
  </MarketingShell>;
}
