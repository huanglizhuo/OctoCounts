// Canonical head metadata for the five Explore collection routes (stats,
// recent, popular, trending, hall-of-monoliths). One module, two consumers:
// the edge SSR (functions/[[path]].js injects this into the shell's head) and
// the client's navigation metadata effect (src/growth/ExploreApp.tsx re-applies
// it on SPA navigation), so the head a client navigation lands on is exactly
// the head a full page load would serve — same title, same description, same
// OG card — instead of the localized hero strings drifting from the SSR copy.

export const TRENDING_TITLE = "Trending GitHub Repos with Lines of Code | OctoCounts";
export const STATS_TITLE = "GitHub Lines of Code Statistics | OctoCounts";
export const STATS_DESCRIPTION = "Aggregate OctoCounts report totals, repository coverage, source breakdown, language totals, and largest public repositories.";

export const EXPLORE_COLLECTION_META = {
  stats: {
    title: STATS_TITLE,
    description: STATS_DESCRIPTION,
    canonical: "https://octocounts.com/stats",
    mdAlternate: "https://octocounts.com/stats.md",
  },
  recent: {
    title: "Recently analyzed repositories | OctoCounts",
    description: "Recently analyzed public GitHub repositories with source line count reports: files, code, comment and blank lines per language, pinned to the commit counted.",
    canonical: "https://octocounts.com/recent",
    mdAlternate: "https://octocounts.com/recent.md",
  },
  popular: {
    title: "Lines of Code in the Most-Starred GitHub Repos | OctoCounts",
    description: "The most-starred public GitHub repositories with an OctoCounts report: file, code, comment and blank line counts, ranked by GitHub stars.",
    canonical: "https://octocounts.com/popular",
    mdAlternate: "https://octocounts.com/popular.md",
  },
  monoliths: {
    // Exactly 60 chars with the suffix (SEO audit H5): "largest repositories
    // by SLOC" keeps the ranking keyword and the site's core term.
    title: "Hall of Monoliths: largest repositories by SLOC | OctoCounts",
    description: "A live leaderboard of the largest public GitHub repositories by source lines of code. Data-only repositories and near-identical copies are left out.",
    canonical: "https://octocounts.com/hall-of-monoliths",
    mdAlternate: "https://octocounts.com/hall-of-monoliths.md",
  },
  trending: {
    // description, OG image and alt are snapshot-derived (below).
    title: TRENDING_TITLE,
    canonical: "https://octocounts.com/trending",
    mdAlternate: "https://octocounts.com/trending.md",
  },
};

/// Breadcrumb labels matching each page's BreadcrumbList JSON-LD.
export const EXPLORE_BREADCRUMB_LABELS = {
  stats: "Site stats",
  recent: "Recent reports",
  popular: "Popular reports",
  monoliths: "Hall of Monoliths",
  trending: "Trending repositories",
};

function formatCount(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/// Newest report date in a /api/stats payload: the only data date it carries.
export function statsUpdatedAt(stats) {
  return (stats?.recentRepositories ?? []).map((repo) => repo?.generatedAt).filter((value) => typeof value === "string" && value).sort().at(-1) ?? "";
}

export function statsDescription(stats) {
  const totals = stats?.totals;
  if (!totals) return STATS_DESCRIPTION;
  return `${formatCount(totals.reportsGenerated)} reports on ${formatCount(totals.repositoriesAnalyzed)} public GitHub repositories: ${formatCount(totals.linesCounted)} lines counted in ${formatCount(totals.languagesDetected)} languages, with sources and largest repos.`;
}

/// First sentence of a collection page: the top row's real figure and date, or
/// nothing when either is missing. Server, client and Markdown share it.
export function listLead(kind, top, language = "en") {
  const name = top?.repoFullName ?? (top?.owner && top?.repo ? `${top.owner}/${top.repo}` : "");
  const code = Number(top?.total?.code ?? top?.totalCode);
  const date = typeof top?.generatedAt === "string" ? top.generatedAt.slice(0, 10) : "";
  if (!name || !(code > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return "";
  const zh = language === "zh";
  const lines = formatCount(code);
  if (kind === "popular") return zh ? `有报告的仓库中 star 最多的是 ${name}，代码行数 ${lines}（报告日期 ${date}）。` : `The most-starred repository with a report is ${name}: ${lines} code lines, counted on ${date}.`;
  if (kind === "monoliths") return zh ? `榜单中最大的仓库是 ${name}，代码行数 ${lines}（报告日期 ${date}）。` : `The largest repository on this list is ${name}: ${lines} code lines, counted on ${date}.`;
  return zh ? `最新的报告是 ${name}，代码行数 ${lines}（生成于 ${date}）。` : `The latest report is ${name}: ${lines} code lines, counted on ${date}.`;
}

export function trendingLead(snapshot, language = "en") {
  const top = snapshot?.repositories?.[0];
  const code = Number(top?.sloc?.code);
  if (!top?.fullName || !(code > 0) || !snapshot.date) return "";
  return language === "zh"
    ? `${snapshot.date} 的 GitHub Trending 快照中排名第一的是 ${top.fullName}，代码行数 ${formatCount(code)}。`
    : `${top.fullName} tops the GitHub Trending snapshot of ${snapshot.date}, with ${formatCount(code)} code lines.`;
}

export function trendingDescription(snapshot) {
  return `Daily GitHub Trending repositories discovered on ${snapshot.date || "the latest snapshot"}, with stable OctoCounts source line count report links.`;
}

export function trendingTopRepositories(snapshot) {
  return snapshot.repositories.slice(0, 3).map((repo) => repo.fullName)
    .filter((name) => name.length <= 201 && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name));
}

export function trendingOgImage(snapshot, apiBase = "https://api.octocounts.com") {
  const url = new URL(`${apiBase.replace(/\/+$/, "")}/og/trending`);
  url.searchParams.set("date", snapshot.date);
  url.searchParams.set("count", String(snapshot.repositories.length));
  const top = trendingTopRepositories(snapshot);
  if (top.length) url.searchParams.set("top", top.join(","));
  return url.toString();
}

export function trendingOgImageAlt(snapshot) {
  const top = trendingTopRepositories(snapshot);
  return `GitHub Trending — Daily SLOC Snapshot ${snapshot.date}: ${snapshot.repositories.length} repositories${top.length ? `. Top repositories: ${top.join(", ")}` : ""}.`;
}
