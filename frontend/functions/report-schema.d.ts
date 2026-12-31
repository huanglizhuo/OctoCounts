import type { Report } from "../src/types";

export declare const ORGANIZATION_SAME_AS: readonly string[];

export function reportJsonLd(report: Pick<Report, "generatedAt" | "analysisKey" | "commitSha" | "refName" | "languages" | "total"> & Partial<Pick<Report, "tokeiVersion" | "countingPolicy">> & {
  canonicalUrl: string;
  repoFullName: string;
  description: string;
  htmlUrl: string;
  provider: string;
  owner: string;
  repo: string;
  reportId?: string;
  requestedRef?: string;
  refKind?: "tree" | "commit";
  languageCount?: number;
}, knownLanguageSlugs?: ReadonlySet<string> | readonly string[]): Record<string, unknown>;

export function withReferencedEntities(jsonLd: object): Record<string, unknown>;
