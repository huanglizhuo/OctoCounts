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
export function statsUpdatedAt(stats: { recentRepositories?: Array<{ generatedAt?: string }> } | undefined): string;
export function statsDescription(stats: { totals?: { reportsGenerated: number; repositoriesAnalyzed: number; linesCounted: number; languagesDetected: number } } | undefined): string;
export function listLead(kind: string, top: unknown, language?: string): string;
export function trendingLead(snapshot: unknown, language?: string): string;
export declare const EXPLORE_BREADCRUMB_LABELS: Record<ExploreCollectionKind, string>;
export function trendingDescription(snapshot: { date: string; repositories: unknown[] }): string;
export function trendingTopRepositories(snapshot: { repositories: Array<{ fullName: string }> }): string[];
export function trendingOgImage(snapshot: { date: string; repositories: unknown[] }, apiBase?: string): string;
export function trendingOgImageAlt(snapshot: { date: string; repositories: Array<{ fullName: string }> }): string;
