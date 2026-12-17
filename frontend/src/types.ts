export type JobStatus = "queued" | "running" | "completed" | "failed";
export type AppStatus = JobStatus | "idle" | "cached" | "timedOut";
export type Scheme = "matrix" | "paper";
export type SortKey = "name" | keyof Stats;
export type PieItem = { label: string; value: number; color: string };
export type TickerRow = { label: string; value: number; color: string; percent: number };
export type AnalysisProfile = "default" | "source-only" | "production";

export type AnalysisOptions = {
  ignoredDirs: string[];
  ignoredLanguages: string[];
  profile: AnalysisProfile;
  includeDocs: boolean;
  includeTests: boolean;
  includeGenerated: boolean;
  respectGitattributes?: boolean;
};

export type CountingPolicy = {
  version: string;
  includeDocs: boolean;
  includeTests: boolean;
  includeGenerated: boolean;
  ignoredDirs: string[];
  ignoredLanguages: string[];
  repositoryAttributes: {
    status: "off" | "not_found" | "applied";
    generatedFiles: number;
    vendoredFiles: number;
    excludedFiles: number;
  };
};

export type Stats = {
  files: number;
  lines: number;
  code: number;
  comments: number;
  blanks: number;
};

export type LanguageReport = {
  name: string;
  stats: Stats;
  children: LanguageReport[];
};

export type DirectoryLanguageStat = {
  name: string;
  code: number;
  lines: number;
  files: number;
};

export type DirectoryNode = {
  path: string;
  name: string;
  stats: Stats;
  primaryLanguage?: string | null;
  languages?: DirectoryLanguageStat[];
  isOther?: boolean;
  children?: DirectoryNode[];
};

export type DirectoryTree = {
  reportId: string;
  maxDepth: number;
  maxChildrenPerDir: number;
  totalDirs: number;
  truncated: boolean;
  root: DirectoryNode;
};

export type RepositoryProvider = "github" | "gitHub";
export type AnalysisSource = "web" | "extension" | "github_action" | "cli" | "mcp" | "api" | "seed" | "github_trending" | "sloc_backfill" | "unknown";

export type HistorySummary = {
  firstDate: string;
  firstLines: number;
  latestDate: string;
  latestLines: number;
  sampleCount: number;
};

export type Report = {
  id: string;
  repository: { owner: string; name: string; htmlUrl: string; provider?: RepositoryProvider; stars?: number | null };
  refName: string;
  commitSha: string;
  generatedAt: string;
  durationMs: number;
  cached: boolean;
  tokeiVersion: string;
  analysisKey: string;
  analysisOptions: AnalysisOptions;
  countingPolicy?: CountingPolicy | null;
  snapshotUrl?: string;
  historySummary?: HistorySummary | null;
  languages: LanguageReport[];
  /** Full language count when `languages` is a truncated SEO card list. */
  languageCount?: number;
  /** GitHub stars at analysis time, when the payload carries them (SEO report
   *  and the SSR summary do; plain analysis responses may not). Drives the
   *  low-star tail noindex rule shared with the edge function. */
  stars?: number | null;
  total: Stats;
};

export type AnalyzeResponse =
  | { kind: "cached"; reportId: string; report: Report }
  | { kind: "job"; jobId: string; status: JobStatus };

export type JobRecord = {
  report?: Report;
  id: string;
  status: JobStatus;
  reportId?: string;
  error?: { code: string; message: string };
};

export type GrowthStats = {
  totals: {
    reportsGenerated: number;
    repositoriesAnalyzed: number;
    linesCounted: number;
    codeLinesCounted: number;
    languagesDetected: number;
  };
  windows: {
    reportsToday: number;
    reports7d: number;
    reports30d: number;
    repositoriesToday: number;
    repositories7d: number;
    repositories30d: number;
  };
  sources: Array<{ source: AnalysisSource; reports: number }>;
  languages: Array<{ language: string; code: number; lines: number; reports: number }>;
  topRepositories: GrowthRepositoryStat[];
  recentRepositories: GrowthRepositoryStat[];
};

export type GrowthRepositoryStat = {
  provider: RepositoryProvider;
  owner: string;
  repo: string;
  publicPath: string;
  htmlUrl: string;
  refName: string;
  generatedAt: string;
  total: Stats;
  topLanguage?: string;
};

export type RelatedReport = {
  provider: RepositoryProvider;
  owner: string;
  repo: string;
  repoFullName: string;
  publicPath: string;
  topLanguage?: string | null;
  totalCode: number;
  totalLines: number;
};

export type StarHistoryPoint = { date: string; stars: number };
export type SlocHistoryPoint = {
  date: string;
  // NOTE: stores tokei "code" lines (not total lines); display copy says code lines
  totalLines: number;
  // Per-language code lines at this sample (only present for rows written
  // after the per-language backfill shipped). Absent → the growth animation
  // models the split from the current snapshot.
  languages?: Record<string, number>;
};

export type RepoHistory = {
  provider: string;
  owner: string;
  repo: string;
  currentStars: number | null;
  starPoints: StarHistoryPoint[];
  slocPoints: SlocHistoryPoint[];
  slocBackfillInProgress: boolean;
  starBackfillAvailable: boolean;
  starBackfillInProgress: boolean;
};
