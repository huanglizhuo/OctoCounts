export type ExploreCollectionKind = "stats" | "recent" | "popular" | "monoliths" | "trending";

type CollectionMeta = {
  title: string;
  description?: string;
  canonical: string;
  mdAlternate: string;
};

export declare const TRENDING_TITLE: string;
export declare const STATS_TITLE: string;
export declare const STATS_DESCRIPTION: string;
export declare const EXPLORE_COLLECTION_META: Record<ExploreCollectionKind, CollectionMeta>;
export declare const EXPLORE_BREADCRUMB_LABELS: Record<ExploreCollectionKind, string>;
export function trendingDescription(snapshot: { date: string; repositories: unknown[] }): string;
export function trendingTopRepositories(snapshot: { repositories: Array<{ fullName: string }> }): string[];
export function trendingOgImage(snapshot: { date: string; repositories: unknown[] }, apiBase?: string): string;
export function trendingOgImageAlt(snapshot: { date: string; repositories: Array<{ fullName: string }> }): string;
