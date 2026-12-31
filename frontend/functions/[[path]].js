import { renderExplore, explorePreloads, validateExploreList, validateExploreStats } from "../.generated/explore-ssr.js";
import { trendingSloc, trendingReportPath, trendingIsStale, validateTrendingSnapshot } from "./trending-sloc.js";
import { ORGANIZATION_LOGO, ORGANIZATION_SAME_AS, reportJsonLd, withReferencedEntities } from "./report-schema.js";
import { CORE_REPORT_INDEX_MIN_STARS, engineName, MIN_INDEXABLE_REPORT_FILES, MIN_INDEXABLE_TAIL_CODE_LINES, MIN_RELATED_PEER_CODE_LINES, primaryLanguage, reportCapsuleText, reportFaq, reportHistorySummaryText, reportInsightsText, reportPageDescription, reportPageTitle, reportSourceLinks, reportTokenEstimateText, REPORT_RETENTION_TEXT, reportPolicyText } from "./report-copy.js";
import { EXPLORE_BREADCRUMB_LABELS, EXPLORE_COLLECTION_META, STATS_DESCRIPTION, STATS_TITLE, TRENDING_TITLE, trendingDescription, trendingOgImage, trendingOgImageAlt, trendingTopRepositories, listLead, statsDescription, statsUpdatedAt, trendingLead } from "./explore-meta.js";
import { comparePolicies } from "./counting-policy.js";
import { adjacentComparisons, COMPARE_REGISTRY, findCuratedComparison, relatedComparisons } from "./compare-registry.js";
import { LANGUAGES_PATH, LANGUAGE_HUB_TITLE, languageHubModel, languageLeaderboardModel, languagePageJsonLd, languageLeaderboardPath, languageOgImageAlt } from "./language-pages.js";
import { DIFF_GUIDE } from "./diff-copy.js";

// The editorial corpus (~150 KB) is only read on curated /compare/* routes,
// so load it on first use instead of parsing it on every isolate boot for
// every route (reports, sitemap, trending, ...). The promise is shared so
// concurrent compare requests still trigger a single module load.
let compareEditorialPromise;
function loadCompareEditorial() {
  compareEditorialPromise ??= import("./compare-editorial.js").then((module) => module.COMPARE_EDITORIAL);
  return compareEditorialPromise;
}

const API_BASE = "https://api.octocounts.com";
const BOOT_SCRIPT_HASH = "'sha256-FicpDD0E+LHnCtkOksH8XSyhcyVf9WTvN8AaGh5KJj8='";
// Per-URL content lastmod, mirroring frontend/content/content-manifest.json
// (seo.test.mjs asserts the two stay in sync). A date moves ONLY when that
// page's content really changes — never blanket-refresh all of them (SG-07).
const ZH_DOC_PAGES = new Set(["github-sloc-counter", "methodology", "faq", "cli", "mcp-server", "github-action", "best-sloc-counter-tools", "github-token-counter", "codebase-cost-estimator", "largest-codebases", "api", "tokei-vs-cloc-vs-scc", "count-lines-of-code-github", "tokei-online", "glossary"]);
// Static pages outside /docs that have a Chinese twin under /zh.
const ZH_ROOT_PAGES = new Set(["research", "about", "docs"]);
const STATIC_SITEMAP_ENTRIES = [
  { loc: "https://octocounts.com/zh/docs", lastmod: "2026-12-31" },
  { loc: "https://octocounts.com/zh/docs/glossary", lastmod: "2026-12-31" },
  { loc: "https://octocounts.com/zh/docs/cli", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/docs/mcp-server", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/docs/github-action", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/docs/best-sloc-counter-tools", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/docs/methodology", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/docs/github-sloc-counter", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/docs/faq", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/docs/github-token-counter", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/docs/codebase-cost-estimator", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/docs/count-lines-of-code-github", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/docs/tokei-online", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/research", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/about", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/docs/largest-codebases", lastmod: "2026-12-20" },
  { loc: "https://octocounts.com/zh/docs/api", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh/docs/tokei-vs-cloc-vs-scc", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/zh", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/compare", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/diff", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/stats", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/recent", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/popular", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/trending", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/hall-of-monoliths", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/badges", lastmod: "2026-12-09" },
  { loc: "https://octocounts.com/extension", lastmod: "2026-11-01" },
  { loc: "https://octocounts.com/docs", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/github-token-counter", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/codebase-cost-estimator", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/github-sloc-counter", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/api", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/cli", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/mcp-server", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/github-action", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/methodology", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/glossary", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/faq", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/octocounts-vs-cloc", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/github-language-bar-alternative", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/best-sloc-counter-tools", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/tokei-online", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/count-lines-of-code-github", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/github-repository-size-checker", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/octocounts-vs-tokei", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/octocounts-vs-scc", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/count-lines-without-cloning", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/github-api-count-lines", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/tokei-vs-cloc-vs-scc", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/docs/largest-codebases", lastmod: "2026-12-20" },
  { loc: "https://octocounts.com/research", lastmod: "2026-12-20" },
  { loc: "https://octocounts.com/about", lastmod: "2026-12-26" },
  { loc: "https://octocounts.com/privacy", lastmod: "2026-12-31" },
  { loc: "https://octocounts.com/contact", lastmod: "2026-12-26" },
];

// llms.txt / llms-full.txt are intentionally absent from every XML sitemap:
// sitemaps enumerate indexable web pages, and text/plain resources surface in
// Search Console as unindexable. Answer engines fetch llms.txt directly via
// the robots.txt pointer, so it loses nothing by staying out of the sitemaps.
// The homepage's own visible freshness line and the curated /compare/* pages
// follow the manifest too.
const COMPARE_CONTENT_LASTMOD = "2026-12-26";
const REPORT_CONTENT_LASTMOD = "2026-12-26";
const LANGUAGE_CONTENT_LASTMOD = "2026-12-26";
const LIVE_COLLECTION_PATHS = new Set(["/stats", "/recent", "/popular", "/hall-of-monoliths"]);

export async function onRequest(context) {
  let response = await routeRequest(context);
  const url = new URL(context.request.url);
  if (url.hostname !== "octocounts.com" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    const headers = new Headers(response.headers);
    headers.set("X-Robots-Tag", "noindex, nofollow");
    response = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
  if (!url.pathname.startsWith("/github/")) return response;
  let routes;
  try {
    const paths = new Set([url.pathname, url.pathname.replace(/\.md$/, "")]);
    routes = [...paths].map(path => parseGitHubRoute(path.split("/").filter(Boolean).map(decodeURIComponent))).filter(Boolean);
  } catch {
    return response;
  }
  if (!routes.length) return response;
  const headers = new Headers(response.headers);
  const tags = await Promise.all(routes.map(route => repositoryCacheTag(route.provider, route.owner, route.repo)));
  headers.set("cache-tag", [...new Set(["octo-html", ...tags, ...(headers.get("cache-tag") || "").split(",").filter(Boolean)])].join(","));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const TEXT_ENCODER = new TextEncoder();
const REPO_TAG_CACHE_MAX = 10_000;
const repoTagCache = new Map();

async function repositoryCacheTag(provider, owner, repo) {
  const key = `${provider}:${owner}/${repo}`.toLowerCase();
  const cached = repoTagCache.get(key);
  if (cached) return cached;
  const digest = await crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(key));
  const tag = "octo-repo-" + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  if (repoTagCache.size >= REPO_TAG_CACHE_MAX) repoTagCache.clear();
  repoTagCache.set(key, tag);
  return tag;
}

function acceptsMarkdownOverHtml(acceptHeader) {
  if (!acceptHeader) return false;
  const qualities = new Map();
  for (const value of acceptHeader.split(",")) {
    const [rawType, ...parameters] = value.split(";");
    const mediaType = rawType.trim().toLowerCase();
    if (mediaType !== "text/markdown" && mediaType !== "text/html") continue;
    let quality = 1;
    let valid = true;
    for (const parameter of parameters) {
      const match = parameter.trim().match(/^q\s*=\s*([^\s]+)$/i);
      if (!match) continue;
      quality = Number(match[1]);
      valid = Number.isFinite(quality) && quality > 0 && quality <= 1;
      if (!valid) break;
    }
    if (valid) qualities.set(mediaType, Math.max(quality, qualities.get(mediaType) ?? 0));
  }
  const markdown = qualities.get("text/markdown") ?? 0;
  return markdown > 0 && markdown >= (qualities.get("text/html") ?? 0);
}

async function routeRequest(context) {
  const url = new URL(context.request.url);
  // Canonical URL normalization in one hop: apex host, clean slashes, strip
  // page=1, collapse .html / /home / /home-zh / /index, normalize homepage ?lng,
  // lowercase /languages/* slugs, and 301 legacy comparison aliases.
  const target = new URL(url);
  let redirectStatus = 308;
  let shouldRedirect = false;

  if (target.hostname === "www.octocounts.com") {
    target.hostname = "octocounts.com";
    shouldRedirect = true;
  }
  if (target.searchParams.get("page") === "1") {
    target.searchParams.delete("page");
    shouldRedirect = true;
  }
  // The launch kit is an internal repository resource. Preserve a legacy
  // language query while directing both historic public paths to the stable
  // extension section in one hop, including a trailing slash.
  if (["/launch-kit", "/launch-kit/", "/launch-kit.html"].includes(target.pathname)) {
    const launchTarget = new URL("/#extension", target.origin);
    launchTarget.search = target.search;
    return Response.redirect(launchTarget, 308);
  }
  if (target.pathname !== "/" && (target.pathname.endsWith("/") || target.pathname.includes("//"))) {
    target.pathname = target.pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
    shouldRedirect = true;
  }
  if (target.pathname.endsWith(".html") && target.pathname !== "/404.html" && !target.pathname.startsWith("/github/")) {
    const stripped = target.pathname.slice(0, -5);
    if (stripped === "/home") target.pathname = "/";
    else if (stripped === "/home-zh") {
      target.pathname = "/zh";
      target.searchParams.delete("lng");
    } else target.pathname = stripped === "/index" ? "/" : stripped;
    shouldRedirect = true;
  }
  if (["/home", "/home-zh", "/index"].includes(target.pathname)) {
    target.pathname = target.pathname === "/home-zh" || target.searchParams.get("lng") === "zh" ? "/zh" : "/";
    target.searchParams.delete("lng");
    shouldRedirect = true;
  }
  const legacyQueryReport = legacyQueryReportPath(target);
  if (legacyQueryReport) {
    return Response.redirect(new URL(legacyQueryReport, target.origin), 308);
  }
  if (target.pathname === "/" && target.searchParams.get("lng") === "zh") {
    target.pathname = "/zh";
    target.searchParams.delete("lng");
    shouldRedirect = true;
  } else if (target.pathname === "/" && target.searchParams.get("lng") === "en") {
    target.searchParams.delete("lng");
    shouldRedirect = true;
  } else if (target.pathname === "/zh" && target.searchParams.get("lng") === "zh") {
    target.searchParams.delete("lng");
    shouldRedirect = true;
  } else if (target.pathname === "/zh" && target.searchParams.get("lng") === "en") {
    target.pathname = "/";
    target.searchParams.delete("lng");
    shouldRedirect = true;
  }
  if (target.pathname.startsWith(`${LANGUAGES_PATH}/`)) {
    const lowerPath = target.pathname.toLowerCase();
    if (target.pathname !== lowerPath) {
      target.pathname = lowerPath;
      shouldRedirect = true;
    }
  }
  const compareAliasMatch = target.pathname.match(/^\/compare\/([^/]+?)(\.md)?$/i);
  if (compareAliasMatch && compareAliasMatch[1].toLowerCase() === "fiber-vs-gin") {
    target.pathname = `/compare/gin-vs-fiber${compareAliasMatch[2] ? ".md" : ""}`;
    redirectStatus = 301;
    shouldRedirect = true;
  }
  if (shouldRedirect) {
    return Response.redirect(target, redirectStatus);
  }
  // A trailing .md suffix selects the markdown twin of the same page
  // (/github/o/r.md, /compare/x-vs-y.md, /docs/methodology.md, ...); route
  // matching below runs on the stripped path so every ref variant resolves.
  const routePath = url.pathname.endsWith(".md") ? url.pathname.slice(0, -3) : url.pathname;
  let parts;
  try {
    parts = routePath.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return notFoundResponse();
  }
  // ?format=md is the explicit opt-in for any client (browsers included); the
  // .md suffix is the linkable form. Neither depends on the user agent.
  const markdownRequested = routePath !== url.pathname || url.searchParams.get("format") === "md"
    || acceptsMarkdownOverHtml(context.request.headers.get("accept"));
  // Canonical URLs serve the same indexable HTML to every user agent.

  const legacyReport = LEGACY_REPORT_REDIRECTS[parts.slice(0, 3).join("/").toLowerCase()];
  if (legacyReport && routePath === url.pathname && !url.searchParams.has("reportId")) {
    if (!parseGitHubRoute(parts)) return notFoundResponse();
    const suffix = routePath.split("/").slice(4).join("/");
    return Response.redirect(new URL(`${legacyReport}${suffix ? `/${suffix}` : ""}${url.pathname.endsWith(".md") ? ".md" : ""}${url.search}`, url.origin), 308);
  }

  // IndexNow key verification file. The backend submits URLs with this key;
  // both the Pages and backend environments must share the same INDEXNOW_KEY.
  const indexNowKey = context.env.INDEXNOW_KEY;
  if (indexNowKey && url.pathname === `/${indexNowKey}.txt`) {
    return new Response(indexNowKey, {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        // The key file is immutable per key rotation; a day of shared-cache
        // TTL is plenty and keeps validators from re-downloading it.
        "cache-control": "public, max-age=86400",
        ...securityHeaders(),
      },
    });
  }

  if (url.pathname === "/sitemap.xml") {
    return sitemapIndexResponse(context);
  }

  if (url.pathname === "/sitemap-static.xml") {
    return staticSitemapResponse(context);
  }

  if (url.pathname === "/sitemap-compare.xml") {
    return compareSitemapResponse(context);
  }

  if (url.pathname === "/sitemap-languages.xml") {
    return languagesSitemapResponse(context);
  }

  // Report shards are split by tier (`-core-`: repositories with at least
  // 1,000 GitHub stars; `-tail-`: the rest). The un-tiered files stay served
  // so a sitemap index cached by a search engine keeps resolving.
  const reportsSitemapPage = url.pathname.match(/^\/sitemap-reports-(?:(core|tail)-)?(\d+)\.xml$/);
  if (reportsSitemapPage) {
    return reportsSitemapResponse(context, { tier: reportsSitemapPage[1] ?? null, page: Number(reportsSitemapPage[2]) });
  }
  // Any other sitemap-looking URL is not a sitemap this site publishes:
  // answer 404 here rather than letting the asset layer fall back to the
  // SPA shell and return HTML 200 under a .xml address.
  if (/^\/sitemap[^/]*\.xml$/.test(url.pathname)) {
    return sitemapNotFoundResponse();
  }

  if (parts[0] === "github") {
    const route = parseGitHubRoute(parts);
    if (routePath !== url.pathname) {
      // Decode the original path so a final component consisting only of ".md" survives.
      const literal = parseGitHubRoute(url.pathname.split("/").filter(Boolean).map(decodeURIComponent));
      if (literal) {
        const explicit = url.searchParams.get("format") === "md";
        if (explicit || url.searchParams.has("analysis") || url.searchParams.has("reportId")) {
          return reportResponse(context, literal, { markdown: explicit });
        }
        const exact = await fetchSeoReport(context, literal);
        if (exact.state === "ok") return reportResponse(context, literal, { result: exact });
        if (exact.state === "unavailable") return serviceUnavailableResponse(await indexHtml(context), reportUnavailableMeta(literal), { markdown: true });
        if (route) {
          const legacy = await fetchSeoReport(context, route);
          if (legacy.state !== "missing") return reportResponse(context, route, { markdown: true, suffix: true, result: legacy });
        }
        return reportResponse(context, literal, { result: exact });
      }
    }
    if (!route) return notFoundResponse();
    return reportResponse(context, route, { markdown: markdownRequested, suffix: routePath !== url.pathname });
  }

  if (routePath === "/recent" || routePath === "/popular") {
    return listPageResponse(context, routePath.slice(1), url, { markdown: markdownRequested });
  }

  // Language leaderboards: the hub and one page per language, each with a
  // Markdown twin. Slugs are lowercase by contract; a mixed- or upper-case
  // spelling (an external link typed by hand) 308s to the canonical casing
  // instead of 404ing, so it still consolidates link equity.
  if (routePath === LANGUAGES_PATH || routePath.startsWith(`${LANGUAGES_PATH}/`)) {
    const languageSlug = routePath === LANGUAGES_PATH ? null : routePath.slice(LANGUAGES_PATH.length + 1);
    if (languageSlug && languageSlug !== languageSlug.toLowerCase()) {
      const target = new URL(url);
      target.pathname = url.pathname.toLowerCase();
      return Response.redirect(target, 308);
    }
    return languagePageResponse(context, languageSlug, { markdown: markdownRequested });
  }

  if (url.pathname === "/trending.xml") {
    return trendingFeedResponse(context);
  }

  if (routePath === "/trending") {
    return trendingPageResponse(context, { markdown: markdownRequested });
  }

  if (routePath === "/stats") {
    return statsPageResponse(context, { markdown: markdownRequested });
  }

  if (routePath === "/hall-of-monoliths") {
    return listPageResponse(context, "monoliths", url, { markdown: markdownRequested });
  }

  if (parts[0] === "compare" && parts.length === 2) {
    const curated = findCuratedComparison(parts[1].toLowerCase());
    if (curated) {
      const canonicalPath = `/compare/${curated.slug}${url.pathname.endsWith(".md") ? ".md" : ""}`;
      if (url.pathname !== canonicalPath) {
        const target = new URL(url);
        target.pathname = canonicalPath;
        return Response.redirect(target, 308);
      }
      return curatedCompareResponse(context, curated, { markdown: markdownRequested });
    }
    // Unknown comparison slugs are not curated content; they fall through to
    // static asset handling, which answers 404 in production.
  }

  if (routePath === "/compare" || routePath === "/diff") {
    return comparePageResponse(context, routePath, { markdown: markdownRequested });
  }

  if (routePath === "/badges") {
    return badgesPageResponse(context, { markdown: markdownRequested });
  }

  if (routePath === "/extension") {
    return extensionPageResponse(context, { markdown: markdownRequested });
  }

  // Embeddable iframe cards: served from the same SPA bundle but with
  // frame-ancestors relaxed (only for /embed/) and noindex — embeds are for
  // humans on third-party pages, not for crawlers.
  if (parts[0] === "embed" && parts[1] === "github" && parts.length === 4) {
    if (!isGitHubPathPart(parts[2]) || !isGitHubPathPart(parts[3])) return notFoundResponse();
    return embedPageResponse(context, parts);
  }

  // Docs articles (DOC_MARKDOWN_PAGES) are static HTML; their markdown twins are
  // pre-generated files in public/docs/. Served through the function (rather
  // than relying on the bare .md asset) so ?format=md and explicit
  // requests get a guaranteed text/markdown type and the /docs/* cache policy.
  if (parts[0] === "docs" && parts.length === 2 && DOC_MARKDOWN_PAGES.has(parts[1]) && markdownRequested) {
    return docsMarkdownResponse(context, parts[1]);
  }

  // /research is a static article pair (public/research.html plus its
  // pre-generated research.md), served through the function — like the docs
  // articles — so ?format=md and explicit markdown requests get a guaranteed
  // text/markdown type instead of relying on the bare .md asset.
  if (parts[0] === "research" && parts.length === 1 && markdownRequested) {
    return researchMarkdownResponse(context);
  }

  if (routePath === "/" || routePath === "/zh") {
    return homePageResponse(context, { markdown: markdownRequested, isZh: routePath === "/zh" });
  }

  if (parts[0] === "zh") {
    if (parts.length === 2 && parts[1] === "llms.txt") return withHtmlSecurity(await context.env.ASSETS.fetch(context.request));
    const isRootPage = parts.length === 2 && ZH_ROOT_PAGES.has(parts[1]);
    if (!isRootPage && (parts.length !== 3 || parts[1] !== "docs" || !ZH_DOC_PAGES.has(parts[2]))) {
      return notFoundResponse();
    }
    if (markdownRequested) {
      return isRootPage
        ? staticMarkdownResponse(context, `/zh/${parts[1]}.md`)
        : docsMarkdownResponse(context, parts[2], { locale: "zh" });
    }
    return withHtmlSecurity(await context.env.ASSETS.fetch(context.request));
  }

  // Bare .md assets with no function route of their own (public/about.md).
  // Every function-rendered twin returned above; this catches the rest so
  // they go out through markdownResponse with the same text/markdown type
  // and noindex X-Robots-Tag as every other twin. Function-served responses
  // bypass the asset layer's _headers, so that file cannot be relied on for
  // this. A miss or an HTML fallback returns a real 404.
  if (markdownRequested) {
    const assetUrl = new URL(url);
    assetUrl.pathname = `${routePath}.md`;
    assetUrl.search = "";
    const asset = await context.env.ASSETS.fetch(new Request(assetUrl.toString(), { method: "GET" }));
    if (asset.ok && !asset.headers.get("content-type")?.includes("text/html")) return markdownResponse(asset.body, "public, max-age=3600");
    return notFoundResponse("Markdown not found", true);
  }

  return withHtmlSecurity(await context.env.ASSETS.fetch(context.request));
}

// Fallback for pre-migration databases only: the report API's canonicalSlug
// (see reportResponse) is now the primary rename-redirect mechanism.
const LEGACY_REPORT_REDIRECTS = {
  "github/huanglizhuo/octocount": "/github/huanglizhuo/OctoCounts",
};

const DOC_MARKDOWN_PAGES = new Set(["github-token-counter", "codebase-cost-estimator", "github-sloc-counter", "api", "cli", "mcp-server", "github-action", "methodology", "glossary", "faq", "octocounts-vs-cloc", "github-language-bar-alternative", "best-sloc-counter-tools", "tokei-online", "count-lines-of-code-github", "github-repository-size-checker", "octocounts-vs-tokei", "octocounts-vs-scc", "count-lines-without-cloning", "github-api-count-lines", "tokei-vs-cloc-vs-scc", "largest-codebases"]);

function docsMarkdownResponse(context, slug, options = {}) {
  return staticMarkdownResponse(context, `${options.locale === "zh" ? "/zh" : ""}/docs/${slug}.md`, options);
}

async function staticMarkdownResponse(context, pathname, options = {}) {
  const url = new URL(context.request.url);
  url.pathname = pathname;
  url.search = "";
  const asset = await context.env.ASSETS.fetch(new Request(url.toString(), context.request));
  if (!asset.ok) return asset;
  if (asset.headers.get("content-type")?.includes("text/html")) return notFoundResponse("Markdown not found", true);
  return markdownResponse(asset.body, "public, max-age=3600", options);
}

function researchMarkdownResponse(context, options = {}) {
  return staticMarkdownResponse(context, "/research.md", options);
}

function legacyQueryReportPath(url) {
  if (url.pathname !== "/") return "";
  const rawRepository = url.searchParams.get("q") ?? url.searchParams.get("url");
  if (!rawRepository) return "";

  try {
    // The no-JavaScript forms on the guides submit what the reader typed:
    // `owner/repo` or `github.com/owner/repo` as well as a full URL.
    const shorthand = rawRepository.trim().match(/^(?:(?:www\.)?github\.com\/)?([^/\s:]+)\/([^/\s:]+?)\/?$/i);
    const normalized = rawRepository.startsWith("git@github.com:")
      ? rawRepository.replace("git@github.com:", "https://github.com/")
      : shorthand && shorthand.slice(1).every((part) => part.length <= 100 && isGitHubPathPart(part) && !/^\.+$/.test(part))
        ? `https://github.com/${shorthand[1]}/${shorthand[2]}`
        : rawRepository.trim();
    const repository = new URL(normalized);
    if (repository.hostname.toLowerCase() !== "github.com") return "";

    const segments = repository.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (segments.length < 2 || !isGitHubPathPart(segments[0]) || !isGitHubPathPart(segments[1])) return "";

    const owner = encodeURIComponent(segments[0]);
    const repo = encodeURIComponent(segments[1].replace(/\.git$/i, ""));
    const embeddedRef = segments[2] === "tree" || segments[2] === "commit" ? segments.slice(3).join("/") : "";
    const refName = (url.searchParams.get("ref") ?? embeddedRef).trim();
    const extras = new URLSearchParams(url.search);
    extras.delete("q");
    extras.delete("url");
    extras.delete("ref");
    const suffix = extras.toString() ? `?${extras.toString()}` : "";
    if (!refName) return `/github/${owner}/${repo}${suffix}`;

    const marker = /^[a-f0-9]{7,40}$/i.test(refName) ? "commit" : "tree";
    const encodedRef = refName.split("/").map(encodeURIComponent).join("/");
    return `/github/${owner}/${repo}/${marker}/${encodedRef}${suffix}`;
  } catch {
    return "";
  }
}

function isGitHubPathPart(value) {
  return /^[a-z0-9_.-]+$/i.test(value);
}

function parseGitHubRoute(parts) {
  if (parts.length < 3 || !isGitHubPathPart(parts[1]) || !isGitHubPathPart(parts[2])) return null;
  const marker = parts[3];
  if (parts.length > 3 && (parts.length < 5 || !["tree", "commit"].includes(marker))) return null;
  if (marker === "commit" && (parts.length !== 5 || !/^[a-f0-9]{7,40}$/i.test(parts[4]))) return null;
  const refName = marker === "tree" || marker === "commit" ? parts.slice(4).join("/") : "";
  if (refName && /[\x00-\x20\x7f]/.test(refName)) return null;
  return {
    provider: "github",
    owner: parts[1],
    repo: parts[2],
    refName,
    refKind: marker,
  };
}

async function reportResponse(context, route, options = {}) {
  const requestUrl = new URL(context.request.url);
  // Older live-share links serialized these exact public defaults. Only strip
  // the value we emitted, so custom options and saved snapshots retain their semantics.
  const legacyLiveOptions = '{"ignoredDirs":[],"ignoredLanguages":[],"profile":"default","includeDocs":false,"includeTests":false,"includeGenerated":false}';
  if (!requestUrl.searchParams.has("reportId") && requestUrl.searchParams.get("analysis") === legacyLiveOptions
    && requestUrl.searchParams.getAll("analysis").length === 1) {
    requestUrl.searchParams.delete("analysis");
    return Response.redirect(requestUrl, 308);
  }
  // The SEO cache has its own counting options; custom links need a saved ID
  // before it can safely supply their counts to HTML or social previews.
  if (requestUrl.searchParams.has("analysis") && !requestUrl.searchParams.has("reportId")) {
    const message = "Open this page with JavaScript enabled to analyze the requested counting options. Share the saved result for matching HTML and markdown counts.";
    if (options.markdown) return markdownResponse(message, "private, no-store", options);
    return htmlResponse(injectHeadAndNoscript(await indexHtml(context), { ...reportUnavailableMeta(route), description: message, robots: "noindex,follow", bodyContent: `<p>${escapeHtml(message)}</p>` }), "private, no-store");
  }
  // A 404 from the report API means the repository genuinely has no cached
  // report: serve the noindex fallback WITH HTTP 404. It used to answer 200,
  // which made every un-analyzed /github/* URL a soft 404 — crawlers saw a
  // successful, crawlable page carrying only boilerplate. Browsers still
  // render a 404 body, so the JS analysis flow on the fallback page keeps
  // working; only the status line changed. A 5xx, network error, or timeout is
  // transient — answering 503 + no-store keeps crawlers retrying instead of
  // caching a noindex (or letting the CDN cache one) for an indexable page.
  // Only fetch the optional related-repositories panel after the report
  // lookup succeeds and passes missing/redirect/thin-content checks, so 404s,
  // 503s, and 308s never waste an edgeWorkerFetch subrequest on /api/seo/related.
  const indexPromise = options.markdown ? null : indexHtml(context);
  // Server-Timing for this route: the two upstream waits and the render.
  const spans = {};
  const reportStarted = Date.now();
  const result = options.result ?? await fetchSeoReport(context, route);
  spans.report = Date.now() - reportStarted;
  if (result.state === "missing") {
    if (requestUrl.searchParams.has("reportId")) {
      const message = "This saved result is no longer available. Open the repository report to request a new analysis.";
      if (options.markdown) return markdownResponse(message, "private, no-store", { ...options, status: 404 });
      const meta = reportUnavailableMeta(route);
      return htmlResponse(injectHeadAndNoscript(await indexPromise, { ...meta, robots: "noindex,follow", title: `${route.owner}/${route.repo}: saved result unavailable | OctoCounts`, description: message, bodyContent: `<p>${escapeHtml(message)}</p>` }), "private, no-store", { status: 404 });
    }
    const missingCacheControl = "public, max-age=60, s-maxage=1800, stale-while-revalidate=3600";
    if (options.markdown) return markdownResponse(reportMissingMarkdown(route), missingCacheControl, { ...options, status: 404 });
    return htmlResponse(injectFallback(await indexPromise, route), missingCacheControl, { status: 404 });
  }
  if (result.state === "unavailable") {
    return serviceUnavailableResponse(options.markdown ? "" : await indexPromise, reportUnavailableMeta(route), options);
  }

  const report = result.report;
  // A renamed repository still answers here: the API resolves the requested
  // slug through its recorded redirect chain and returns the row's payload
  // with `canonicalSlug` ("react/react" for a /github/facebook/react request)
  // naming the key that row is actually filed under. 308 to that spelling so
  // link equity consolidates on one page per repository. This runs BEFORE the
  // integrity guard below — a renamed repo's payload legitimately carries a
  // repoFullName the route does not spell — and before the casing-only check
  // further down, with the same mechanics: the .md twin's suffix and the query
  // string are preserved and the plain Response.redirect sets no cache
  // headers. The slug must cohere with the payload it rode in on (the API
  // derives both from one row), so a mangled or foreign body falls through to
  // the guard instead of redirecting somewhere unverified.
  const canonicalSlug = typeof report.canonicalSlug === "string" ? report.canonicalSlug : "";
  const [canonicalOwner, canonicalRepo] = canonicalSlug.split("/");
  if (
    canonicalSlug &&
    isGitHubPathPart(canonicalOwner) &&
    isGitHubPathPart(canonicalRepo) &&
    canonicalSlug.toLowerCase() === String(report.repoFullName ?? "").toLowerCase() &&
    canonicalSlug.toLowerCase() !== `${route.owner}/${route.repo}`.toLowerCase()
  ) {
    const suffix = options.suffix ? ".md" : "";
    const refPath = route.refName ? `/${requestUrl.pathname.split("/")[4]}/${route.refName.split("/").map(encodeURIComponent).join("/")}` : "";
    return Response.redirect(new URL(`/github/${canonicalOwner}/${canonicalRepo}${refPath}${suffix}${requestUrl.search}`, requestUrl.origin), 308);
  }
  // The report must belong to the URL that requested it. Any upstream mixup
  // (a mis-keyed cache tier serving one repo's payload for another) would
  // otherwise SSR one repository's numbers under a different repository's
  // URL — a 200 with a wrong, page-identical meta description, which is
  // exactly the "duplicate meta descriptions" class Bing Webmaster Tools
  // flagged across /github/* pages. Fail closed: 503 + no-store (never
  // cached) asks crawlers to retry instead of indexing wrong content.
  if (!reportMatchesRoute(report, route)) {
    return serviceUnavailableResponse(options.markdown ? "" : await indexPromise, reportUnavailableMeta(route), options);
  }
  if (route.refName && !report.isSnapshot) {
    const refPath = route.refName.split("/").map(encodeURIComponent).join("/");
    report.publicPath = `/github/${encodeURIComponent(report.owner)}/${encodeURIComponent(report.repo)}/${route.refKind}/${refPath}`;
    report.canonicalUrl = `https://octocounts.com${report.publicPath}`;
    report.refKind = route.refKind;
    report.requestedRef = route.refName;
  }
  // Title and description come from the module the hydrated page also uses,
  // so the server and client metadata agree; options narrower than the
  // canonical public set are labelled in both.
  report.title = reportPageTitle(report);
  report.description = reportPageDescription(report);
  // Below the indexable floor the page would be a thin URL Google crawls and
  // drops; answer the same hard 404 the missing branch does so the URL leaves
  // the index (and stop paying the render). Totals live in the same payload
  // the guard above just validated, so no second fetch is needed. The 404
  // body is still the working SPA shell, and the interactive app continues to
  // serve the analysis itself — only the indexable report page retires.
  const reportFiles = report.total?.files;
  if (!report.isSnapshot && typeof reportFiles === "number" && reportFiles < MIN_INDEXABLE_REPORT_FILES) {
    const missingCacheControl = "public, max-age=60, s-maxage=1800, stale-while-revalidate=3600";
    if (options.markdown) return markdownResponse(reportMissingMarkdown(route), missingCacheControl, { ...options, status: 404 });
    return htmlResponse(injectFallback(await indexPromise, route), missingCacheControl, { status: 404 });
  }
  // The store matches owner/repo case-sensitively, so a mistyped or
  // mixed-case external link (e.g. /github/Facebook/React) resolves to the
  // canonical casing only via the report itself. 308 it so link equity lands
  // on the URL the canonical tag and sitemap use. Markdown requests redirect
  // to the canonical casing with their .md suffix preserved.
  const comparePath = options.suffix ? requestUrl.pathname.slice(0, -3) : requestUrl.pathname;
  if (report.publicPath && report.publicPath.toLowerCase() === comparePath.toLowerCase() && report.publicPath !== comparePath) {
    const suffix = options.suffix ? ".md" : "";
    return Response.redirect(new URL(report.publicPath + suffix + requestUrl.search, requestUrl.origin), 308);
  }
  // The similar-repositories panel is an enhancement: the page must render
  // identically whether or not the related endpoint answers.
  const relatedStarted = Date.now();
  const related = await fetchRelatedReports(context, { provider: route.provider, owner: report.owner, repo: report.repo });
  const relatedReports = related ?? [];
  spans.related = Date.now() - relatedStarted;
  // A tree and the unqualified URL can serve the same saved measurement.
  // Keep the tree navigable, and consolidate only after matching the actual root record.
  if (!report.isSnapshot && route.refKind === "tree" && report.reportId && report.refName === route.refName) {
    const rootRoute = { owner: report.owner, repo: report.repo };
    const root = await fetchSeoReport(context, rootRoute, 1000);
    if (root.state === "ok") {
      const current = root.report;
      if (reportMatchesRoute(current, rootRoute) && current.reportId === report.reportId && current.refName === route.refName) {
        report.canonicalUrl = `https://octocounts.com/github/${encodeURIComponent(report.owner)}/${encodeURIComponent(report.repo)}`;
      }
    }
  }
  // Writes purge repository tags; template deployments purge octo-html.
  // A failed related lookup renders without links, so that copy must not stick for a day.
  const cacheControl = related
    ? "public, max-age=60, s-maxage=86400, stale-while-revalidate=3600"
    : "public, max-age=60, s-maxage=300";
  const dependencyTags = (await Promise.all([report, ...relatedReports].map(r => repositoryCacheTag(r.provider || "github", r.owner, r.repo)))).join(",");
  const knownLanguageSlugs = cachedLanguageSlugs(context);
  if (options.markdown) {
    const response = markdownResponse(reportMarkdown(report, relatedReports, knownLanguageSlugs), report.isSnapshot ? "private, no-store" : cacheControl, options);
    response.headers.set("cache-tag", dependencyTags);
    response.headers.set("server-timing", serverTiming(spans));
    return response;
  }
  const renderStarted = Date.now();
  const html = injectReport(await indexPromise, report, apiBase(context), relatedReports, knownLanguageSlugs);
  spans.render = Date.now() - renderStarted;
  if (report.isSnapshot) {
    return htmlResponse(html, "private, no-store", {});
  }
  // Validate the whole representation: templates and related links can change without a new analysis.
  const digest = await crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(html));
  const etag = `W/"${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}"`;
  const validators = context.request.headers.get("if-none-match")?.split(",") ?? [];
  if (validators.some((value) => value.trim() === "*" || value.trim().replace(/^W\//, "") === etag.slice(2))) {
    return new Response(null, {
      status: 304,
      // The 304 must carry the same negotiation hints as the 200 it stands
      // in for (Vary: Accept, the markdown alternate) or a cache layer can
      // serve it to a text/markdown request.
      headers: {
        "cache-control": cacheControl,
        "cache-tag": dependencyTags,
        etag,
        vary: "Accept",
        Link: `<${report.canonicalUrl}?format=md>; rel="alternate"; type="text/markdown"`,
        "server-timing": serverTiming(spans),
        ...securityHeaders(),
      },
    });
  }
  const response = htmlResponse(html, cacheControl);
  response.headers.set("etag", etag);
  response.headers.set("cache-tag", dependencyTags);
  response.headers.set("server-timing", serverTiming(spans));
  return response;
}

/// Markdown twin of injectReport: same report payload, same facts, serialized
/// as headings, a pipe table, FAQ, and absolute internal links so the text is
/// quotable without the surrounding page.
function reportMarkdown(report, relatedReports = [], knownLanguageSlugs) {
  const table = [
    "| Language | Files | Lines | Code | Comments | Blanks |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...report.languages.map(
      (language) =>
        `| ${language.name} | ${formatNumber(language.stats.files)} | ${formatNumber(language.stats.lines)} | ${formatNumber(language.stats.code)} | ${formatNumber(language.stats.comments)} | ${formatNumber(language.stats.blanks)} |`
    ),
  ].join("\n");
  const faq = reportFaq(report)
    .map((item) => `### ${item.question}\n\n${item.answer}`)
    .join("\n\n");
  const relatedCompare = relatedComparisons(report.repoFullName);
  const primary = primaryLanguage(report.languages, report.total?.code);
  const leaderboardPath = primary ? languageLeaderboardPath(primary.name, knownLanguageSlugs) : null;
  const links = [
    "- [Recently analyzed repositories](https://octocounts.com/recent)",
    "- [Popular SLOC reports](https://octocounts.com/popular)",
    "- [Trending GitHub repositories](https://octocounts.com/trending)",
    "- [Hall of Monoliths](https://octocounts.com/hall-of-monoliths)",
    "- [Largest codebases by programming language](https://octocounts.com/languages)",
    ...(leaderboardPath && primary ? [`- [Largest ${primary.name} repositories by lines of code](https://octocounts.com${leaderboardPath})`] : []),
    ...relatedCompare.map((entry) => `- [${entry.name}](https://octocounts.com/compare/${entry.slug})`),
    "- [How to count lines of code in a GitHub repository](https://octocounts.com/docs/count-lines-of-code-github)",
    "- [GitHub SLOC counter guide](https://octocounts.com/docs/github-sloc-counter)",
    "- [Counting methodology](https://octocounts.com/docs/methodology)",
    "- [SLOC and code metrics glossary](https://octocounts.com/docs/glossary)",
    "- [Original research: how filtering changes SLOC counts](https://octocounts.com/research)",
    "- [OctoCounts API docs](https://octocounts.com/docs/api)",
    "- [All OctoCounts guides](https://octocounts.com/docs)",
  ].join("\n");
  const similar = relatedReports.length
    ? `\n## Similar repository reports\n\n${relatedReports
        .map((item) => `- [${item.repoFullName}](https://octocounts.com${item.publicPath}) — ${item.topLanguage || "mixed"}, ${formatNumber(item.totalCode)} code lines`)
        .join("\n")}\n`
    : "";
  const source = reportSourceLinks(report);
  return `# ${report.repoFullName} SLOC report

${source ? `Source: [${report.repoFullName} on GitHub](${source.repositoryUrl}) · counted commit [${source.shortSha}](${source.commitUrl})\n\n` : ""}${reportCapsuleText(report)}

## Counting rules and retention

${reportPolicyText(report)}

Saved reports remain subject to cache cleanup and replacement. Export the JSON or text for durable citation; live repository URLs can change.

## Repository size insights

${reportInsightsText(report)}

${reportHistorySummaryText(report)}

## Estimated LLM token count & context window fit

${reportTokenEstimateText(report)}

Translate the estimate into concrete prompt budgets and model context windows with the [GitHub repository token counter guide](https://octocounts.com/docs/github-token-counter).

${table}

Canonical report: ${report.canonicalUrl}

${reportReproduceMarkdown(report)}

## Report FAQ

${faq}
${similar}
## Related OctoCounts pages

${links}
`;
}

function reportMissingMarkdown(route) {
  const fullName = `${route.owner}/${route.repo}`;
  return `# ${fullName} SLOC report\n\nNo cached report exists yet for ${fullName}. Open https://octocounts.com/${route.provider}/${route.owner}/${route.repo} with JavaScript enabled to run an analysis.\n`;
}

const RELATED_CACHE_TTL_MS = 15 * 60_000;
const RELATED_CACHE_MAX = 2_000;

/// Null means the lookup failed or timed out; [] means there are no peers.
async function fetchRelatedReports(context, route) {
  const scratch = envScratchMap(context.env);
  let relatedCache = scratch.get("related:cache");
  const cacheKey = `${route.provider}:${route.owner.toLowerCase()}/${route.repo.toLowerCase()}`;
  const cached = relatedCache?.get(cacheKey);
  if (cached && Date.now() - cached.at < RELATED_CACHE_TTL_MS) {
    return cached.reports;
  }
  try {
    const params = new URLSearchParams({
      provider: route.provider,
      owner: route.owner,
      repo: route.repo,
    });
    const response = await fetch(`${apiBase(context)}/api/seo/related?${params.toString()}`, {
      headers: { accept: "application/json" },
      // Optional links must not hold the report open when this endpoint stalls;
      // the backend finishes and caches a slow lookup for the next request.
      signal: AbortSignal.timeout(1000),
    });
    if (!response.ok) {
      response.body?.cancel?.().catch(() => {});
      return null;
    }
    const payload = await response.json();
    if (!Array.isArray(payload?.reports)) return null;
    const reports = payload.reports
      .filter((item) => (Number(item?.totalCode) || 0) >= MIN_RELATED_PEER_CODE_LINES)
      .slice(0, 6);
    if (!relatedCache) {
      relatedCache = new Map();
      scratch.set("related:cache", relatedCache);
    }
    if (relatedCache.size >= RELATED_CACHE_MAX) {
      relatedCache.delete(relatedCache.keys().next().value);
    }
    relatedCache.set(cacheKey, { at: Date.now(), reports });
    return reports;
  } catch {
    return null;
  }
}

/// Server-Timing value for the report route, so a slow cold render can be
/// attributed to the report lookup, the optional related lookup or the render
/// instead of guessed. Durations are milliseconds with one decimal; a span
/// that was never measured is left out rather than reported as zero.
function serverTiming(spans) {
  return Object.entries(spans)
    .filter(([, milliseconds]) => Number.isFinite(milliseconds) && milliseconds >= 0)
    .map(([name, milliseconds]) => `${name};dur=${Math.round(milliseconds * 10) / 10}`)
    .join(", ");
}

/// Markdown twin of the /recent, /popular and /hall-of-monoliths SSR bodies:
/// the same validated list payload, serialized as a ranked list of absolute
/// report links so the text is quotable without the surrounding page.
function listPageMarkdown(kind, listed, page) {
  const meta = listPageMeta(kind);
  const items = listed
    .map((report, index) => {
      const position = (Number(page) - 1) * 36 + index + 1;
      const language = typeof report.topLanguage === "string" && report.topLanguage ? report.topLanguage : "mixed";
      const code = Number(report.total?.code ?? report.totalCode);
      return `${position}. [${report.repoFullName}](https://octocounts.com${report.publicPath}) — ${report.description} — ${language}${Number.isFinite(code) && code > 0 ? `, ${formatNumber(code)} code lines` : ""}.`;
    })
    .join("\n");
  return `# ${pageHeading(meta.title)}

${[meta.description, Number(page) === 1 ? listLead(kind, listed[0]) : ""].filter(Boolean).join("\n\n")}

${items}
`;
}

async function listPageResponse(context, kind, url, options = {}) {
  const page = url.searchParams.get("page") || "1";
  if (!/^[1-9]\d*$/.test(page) || !Number.isSafeInteger(Number(page))) return notFoundResponse();
  // Neither API fetch needs the SPA shell, so start both before reading the
  // asset and overlap all three instead of paying them serially.
  const apiResponse = fetch(`${apiBase(context)}/api/seo/${kind}?limit=36&page=${encodeURIComponent(page)}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(SEO_REPORT_TIMEOUT_MS),
  }).then(async (response) => {
    if (!response.ok) {
      response.body?.cancel?.().catch(() => {});
      return null;
    }
    return response.json();
  }).catch(() => null);
  const rotatingPromise = fetchRotatingReportLocs(context);
  const index = await indexHtml(context);
  const payload = await apiResponse;
  const pageMeta = listPageMeta(kind);
  if (!Array.isArray(payload?.reports)
    || (payload.hasNext !== undefined && typeof payload.hasNext !== "boolean")
    || !payload.reports.every((report) => ["repoFullName", "publicPath", "description"].every((key) => typeof report?.[key] === "string")
      && (report.languages === undefined || (Array.isArray(report.languages) && report.languages.every((row) => typeof row?.name === "string" && Number.isSafeInteger(row?.stats?.code) && row.stats.code >= 0))))) {
    return collectionUnavailableResponse(context, new URL(pageMeta.canonical).pathname, pageMeta.title, options);
  }
  // Page >1 or ?lng=zh is noindex,follow; pairing that with a canonical back to
  // the indexable English page 1 sends conflicting signals (Google: pick one).
  // A self-referencing canonical keeps the URL shape unambiguous.
  const isZh = url.searchParams.get("lng") === "zh";
  const canonicalParams = new URLSearchParams();
  if (page !== "1") canonicalParams.set("page", page);
  if (isZh) canonicalParams.set("lng", "zh");
  const canonical = canonicalParams.size ? `${pageMeta.canonical}?${canonicalParams}` : pageMeta.canonical;
  if (page !== "1" && payload.reports.length === 0) {
    if (options.markdown) return notFoundResponse("There are no reports on this page. Browse https://octocounts.com" + new URL(pageMeta.canonical).pathname + ".\n", true);
    return htmlResponse(injectHeadAndNoscript(index, {
      ...pageMeta, canonical, robots: "noindex,follow", ogImage: "https://octocounts.com/og-image.jpg",
      bodyContent: `<section><h1>Report page not found</h1><p>There are no reports on this page. <a href="${escapeAttr(pageMeta.canonical)}">Browse the first page</a>.</p></section>`,
    }), "public, max-age=60", { status: 404 });
  }
  const title = pageMeta.title;
  const description = pageMeta.description;
  // Keep the display floor during rollouts with older API nodes, too.
  const listed = payload.reports.filter(sitemapEntryMeasuredAnything);
  if (options.markdown) {
    return markdownResponse(listPageMarkdown(kind, listed, page) + moreReportsMarkdown(await rotatingPromise), "public, s-maxage=3600, stale-while-revalidate=86400", options);
  }
  // Older API nodes may still serve the pre-hasNext payload during rollout.
  const hasNext = payload.hasNext ?? payload.reports.length === 36;
  const listData = { kind, payload: { page: Number(page), limit: 36, hasNext, reports: listed.map((report) => ({
    owner: report.owner, repo: report.repo, publicPath: report.publicPath, generatedAt: report.generatedAt,
    total: { code: report.total?.code, files: report.total?.files }, topLanguage: report.topLanguage,
    languageCount: report.languageCount,
    languages: report.languages?.map((language) => ({ name: language.name, stats: { code: language.stats.code } })),
  })) } };
  if (!validateExploreList(listData.payload)) return collectionUnavailableResponse(context, new URL(pageMeta.canonical).pathname, pageMeta.title, options);
  const rotating = await rotatingPromise;
  const explore = await exploreMarkup(context, {
    "octocounts-list-data": listData, "octocounts-more-reports": rotating,
  });

  return htmlResponse(
    injectHeadAndNoscript(index, {
      title,
      description,
      canonical,
      robots: isZh ? "noindex,follow" : page === "1" ? "index,follow,max-image-preview:large,max-snippet:-1" : "noindex,follow,max-image-preview:large",
      ogImage: "https://octocounts.com/og-image.jpg",
      // The .md twin is the first page's serialization; deeper or localized
      // pages are noindex anyway and keep a self-referencing canonical only.
      mdAlternate: page === "1" && !isZh ? `${pageMeta.canonical}.md` : undefined,
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        "@id": `${pageMeta.canonical}#webpage`,
        name: title,
        description,
        url: canonical,
        inLanguage: explore.locale === "zh" ? "zh-Hans" : "en",
        publisher: { "@id": ORGANIZATION_ID },
        isPartOf: { "@id": "https://octocounts.com/#website" },
        breadcrumb: breadcrumbItemList(pageMeta.breadcrumbLabel, pageMeta.canonical),
        mainEntity: {
          "@type": "ItemList",
          itemListElement: listed.map((report, index) => ({
            "@type": "ListItem",
            position: (Number(page) - 1) * 36 + index + 1,
            url: report.canonicalUrl,
            name: report.repoFullName,
          })),
        },
      },
      explore: explore.locale,
      extraHead: explore.head,
      bodyContent: explore.html,
    }),
    "public, s-maxage=3600, stale-while-revalidate=86400"
  );
}

/// Visible breadcrumb matching a dynamic page's BreadcrumbList JSON-LD:
/// schema only says the trail exists; readers need to see it too. These
/// routes replace #root on the client (createRoot), so extra SSR nodes are
/// safe here — unlike the hydrated Explore pages, whose breadcrumb renders
/// from the React tree itself (src/growth/ExploreRoute.tsx).
function ssrBreadcrumbNav(items) {
  return `<nav class="ssr-breadcrumb" aria-label="Breadcrumb"><ol>${items
    .map((item, index) => item.href
      ? `<li><a href="${escapeAttr(item.href)}">${escapeHtml(item.name)}</a></li>`
      : `<li${index === items.length - 1 ? ' aria-current="page"' : ""}>${escapeHtml(item.name)}</li>`)
    .join("")}</ol></nav>`;
}

/// Hub pages expose a crawlable slice of the report inventory, advancing a
/// full batch each UTC day so reports outside the ranked lists also get links.
/// The same inventory and day produce the same links for a coherent cache.
const ROTATING_REPORT_LINK_COUNT = 64;

function rotatingReportLocs(entries, dayNumber) {
  const locs = entries.map((entry) => entry.loc).sort();
  if (!locs.length) return [];
  const start = (dayNumber * ROTATING_REPORT_LINK_COUNT) % locs.length;
  const picked = [];
  for (let i = 0; i < Math.min(ROTATING_REPORT_LINK_COUNT, locs.length); i++) {
    picked.push(locs[(start + i) % locs.length]);
  }
  return picked;
}

/// One /api/seo/sitemap fetch per isolate per day (the rotating slice only
/// changes at the day boundary, so caching it longer than the hub pages'
/// own 5-minute TTL is safe). Empty on any failure — the block just omits.
async function fetchRotatingReportLocs(context) {
  const dayNumber = Math.floor(Date.now() / 86_400_000);
  const cache = envScratchMap(context.env); // shared per-env scratch Map
  const cacheKey = `rotating-reports:${dayNumber}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const view = await fetchSitemapView(context, { view: "rotating", day: dayNumber });
  if (!view) return [];
  cache.set(cacheKey, view.locs);
  return view.locs;
}

function reportLocName(loc) {
  return decodeURIComponent(loc.replace("https://octocounts.com/github/", ""));
}

/// Visible heading for a page whose <title> ends in the " | OctoCounts" brand.
function pageHeading(title) {
  return title.replace(/ \| OctoCounts$/, "");
}

function moreReportsMarkdown(locs) {
  if (!locs.length) return "";
  return `\n## More repository reports\n\n${locs.map((loc) => `- [${reportLocName(loc)}](${loc})`).join("\n")}\n`;
}

function trendingStaleText(snapshot) {
  return trendingIsStale(snapshot) ? `Trending update delayed. Showing the ${snapshot.date} snapshot.` : "";
}

function trendingSlocText(repo) {
  const sloc = trendingSloc(repo.sloc);
  return sloc ? `${formatNumber(sloc.code)} SLOC; counted ${sloc.generatedAt.slice(0, 10)}` : "SLOC: no count available";
}

/// Markdown twin of the /trending SSR body: same daily snapshot, serialized
/// as a ranked list of absolute report links.
function trendingMarkdown(snapshot) {
  const items = snapshot.repositories
    .map(
      (repo) =>
        `${repo.rank}. [${repo.fullName}](https://octocounts.com${trendingReportPath(repo)}) — ${repo.description || "GitHub Trending repository"} — ${trendingSlocText(repo)} (${formatNumber(repo.starsToday)} stars today${repo.language ? `, ${repo.language}` : ""})`
    )
    .join("\n");
  return `# Trending GitHub repositories\n\n${trendingDescription(snapshot)}\n\nSource: [GitHub Trending](https://github.com/trending). Snapshot updated ${snapshot.date}.\n\n${trendingLead(snapshot) ? `${trendingLead(snapshot)}\n\n` : ""}${trendingStaleText(snapshot)}\n\n${items}\n`;
}

async function trendingPageResponse(context, options = {}) {
  const snapshotPromise = trendingSnapshot(context);
  const rotatingPromise = fetchRotatingReportLocs(context);
  const indexPromise = options.markdown ? null : indexHtml(context);
  const snapshot = await snapshotPromise;
  if (!snapshot) return collectionUnavailableResponse(context, "/trending", TRENDING_TITLE, options);
  if (options.markdown) {
    return markdownResponse(trendingMarkdown(snapshot) + moreReportsMarkdown(await rotatingPromise), "public, s-maxage=3600, stale-while-revalidate=86400", options);
  }
  const [index, rotating] = await Promise.all([indexPromise, rotatingPromise]);
  const title = TRENDING_TITLE;
  const description = trendingDescription(snapshot);
  const explore = await exploreMarkup(context, {
    "octocounts-trending-data": snapshot, "octocounts-more-reports": rotating,
  });

  const isZh = new URL(context.request.url).searchParams.get("lng") === "zh";
  const canonical = isZh ? "https://octocounts.com/trending?lng=zh" : "https://octocounts.com/trending";

  return htmlResponse(
    injectHeadAndNoscript(index, {
      title,
      description,
      canonical,
      robots: isZh ? "noindex,follow" : "index,follow,max-image-preview:large,max-snippet:-1",
      ogImage: trendingOgImage(snapshot, apiBase(context)),
      ogImageAlt: trendingOgImageAlt(snapshot),
      explore: explore.locale,
      extraHead: `${explore.head}<link rel="alternate" type="application/rss+xml" title="${escapeAttr(title)}" href="https://octocounts.com/trending.xml" />`,
      mdAlternate: isZh ? undefined : "https://octocounts.com/trending.md",
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        "@id": "https://octocounts.com/trending#webpage",
        name: title,
        description,
        url: canonical,
        inLanguage: explore.locale === "zh" ? "zh-Hans" : "en",
        // Publisher is a bare @id reference to the Organization the homepage
        // defines — attribution without re-inlining a second copy of the
        // entity on every daily page (H4). The object shape (not a bare
        // string) is what schema.org validators expect for a node reference.
        publisher: { "@id": ORGANIZATION_ID },
        isPartOf: { "@id": "https://octocounts.com/#website" },
        breadcrumb: breadcrumbItemList("Trending repositories", "https://octocounts.com/trending"),
        // The daily snapshot is both created and modified on its snapshot
        // date; there is no earlier publication moment to report.
        datePublished: snapshot.date,
        dateModified: isoMilliseconds(snapshot.generatedAt),
        isBasedOn: snapshot.source,
        mainEntity: {
          "@type": "ItemList",
          itemListElement: snapshot.repositories.map((repo) => ({
            "@type": "ListItem",
            position: repo.rank,
            url: `https://octocounts.com${trendingReportPath(repo)}`,
            name: repo.fullName,
          })),
        },
      },
      bodyContent: explore.html,
    }),
    "public, s-maxage=3600, stale-while-revalidate=86400"
  );
}

// RSS links the canonical report while retaining the repository GUID across daily updates.
async function trendingFeedResponse(context) {
  const snapshot = await trendingSnapshot(context);
  if (!snapshot) return collectionUnavailableResponse(context, "/trending", TRENDING_TITLE, { feed: true });
  const pubDate = new Date(snapshot.generatedAt).toUTCString();
  const title = TRENDING_TITLE;
  const items = snapshot.repositories
    .map((repo) => {
      const summary = repo.description || "GitHub Trending repository";
      const detail = `+${formatNumber(repo.starsToday)} stars today${repo.language ? `, ${repo.language}` : ""}. ${trendingSlocText(repo)}.`;
      return `  <item>
    <title>${escapeXml(repo.fullName)}</title>
    <link>https://octocounts.com${escapeXml(trendingReportPath(repo))}</link>
    <guid isPermaLink="true">https://octocounts.com${escapeXml(repo.publicPath)}</guid>
    <description>${escapeXml(`${summary} (${detail})`)}</description>
    <pubDate>${pubDate}</pubDate>${repo.language ? `\n    <category>${escapeXml(repo.language)}</category>` : ""}
  </item>`;
    })
    .join("\n");
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0">\n<channel>\n  <title>${escapeXml(title)}</title>\n  <link>https://octocounts.com/trending</link>\n  <description>Daily GitHub Trending repositories with stable OctoCounts source line count report links.</description>\n  <language>en</language>\n  <lastBuildDate>${pubDate}</lastBuildDate>\n${items}\n</channel>\n</rss>\n`,
    {
      headers: {
        "content-type": "application/rss+xml; charset=utf-8",
        "cache-control": "public, s-maxage=3600, stale-while-revalidate=86400",
        ...securityHeaders(),
      },
    }
  );
}

const STATS_SOURCE_LABELS = {
  github_action: "GitHub Action",
  cli: "CLI",
  mcp: "MCP",
  api: "API",
  extension: "Browser extension",
  seed: "Inventory seeding",
  sloc_backfill: "History backfill",
  github_trending: "GitHub Trending",
  web: "Web app",
  unknown: "Unknown",
};

/// Markdown twin of the /stats SSR body: same /api/stats payload, serialized
/// as lists with absolute report links.
function statsMarkdown(stats) {
  const totals = `- ${formatNumber(stats.totals.reportsGenerated)} reports generated
- ${formatNumber(stats.totals.repositoriesAnalyzed)} public repositories analyzed
- ${formatNumber(stats.totals.linesCounted)} total lines counted (${formatNumber(stats.totals.codeLinesCounted)} code)
- ${formatNumber(stats.totals.languagesDetected)} languages detected`;
  const sources = stats?.sources?.length
    ? `\n## Where analyses come from\n\n${stats.sources
        .map((row) => `- ${STATS_SOURCE_LABELS[row.source] ?? row.source}: ${formatNumber(row.reports)} reports`)
        .join("\n")}\n`
    : "";
  const languages = stats?.languages?.length
    ? `\n## Language coverage\n\n${stats.languages
        .map((row) => `- ${row.language}: ${formatNumber(row.code)} code lines across ${formatNumber(row.reports)} reports`)
        .join("\n")}\n`
    : "";
  const largest = stats?.topRepositories?.length
    ? `\n## Largest repositories measured\n\n${stats.topRepositories
        .map(
          (repo, index) =>
            `${index + 1}. [${repo.owner}/${repo.repo}](https://octocounts.com${trendingReportPath(repo)}) — ${formatNumber(repo.total.code)} code lines (${formatNumber(repo.total.lines)} total lines)`
        )
        .join("\n")}\n`
    : "";
  return `# ${pageHeading(STATS_TITLE)}

${statsDescription(stats)}

${totals}
${sources}${languages}${largest}
This page publishes OctoCounts' own operating totals: how many source line count reports have been generated, how many distinct public GitHub repositories have been analyzed, how many lines have been counted in total, how many programming languages have been detected, which client each analysis arrived from, and the largest repositories measured so far. The figures are aggregate only and contain no user-level analytics.

OctoCounts counts lines of code without cloning: it downloads a repository's source archive, runs [blood-tokei](https://github.com/huanglizhuo/blood-tokei), and caches the result by commit SHA and analysis options.

## Related OctoCounts pages

- [Recently analyzed repositories](https://octocounts.com/recent)
- [Popular SLOC reports](https://octocounts.com/popular)
- [Hall of Monoliths: largest repositories by lines of code](https://octocounts.com/hall-of-monoliths)
- [Largest codebases by programming language](https://octocounts.com/languages)
- [How many lines of code? The largest codebases, counted](https://octocounts.com/docs/largest-codebases)
- [How OctoCounts counts lines of code](https://octocounts.com/docs/methodology)
`;
}

async function statsPageResponse(context, options = {}) {
  const indexPromise = options.markdown ? null : indexHtml(context);
  const response = await fetch(`${apiBase(context)}/api/stats`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(SEO_REPORT_TIMEOUT_MS),
  }).catch(() => null);
  const fresh = response?.ok ? await response.json().catch(() => null) : (response?.body?.cancel?.().catch(() => {}), null);
  // Stale-while-error, like curated comparisons: a slow or failed upstream
  // answers with this isolate's last validated totals under a short TTL, so
  // the next good pass replaces them; only a never-rendered isolate 503s.
  const scratch = envScratchMap(context.env);
  const freshValid = validStats(fresh);
  if (freshValid) scratch.set("stats:last-good", fresh);
  const stats = freshValid ? fresh : scratch.get("stats:last-good");
  if (!stats) return collectionUnavailableResponse(context, "/stats", STATS_TITLE, options);
  const cacheControl = freshValid ? "public, s-maxage=3600, stale-while-revalidate=86400" : "public, max-age=60, stale-while-revalidate=600";
  if (options.markdown) {
    return markdownResponse(statsMarkdown(stats), cacheControl, options);
  }
  const index = await indexPromise;
  const title = STATS_TITLE;
  const description = statsDescription(stats);
  const statsDate = statsUpdatedAt(stats);
  const explore = await exploreMarkup(context, { "octocounts-stats-data": stats });

  const isZh = new URL(context.request.url).searchParams.get("lng") === "zh";
  const canonical = isZh ? "https://octocounts.com/stats?lng=zh" : "https://octocounts.com/stats";

  return htmlResponse(
    injectHeadAndNoscript(index, {
      title,
      description,
      canonical,
      robots: isZh ? "noindex,follow" : "index,follow,max-image-preview:large,max-snippet:-1",
      ogImage: "https://octocounts.com/og-image.jpg",
      mdAlternate: isZh ? undefined : "https://octocounts.com/stats.md",
      // breadcrumb is a WebPage property, so the page node carries it and the
      // Dataset rides along as its main entity.
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "WebPage",
        "@id": "https://octocounts.com/stats#webpage",
        url: canonical,
        name: title,
        inLanguage: explore.locale === "zh" ? "zh-Hans" : "en",
        publisher: { "@id": ORGANIZATION_ID },
        isPartOf: { "@id": "https://octocounts.com/#website" },
        breadcrumb: breadcrumbItemList("Site stats", "https://octocounts.com/stats"),
        mainEntity: {
          "@type": "Dataset",
          "@id": "https://octocounts.com/stats#dataset",
          name: title,
          description,
          url: "https://octocounts.com/stats",
          license: "https://creativecommons.org/licenses/by/4.0/",
          isAccessibleForFree: true,
          ...(statsDate ? { dateModified: statsDate.replace(/(\.\d{3})\d+/, "$1") } : {}),
          distribution: {
            "@type": "DataDownload",
            encodingFormat: "application/json",
            contentUrl: "https://api.octocounts.com/api/stats",
          },
          // The stats dashboard shipped on 2026-07-10 (backend fd456cb, edge
          // function 82ed24a); the API exposes no earlier creation timestamp.
          datePublished: "2026-07-10",
          creator: { "@type": "Organization", "@id": ORGANIZATION_ID, name: "OctoCounts", url: "https://octocounts.com/", logo: ORGANIZATION_LOGO, sameAs: ORGANIZATION_SAME_AS },
          measurementTechnique: "Aggregate public OctoCounts report activity",
          variableMeasured: ["reports", "repositories", "lines", "languages", "sources"],
        },
      },
      bodyContent: explore.html,
      explore: explore.locale,
      extraHead: explore.head,
    }),
    cacheControl
  );
}

/// Site membership and the sitemap's own lastmod, so a static page states one
/// content date in both places.
function staticPageFields(pathname) {
  const lastmod = STATIC_SITEMAP_ENTRIES.find((entry) => entry.loc === `https://octocounts.com${pathname}`)?.lastmod;
  return { isPartOf: { "@id": "https://octocounts.com/#website" }, ...(lastmod ? { dateModified: lastmod } : {}) };
}

/// Home → page breadcrumb, nested as the page node's own `breadcrumb`
/// property so each page keeps one JSON-LD script and no second copy of the
/// Organization entity (H4 discipline applies to breadcrumbs too).
function breadcrumbItemList(label, canonicalUrl) {
  return {
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "OctoCounts", item: "https://octocounts.com/" },
      { "@type": "ListItem", position: 2, name: label, item: canonicalUrl },
    ],
  };
}

/// The diff tool's explanation and FAQ, from diff-copy.js. The /diff page
/// is a tool whose server HTML used to hold one sentence: a crawler saw no
/// answer to "how do line counts change between two commits", and a visitor
/// had to run the tool to learn what the result means.
function diffGuideHtml() {
  return `<p>${escapeHtml(DIFF_GUIDE.intro)}</p>${DIFF_GUIDE.sections
    .map((section) => `<h2>${escapeHtml(section.h2)}</h2>${section.paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join("")}`)
    .join("")}<h2>${escapeHtml(DIFF_GUIDE.faqTitle)}</h2>${DIFF_GUIDE.faq
    .map((item) => `<h3>${escapeHtml(item.question)}</h3><p>${escapeHtml(item.answer)}</p>`)
    .join("")}`;
}

/// Markdown twin of the /compare and /diff tool pages: the same guide copy
/// (diff-copy.js) and curated registry links, serialized with absolute URLs.
function compareToolMarkdown(isCompare) {
  if (isCompare) {
    return `# Compare GitHub Repos by Lines of Code

Compare two public GitHub repositories or refs side by side (files, code, comments, blanks, language mix), or browse curated line-count comparisons of popular tools.

Compare any two public repositories in the interactive tool: https://octocounts.com/compare. Example: [react/react vs vuejs/core](https://octocounts.com/compare?left=https%3A%2F%2Fgithub.com%2Freact%2Freact&right=https%3A%2F%2Fgithub.com%2Fvuejs%2Fcore).

## Curated comparisons

${COMPARE_REGISTRY.map((entry) => `- [${entry.name}: lines of code compared](https://octocounts.com/compare/${entry.slug})`).join("\n")}

## Related OctoCounts pages

- [Recently analyzed repositories](https://octocounts.com/recent)
- [Popular SLOC reports](https://octocounts.com/popular)
- [Trending GitHub repositories](https://octocounts.com/trending)
- [Hall of Monoliths](https://octocounts.com/hall-of-monoliths)
- [Largest codebases by programming language](https://octocounts.com/languages)
- [GitHub SLOC counter guide](https://octocounts.com/docs/github-sloc-counter)
- [Counting methodology](https://octocounts.com/docs/methodology)
- [SLOC and code metrics glossary](https://octocounts.com/docs/glossary)
- [OctoCounts API docs](https://octocounts.com/docs/api)
`;
  }
  return `# Lines of Code Diff Between Branches

${DIFF_GUIDE.description}

${DIFF_GUIDE.intro}

Compare any two refs of one repository in the interactive tool: https://octocounts.com/diff. Example: [react/react v18.0.0 to main](https://octocounts.com/diff?repo=https%3A%2F%2Fgithub.com%2Freact%2Freact&base=v18.0.0&head=main).

${DIFF_GUIDE.sections.map((section) => `## ${section.h2}\n\n${section.paragraphs.join("\n\n")}`).join("\n\n")}

## ${DIFF_GUIDE.faqTitle}

${DIFF_GUIDE.faq.map((item) => `### ${item.question}\n\n${item.answer}`).join("\n\n")}
`;
}

async function comparePageResponse(context, pathname, options = {}) {
  const index = await indexHtml(context);
  const isCompare = pathname === "/compare";
  const title = isCompare ? "Compare GitHub Repos by Lines of Code | OctoCounts" : "Lines of Code Diff Between Branches | OctoCounts";
  const description = isCompare
    ? "Compare public GitHub repositories or refs side by side: files, code, comments, blanks, and language mix. Browse curated comparisons of popular tools."
    : DIFF_GUIDE.description;
  if (options.markdown) {
    return markdownResponse(compareToolMarkdown(isCompare), "public, s-maxage=3600, stale-while-revalidate=86400", options);
  }
  // Example links use the repository's current canonical spelling. The React
  // repository lives at react/react since GitHub's 2026 transfer; the old
  // facebook/react paths still answer (308 via the rename-follow chain), but
  // the site's own pages should not make crawlers spend a hop on them.
  const example = isCompare
    ? `<p>Example: <a href="/compare?left=https%3A%2F%2Fgithub.com%2Freact%2Freact&amp;right=https%3A%2F%2Fgithub.com%2Fvuejs%2Fcore">react/react vs vuejs/core</a>. Example reports: <a href="/github/react/react">react/react</a>, <a href="/github/vitejs/vite">vitejs/vite</a>.</p>`
    : `<p>Example: <a href="/diff?repo=https%3A%2F%2Fgithub.com%2Freact%2Freact&amp;base=v18.0.0&amp;head=main">react/react v18.0.0 to main</a>. Example reports: <a href="/github/react/react">react/react</a>, <a href="/github/vitejs/vite">vitejs/vite</a>.</p>`;
  // A clean, self-contained product line for the pre-JS page — the old
  // "JavaScript runs ... so crawlers see a real page" sentence described the
  // site's plumbing to the very readers it existed for.
  const toolLine = isCompare
    ? "<p>OctoCounts counts each repository with blood-tokei — no cloning, no upload — and lays the results out side by side: files, code, comment, and blank lines, plus the language mix. Counts are pinned to the exact commit each side resolved.</p>"
    : "<p>OctoCounts counts the same repository at two refs with blood-tokei and reports what changed: files, code, comment, and blank lines per language, pinned to the two exact commits.</p>";
  const internalLinks = `<nav aria-label="Related OctoCounts pages"><ul>
    <li><a href="/recent">Recently analyzed repositories</a></li>
    <li><a href="/popular">Popular SLOC reports</a></li>
    <li><a href="/trending">Trending GitHub repositories</a></li>
    <li><a href="/hall-of-monoliths">Hall of Monoliths</a></li>
    <li><a href="/languages">Largest codebases by programming language</a></li>
    <li><a href="/docs/github-sloc-counter">GitHub SLOC counter guide</a></li>
    <li><a href="/docs/methodology">Counting methodology</a></li>
    <li><a href="/docs/glossary">SLOC and code metrics glossary</a></li>
    <li><a href="/docs/api">OctoCounts API docs</a></li>
  </ul></nav>`;
  const curatedLinks = isCompare
    ? `<section><h2>Curated comparisons</h2><p>Server-rendered source line count comparisons for popular frameworks and tools:</p><ul>${COMPARE_REGISTRY.map((entry) => `<li><a href="/compare/${entry.slug}">${escapeHtml(entry.name)}</a></li>`).join("")}</ul><p>OctoCounts also publishes original research on how measurement choices affect line counts: <a href="/research">How test, docs, and generated-file filtering changes SLOC counts</a> (10-repository study, October 2026).</p></section>`
    : "";
  const diffGuide = isCompare ? "" : diffGuideHtml();

  return htmlResponse(
    injectHeadAndNoscript(index, {
      title,
      description,
      canonical: `https://octocounts.com${pathname}`,
      robots: "index,follow,max-image-preview:large,max-snippet:-1",
      ogImage: "https://octocounts.com/og-image.jpg",
      mdAlternate: `https://octocounts.com${pathname}.md`,
      // The compare/diff pair was the last zero-schema template (SEO audit
      // M14): WebPage + the interactive WebApplication, author merged with
      // the homepage Person via @id. Visible facts only — no usage counts.
      jsonLd: {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebPage",
            "@id": `https://octocounts.com${pathname}#webpage`,
            name: title,
            description,
            url: `https://octocounts.com${pathname}`,
            inLanguage: "en",
            publisher: { "@id": ORGANIZATION_ID },
            ...staticPageFields(pathname),
            ...(isCompare ? { mainEntity: {
              "@type": "ItemList",
              itemListElement: COMPARE_REGISTRY.map((entry, position) => ({ "@type": "ListItem", position: position + 1, name: entry.name, url: `https://octocounts.com/compare/${entry.slug}` })),
            } } : {}),
            breadcrumb: breadcrumbItemList(isCompare ? "Compare repositories" : "Branch SLOC diff", `https://octocounts.com${pathname}`),
          },
          {
            "@type": "WebApplication",
            name: isCompare ? "OctoCounts repository SLOC comparison" : "OctoCounts branch SLOC diff",
            url: `https://octocounts.com${pathname}`,
            operatingSystem: "Web",
            applicationCategory: "DeveloperApplication",
            description,
            offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
            author: {
              "@type": "Person",
              "@id": PERSON_ID,
              name: "huanglizhuo",
              url: "https://github.com/huanglizhuo",
              sameAs: PERSON_SAME_AS,
            },
          },
          // The diff page's FAQ; the hydrated page renders the same questions
          // and answers from diff-copy.js, so the schema describes what is
          // visible before and after JavaScript runs.
          ...(isCompare ? [] : [{
            "@type": "FAQPage",
            "@id": `https://octocounts.com${pathname}#faq`,
            mainEntity: DIFF_GUIDE.faq.map((item) => ({
              "@type": "Question",
              name: item.question,
              acceptedAnswer: { "@type": "Answer", text: item.answer },
            })),
          }]),
        ],
      },
      bodyContent: `<section>${ssrBreadcrumbNav([{ name: "OctoCounts", href: "/" }, { name: isCompare ? "Compare repositories" : "Branch SLOC diff" }])}<h1>${escapeHtml(pageHeading(title))}</h1><p>${escapeHtml(description)}</p>${toolLine}${example}${diffGuide}${curatedLinks}${internalLinks}</section>`,
    }),
    "public, s-maxage=3600, stale-while-revalidate=86400"
  );
}

async function embedPageResponse(context, parts) {
  const index = await indexHtml(context);
  const provider = parts[1];
  const owner = parts.slice(2, -1).join("/");
  const repo = parts[parts.length - 1];
  const fullName = `${owner}/${repo}`;
  const reportPath = `/${provider}/${parts.slice(2).map(encodeURIComponent).join("/")}`;
  const canonical = `https://octocounts.com/embed${reportPath}`;
  return htmlResponse(
    injectHeadAndNoscript(index, {
      title: `${fullName} SLOC card embed | OctoCounts`,
      description: `Embeddable OctoCounts card with source line counts and language mix for ${fullName}.`,
      canonical,
      robots: "noindex,nofollow",
      ogImage: "https://octocounts.com/og-image.jpg",
      jsonLd: null,
      bodyContent: `<section><h1>${escapeHtml(fullName)} SLOC card</h1><p>Loading the embeddable OctoCounts card… <a href="${escapeAttr(reportPath)}">Open the full ${escapeHtml(fullName)} SLOC report</a>.</p></section>`,
    }),
    "public, s-maxage=3600, stale-while-revalidate=86400",
    { frameable: true, varyAccept: false }
  );
}

/// Markdown twin of the /badges page: the same badge types, example, and FAQ
/// the SSR body and the client page render, serialized with absolute URLs.
function badgesPageMarkdown(badgeFaq, badgeTypeRows, exampleMarkdown) {
  return `# GitHub SLOC badges for your README

Live README badges showing lines of code, code lines, files, comments, top language, or code share for a public GitHub repository via the OctoCounts badge API.

## How to add a badge

1. Choose a badge type: summary, code lines, total lines, files, comments, language count, top language, code share, or a single language.
2. Enter a public GitHub repository URL and copy the generated markdown snippet.
3. Paste the markdown into README.md. The badge renders live line counts from the OctoCounts badge API and links to a live SLOC report; saved report IDs and exports preserve the measured version subject to cache retention.

## Badge types and URLs

${badgeTypeRows.map(([label, url]) => `- ${label}: \`${url}\``).join("\n")}

## Example markdown

\`\`\`markdown
${exampleMarkdown}
\`\`\`

Badges can be pinned to a branch, tag, or commit: \`https://api.octocounts.com/badge/:owner/:repo/branch/:branch\`. Example report: https://octocounts.com/github/huanglizhuo/OctoCounts.

## Badge FAQ

${badgeFaq.map((item) => `### ${item.question}\n\n${item.answer}`).join("\n\n")}

## Related OctoCounts pages

- [OctoCounts home: count any public GitHub repository](https://octocounts.com/)
- [Recently analyzed repositories](https://octocounts.com/recent)
- [Popular SLOC reports](https://octocounts.com/popular)
- [Largest codebases by programming language](https://octocounts.com/languages)
- [GitHub SLOC counter guide](https://octocounts.com/docs/github-sloc-counter)
- [OctoCounts API docs](https://octocounts.com/docs/api)
`;
}

async function badgesPageResponse(context, options = {}) {
  const index = await indexHtml(context);
  const title = "GitHub SLOC badges for your README | OctoCounts";
  // 159 chars (SEO audit H5): the old 214-char description enumerated every
  // badge type; this keeps the primary README-badges keyword, the main badge
  // types, and the badge API attribution inside the 70–160 band.
  const description = "Live README badges showing lines of code, code lines, files, comments, top language, or code share for a public GitHub repository via the OctoCounts badge API.";
  const badgeBase = "https://api.octocounts.com/badge/:owner/:repo";
  const badgeTypeRows = [
    ["Summary: total lines and code lines", badgeBase],
    ["Code lines only", `${badgeBase}?type=code`],
    ["Total lines", `${badgeBase}?type=lines`],
    ["File count", `${badgeBase}?type=files`],
    ["Comment lines", `${badgeBase}?type=comments`],
    ["Language count", `${badgeBase}?type=languages`],
    ["Top language", `${badgeBase}?type=top-language`],
    ["Code share percentage", `${badgeBase}?type=ratio`],
    ["Single language lines", `${badgeBase}?lang=rust`],
  ];
  const badgeTypeRowsHtml = badgeTypeRows
    .map(([label, url]) => `<li>${escapeHtml(label)}: <code>${escapeHtml(url)}</code></li>`)
    .join("");
  const exampleMarkdown = "[![OctoCounts](https://api.octocounts.com/badge/huanglizhuo/OctoCounts)](https://octocounts.com/github/huanglizhuo/OctoCounts)";
  const internalLinks = `<nav aria-label="Related OctoCounts pages"><ul>
    <li><a href="/">OctoCounts home: count any public GitHub repository</a></li>
    <li><a href="/recent">Recently analyzed repositories</a></li>
    <li><a href="/popular">Popular SLOC reports</a></li>
    <li><a href="/languages">Largest codebases by programming language</a></li>
    <li><a href="/docs/github-sloc-counter">GitHub SLOC counter guide</a></li>
    <li><a href="/docs/api">OctoCounts API docs</a></li>
  </ul></nav>`;
  // The badge page's visible FAQ (src/locales/en.json badgesPage.faq, rendered
  // by the client page) word for word: FAQPage schema must describe the Q&As
  // a reader can see, and Google indexes the client-rendered page.
  const badgeFaq = [
    {
      question: "What is an OctoCounts badge?",
      answer: "A small live image you embed in a README that shows repository SLOC stats and links to the live OctoCounts report page.",
    },
    {
      question: "How do I add a badge to my README?",
      answer: "Pick a badge type above, copy the Markdown snippet, and paste it into your README.md where you want the badge to appear.",
    },
    {
      question: "Will the badge slow down my README?",
      answer: "No. Badges are small SVG images served through a CDN: branch badges stay cached at the edge for up to a day and tag or commit badges for up to a week, and GitHub's image proxy caches them as well, so most views never reach the OctoCounts API.",
    },
    {
      question: "Can I show a single language instead of the whole repo?",
      answer: "Yes. Select 'Single language' in the badge builder and enter the language name, for example Rust or TypeScript, or add ?lang=rust to any badge URL. Language names are case-insensitive.",
    },
    {
      question: "Does the badge update automatically?",
      answer: "Branch badges do. A default-branch or branch badge picks up the ref's latest commit once its cached copy expires, within a day, and counts that commit if it has no report yet. Tag and commit badges stay pinned to that exact ref.",
    },
  ];
  const badgeFaqHtml = `<h2>Badge FAQ</h2>${badgeFaq
    .map((item) => `<h3>${escapeHtml(item.question)}</h3>${answerHtml(item.answer)}`)
    .join("")}`;

  if (options.markdown) {
    return markdownResponse(badgesPageMarkdown(badgeFaq, badgeTypeRows, exampleMarkdown), "public, s-maxage=3600, stale-while-revalidate=86400", options);
  }

  return htmlResponse(
    injectHeadAndNoscript(index, {
      title,
      description,
      canonical: "https://octocounts.com/badges",
      robots: "index,follow,max-image-preview:large,max-snippet:-1",
      ogImage: "https://octocounts.com/og-image.jpg",
      mdAlternate: "https://octocounts.com/badges.md",
      jsonLd: {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebPage",
            "@id": "https://octocounts.com/badges#webpage",
            name: title,
            description,
            url: "https://octocounts.com/badges",
            inLanguage: "en",
            publisher: { "@id": ORGANIZATION_ID },
            ...staticPageFields("/badges"),
            breadcrumb: breadcrumbItemList("SLOC badges", "https://octocounts.com/badges"),
          },
          {
            "@type": "FAQPage",
            "@id": "https://octocounts.com/badges#faq",
            mainEntity: badgeFaq.map((item) => ({
              "@type": "Question",
              name: item.question,
              acceptedAnswer: { "@type": "Answer", text: item.answer },
            })),
          },
        ],
      },
      bodyContent: `<section>${ssrBreadcrumbNav([{ name: "OctoCounts", href: "/" }, { name: "SLOC badges" }])}<h1>${escapeHtml(pageHeading(title))}</h1><p>${escapeHtml(description)}</p><p>Paste a public GitHub repository URL into the builder below, pick a badge type, and copy the generated markdown into <code>README.md</code> — the badge renders live line counts and links to the repository's SLOC report.</p><h2>How to add a badge</h2><ol><li>Open the badge builder above and choose a badge type: summary, code lines, total lines, files, comments, language count, top language, code share, or a single language.</li><li>Enter a public GitHub repository URL and copy the generated markdown snippet.</li><li>Paste the markdown into <code>README.md</code>. The badge renders live line counts from the OctoCounts badge API and links to a live SLOC report; saved report IDs and exports preserve the measured version subject to cache retention.</li></ol><h2>Badge types and URLs</h2><ul>${badgeTypeRowsHtml}</ul><h2>Example markdown</h2><pre><code>${escapeHtml(exampleMarkdown)}</code></pre><p>Badges can be pinned to a branch, tag, or commit: <code>${escapeHtml(`${badgeBase}/branch/:branch`)}</code>. Example report: <a href="/github/huanglizhuo/OctoCounts">huanglizhuo/OctoCounts</a>.</p>${badgeFaqHtml}${internalLinks}</section>`,
    }),
    "public, s-maxage=3600, stale-while-revalidate=86400"
  );
}

/// Extension landing page (SG-03). One content object feeds the SSR body, the
/// client React page, and the markdown twin so the three cannot drift. Facts
/// only: store links, what the extension does, permissions, and scope — no
/// ratings, user counts, or other figures this page cannot verify.
const EXTENSION_STORES = [
  { store: "chrome", label: "Chrome Web Store", url: "https://chromewebstore.google.com/detail/octocounts-%E2%80%94-github-sloc/gkgjpjdnaklagijmekoolhcpebmoldbj" },
  { store: "edge", label: "Microsoft Edge Add-ons", url: "https://microsoftedge.microsoft.com/addons/detail/octocounts-%E2%80%93-github-sloc-/ehifednhpbpekkadndaipnngopbhpoim" },
  { store: "firefox", label: "Firefox Add-ons", url: "https://addons.mozilla.org/en-US/firefox/addon/octocounts-github-sloc/" },
];

// Canonical entity identities from the homepage's JSON-LD (frontend/
// index.html): the Organization is defined once as
// "https://octocounts.com/#organization" and the author Person once as
// "https://github.com/huanglizhuo". Pages that re-state those entities
// (report and compare Dataset creator, extension SoftwareApplication author)
// must carry the SAME @id and sameAs set so consumers merge each page's copy
// with the homepage node instead of recording a duplicate Organization/Person
// per URL. Product listings identify the product; Person.sameAs contains only personal profiles.
const ORGANIZATION_ID = "https://octocounts.com/#organization";
const PERSON_ID = "https://github.com/huanglizhuo";
// The extension's shipped version. extension/package.json is the single
// source of truth: the extension build stamps it into the placeholder
// manifests (extension/manifests/*.json carry "0.0.0") and frontend/
// vite.config.ts reads the same package.json to replace __EXTENSION_VERSION__
// in frontend/index.html. The edge function cannot read the repo at runtime,
// so the version is mirrored here; seo-markdown-parity.test.mjs asserts this
// constant equals extension/package.json's version so it can never drift.
const EXTENSION_VERSION = "0.5.6";
// ORGANIZATION_LOGO and ORGANIZATION_SAME_AS are imported from report-schema.js.
const PERSON_SAME_AS = [PERSON_ID, "https://x.com/huang4fun"];

const EXTENSION_CONTENT = {
  // Title ≤60 chars including the "| OctoCounts" suffix, description in the
  // 70–160 band (SEO audit H5): the old pair was an 80-char title (truncated
  // mid-word in SERPs) and a 199-char description; both keep the primary
  // "GitHub SLOC extension" / browser-extension keywords and the browser list.
  title: "GitHub SLOC extension for Chrome, Edge, Firefox | OctoCounts",
  heading: "See GitHub code statistics in your browser",
  description:
    "Install the OctoCounts extension for Chrome, Edge, or Firefox to see files, code, comments, and per-language line counts in the GitHub repository sidebar.",
  intro:
    "OctoCounts is a free browser extension that adds a SLOC (source lines of code) card to public GitHub repository pages. The card shows the repository's total line count at a glance; clicking it opens a full panel with files, code lines, comment lines, blank lines, and a per-language breakdown — the same counts the OctoCounts web app produces with blood-tokei, pinned to an exact commit.",
  steps: [
    "Install OctoCounts from the Chrome Web Store, Microsoft Edge Add-ons, or Firefox Add-ons — one click, no account.",
    "Open any public GitHub repository page in your browser.",
    "The SLOC card appears in the repository sidebar automatically. Click it to open the full panel with the per-language line breakdown.",
  ],
  permissions:
    "The extension reads the public GitHub repository page you are viewing to detect the owner and repository name, and runs the count against public data through the OctoCounts API. Counting public repositories needs no GitHub login or API token. Chrome builds also offer optional GitHub sign-in for star history; the extension stores the login and token locally and uses the backend during token exchange. See the privacy policy for details. Retained local results for the repository and ref can be reused on repeat visits; a missing or expired entry requires a new request.",
  faq: [
    {
      question: "Why does the SLOC card not appear on a repository page?",
      answer:
        "The card renders on public GitHub repository pages. It does not appear on private repositories (OctoCounts analyzes public repositories only), non-repository pages, or while GitHub ships layout changes. Reload the page first; if the card is still missing on a public repository, check the extension is enabled and report the GitHub URL via the OctoCounts repository.",
    },
    {
      question: "Are the numbers live or cached?",
      answer:
        "Local counts are cached by repository and ref, and each report identifies the exact commit counted. A retained entry can be reused; missing or expired entries need a new request. A refreshed count can change when the commit, engine, or effective counting rules change. The full panel shows the measured commit.",
    },
    {
      question: "Which browsers are supported?",
      answer:
        "Chrome, Edge, and Firefox, via their official extension stores. The extension source code is open and publicly available.",
    },
  ],
  sourceUrl: "https://github.com/huanglizhuo/OctoCounts",
};

async function extensionPageResponse(context, options = {}) {
  if (options.markdown) {
    return markdownResponse(extensionMarkdown(), "public, s-maxage=3600, stale-while-revalidate=86400", options);
  }
  const index = await indexHtml(context);
  const content = EXTENSION_CONTENT;
  // The "Install from …" copy must stay identical to the client
  // ExtensionPage's en labels (src/locales/en.json extensionSection.install*)
  // so hydration does not swap the button text. The markdown twin below keeps
  // the fuller "Install OctoCounts from …" sentence.
  const installButtons = EXTENSION_STORES.map(
    (store) => `<a href="${escapeAttr(store.url)}" data-store="${store.store}" data-placement="extension_page" rel="noreferrer">Install from ${escapeHtml(store.label)}</a>`
  ).join(" ");
  const steps = `<ol>${content.steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>`;
  const faqHtml = `<h2>Extension FAQ</h2>${content.faq
    .map((item) => `<h3>${escapeHtml(item.question)}</h3>${answerHtml(item.answer)}`)
    .join("")}`;
  const internalLinks = `<nav aria-label="Related OctoCounts pages"><ul>
    <li><a href="/">OctoCounts web app: count any public GitHub repository</a></li>
    <li><a href="/compare">Compare two repositories</a></li>
    <li><a href="/badges">GitHub SLOC badges for your README</a></li>
    <li><a href="/languages">Largest codebases by programming language</a></li>
    <li><a href="/docs/github-token-counter">GitHub repository token counter</a></li>
    <li><a href="/docs/codebase-cost-estimator">Codebase cost estimator</a></li>
    <li><a href="/docs/github-sloc-counter">GitHub SLOC counter guide</a></li>
    <li><a href="/docs/methodology">Counting methodology</a></li>
    <li><a href="/docs/api">OctoCounts API docs</a></li>
  </ul></nav>`;

  return htmlResponse(
    injectHeadAndNoscript(index, {
      title: content.title,
      description: content.description,
      canonical: "https://octocounts.com/extension",
      robots: "index,follow,max-image-preview:large,max-snippet:-1",
      ogImage: "https://octocounts.com/og-image.jpg",
      mdAlternate: "https://octocounts.com/extension.md",
      jsonLd: {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebPage",
            "@id": "https://octocounts.com/extension#webpage",
            name: content.title,
            description: content.description,
            url: "https://octocounts.com/extension",
            inLanguage: "en",
            publisher: { "@id": ORGANIZATION_ID },
            ...staticPageFields("/extension"),
            breadcrumb: breadcrumbItemList("Browser extension", "https://octocounts.com/extension"),
          },
          {
            // Visible facts only: name, price, browsers, store link, author.
            // No aggregateRating or user counts — none of that shows here.
            "@type": "SoftwareApplication",
            "@id": "https://octocounts.com/#extension",
            name: "OctoCounts – GitHub SLOC & Code Statistics",
            operatingSystem: "Any",
            applicationCategory: "BrowserApplication",
            offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
            // The extension's actual version (EXTENSION_VERSION above,
            // mirrored from extension/package.json) — the homepage graph
            // states the same value via vite's __EXTENSION_VERSION__.
            softwareVersion: EXTENSION_VERSION,
            // url is the primary (Chrome Web Store) listing; downloadUrl lists
            // one URL per store so it agrees with operatingSystem instead of
            // advertising Chrome, Edge, and Firefox while linking only Chrome.
            url: EXTENSION_STORES[0].url,
            downloadUrl: EXTENSION_STORES.map((store) => store.url),
            screenshot: "https://octocounts.com/octocounts-light-card.webp",
            browserRequirements: "Requires Chrome, Edge, or Firefox on desktop",
            sameAs: EXTENSION_STORES.map((store) => store.url),
            description: content.description,
            // The homepage Person (@id https://github.com/huanglizhuo) with
            // personal identity links only — product listings belong to the product —
            // so this author merges with every other statement of it (H4).
            author: {
              "@type": "Person",
              "@id": PERSON_ID,
              name: "huanglizhuo",
              url: "https://github.com/huanglizhuo",
              sameAs: PERSON_SAME_AS,
            },
          },
          {
            "@type": "FAQPage",
            "@id": "https://octocounts.com/extension#faq",
            mainEntity: content.faq.map((item) => ({
              "@type": "Question",
              name: item.question,
              acceptedAnswer: { "@type": "Answer", text: item.answer },
            })),
          },
        ],
      },
      bodyContent: `<section>${ssrBreadcrumbNav([{ name: "OctoCounts", href: "/" }, { name: "Browser extension" }])}<h1>${escapeHtml(content.heading)}</h1><p>${escapeHtml(content.intro)}</p><p>${installButtons}</p><h2>Install in three steps</h2>${steps}<h2>Permissions and data handling</h2><p>${escapeHtml(content.permissions)}</p><h2>Supported repositories</h2><p>Public GitHub repositories. Private repositories and source-code uploads are not supported; to count private code, run <a href="https://github.com/huanglizhuo/blood-tokei">blood-tokei</a> locally.</p>${faqHtml}<p>Extension source code: <a href="${escapeAttr(content.sourceUrl)}" rel="noreferrer">${escapeHtml(content.sourceUrl)}</a>.</p>${internalLinks}</section>`,
    }),
    "public, s-maxage=3600, stale-while-revalidate=86400"
  );
}

/// Markdown twin of the extension landing page: same stores, steps,
/// permissions, and FAQ sentences, serialized with absolute links.
function extensionMarkdown() {
  const content = EXTENSION_CONTENT;
  const stores = EXTENSION_STORES.map((store) => `- [Install OctoCounts from ${store.label}](${store.url})`).join("\n");
  const steps = content.steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
  const faq = content.faq.map((item) => `### ${item.question}\n\n${item.answer}`).join("\n\n");
  return `# ${content.heading}

${content.description}

${content.intro}

## Install

${stores}

## Install in three steps

${steps}

## Permissions and data handling

${content.permissions}

## Supported repositories

Public GitHub repositories. Private repositories and source-code uploads are not supported; to count private code, run [blood-tokei](https://github.com/huanglizhuo/blood-tokei) locally.

## Extension FAQ

${faq}

Extension source code: [${content.sourceUrl}](${content.sourceUrl}).

## Related OctoCounts pages

- [OctoCounts web app](https://octocounts.com/)
- [Compare two repositories](https://octocounts.com/compare)
- [GitHub SLOC badges for your README](https://octocounts.com/badges)
- [Largest codebases by programming language](https://octocounts.com/languages)
- [GitHub SLOC counter guide](https://octocounts.com/docs/github-sloc-counter)
- [Counting methodology](https://octocounts.com/docs/methodology)
- [OctoCounts API docs](https://octocounts.com/docs/api)
`;
}

/// Homepage: served from the build-time prerender (dist/home.html and
/// dist/home-zh.html, emitted by scripts/prerender-home.mjs from the same
/// React tree the client hydrates). No request-time HTML surgery: the
/// prerendered body IS the app's first paint (hero, form, example report,
/// how-it-works, FAQ — user-visible content and crawler content are one and
/// the same), and the marker #root[data-oc-prerender="home"] tells
/// src/main.tsx to hydrate instead of re-mounting.
///
/// The locale is pinned by the canonical path, independent of browser preferences.
const homeHtmlCache = new WeakMap();

async function homePageResponse(context, options = {}) {
  const url = new URL(context.request.url);
  // The locale is pinned by the canonical path (routePath in the caller —
  // "/zh.md" is the markdown twin of /zh, so the raw pathname cannot be
  // trusted here).
  const isZh = options.isZh === true || url.pathname === "/zh";
  const assetPath = isZh ? "/home-zh.html" : "/home.html";
  const assets = context.env.ASSETS;
  let perAsset = homeHtmlCache.get(assets);
  if (!perAsset) {
    perAsset = new Map();
    homeHtmlCache.set(assets, perAsset);
  }
  // The Markdown twin of the homepage is the site's llms.txt (zh variant for
  // /zh): the same negotiated-document contract every other page offers
  // through .md / ?format=md / Accept: text/markdown.
  if (options.markdown) {
    const llmsUrl = new URL(url);
    llmsUrl.pathname = isZh ? "/zh/llms.txt" : "/llms.txt";
    llmsUrl.search = "";
    const llms = await assets.fetch(new Request(llmsUrl.toString(), { method: "GET" }));
    if (llms.ok && !llms.headers.get("content-type")?.includes("text/html")) {
      return markdownResponse(llms.body, "public, max-age=3600");
    }
    return notFoundResponse("Markdown not found", true);
  }
  const cacheControl = "public, s-maxage=3600, stale-while-revalidate=86400";
  const llmsAlternate = isZh ? "https://octocounts.com/zh/llms.txt" : "https://octocounts.com/llms.txt";
  const cachedHtml = perAsset.get(assetPath);
  if (cachedHtml !== undefined) return htmlResponse(cachedHtml, cacheControl, { mdAlternate: llmsAlternate });

  const assetUrl = new URL(url);
  assetUrl.pathname = assetPath;
  assetUrl.search = "";
  const asset = await assets.fetch(new Request(assetUrl.toString(), { method: "GET" }));
  if (asset.ok) {
    // Let the browser parse the head and hero while the remaining HTML is
    // still arriving. Publish only a complete document to the isolate cache.
    const fill = asset.clone().arrayBuffer().then(bytes => perAsset.set(assetPath, bytes)).catch(() => {});
    context.waitUntil?.(fill);
    return htmlResponse(asset.body, cacheControl, { mdAlternate: llmsAlternate });
  }
  if (isZh) {
    return new Response("中文页面暂时不可用，请稍后重试。", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "retry-after": "60", ...securityHeaders() },
    });
  }
  // Degraded path (a deploy somehow missing its prerendered assets): the
  // plain SPA shell still works once JS runs, but it is NOT the good page —
  // serve it uncached so no shared cache pins the shell over the real home.
  return htmlResponse(await indexHtml(context), "no-store", { mdAlternate: llmsAlternate });
}

/// "React vs Vue: lines of code compared | OctoCounts". The brand suffix is
/// dropped when it would push the title past the ~60 characters a SERP shows,
/// so the pair names and "lines of code" are never the truncated part.
function compareTitle(name) {
  const title = `${name}: lines of code compared`;
  return title.length + " | OctoCounts".length > 60 ? title : `${title} | OctoCounts`;
}

function trimToLimit(text, limit = 160) {
  if (text.length <= limit) return text;
  const candidate = text.slice(0, limit - 1);
  const wordBoundary = candidate.lastIndexOf(" ");
  return `${candidate.slice(0, wordBoundary > limit / 2 ? wordBoundary : limit - 1).trimEnd()}…`;
}

/// Degraded-state response for curated compare pages: backend down or an
/// integrity-guard mismatch. Stale-while-error first — a slug with a last-good
/// render gets that render back with a normal 200 and a short TTL so the next
/// good pass replaces it; only a never-rendered slug falls through to the 503.
/// Not noindex — see reportUnavailableMeta.
async function compareUnavailableResponse(context, entry, options = {}) {
  const cached = envScratchMap(context.env).get(entry.slug);
  if (cached) {
    if (options.markdown && cached.markdown) return markdownResponse(cached.markdown, "public, max-age=60, stale-while-revalidate=600");
    if (!options.markdown && cached.html) return htmlResponse(cached.html, "public, max-age=60, stale-while-revalidate=600");
  }
  return serviceUnavailableResponse(await indexHtml(context), {
    title: compareTitle(entry.name),
    description: `The ${entry.name} source line count comparison is temporarily unavailable. Please try again shortly.`,
    canonical: `https://octocounts.com/compare/${entry.slug}`,
    robots: "index,follow,max-image-preview:large,max-snippet:-1",
    ogImage: "https://octocounts.com/og-image.jpg",
    jsonLd: null,
    extraHead: `<script type="application/json" id="octocounts-compare-data">${escapeScriptJson(compareFallbackViewModel(entry, "unavailable"))}</script>`,
    bodyContent: `<section><h1>${escapeHtml(entry.name)}: source lines of code compared</h1><p>This comparison is temporarily unavailable. Please try again in a moment.</p></section>`,
  }, options);
}

async function curatedCompareResponse(context, entry, options = {}) {
  const indexPromise = options.markdown ? null : indexHtml(context);
  const editorialPromise = loadCompareEditorial();
  const [leftResult, rightResult] = await Promise.all([
    fetchSeoReport(context, entry.left),
    fetchSeoReport(context, entry.right),
  ]);

  if (leftResult.state === "unavailable" || rightResult.state === "unavailable") {
    return compareUnavailableResponse(context, entry, options);
  }

  if (leftResult.state === "missing" || rightResult.state === "missing") {
    // Same 404 rationale as missing reports: the fallback body still renders
    // (the JS app re-runs the analysis), but crawlers get the true status
    // instead of counting another soft-200 against the site.
    const missingCacheControl = "public, max-age=60, s-maxage=1800, stale-while-revalidate=3600";
    const tags = await Promise.all([entry.left, entry.right].map((side) => repositoryCacheTag("github", side.owner, side.repo)));
    const response = options.markdown
      ? markdownResponse(compareMissingMarkdown(entry), missingCacheControl, { ...options, status: 404 })
      : htmlResponse(injectCompareFallback(await indexPromise, entry), missingCacheControl, { status: 404 });
    response.headers.set("cache-tag", ["octo-html", ...new Set(tags)].join(","));
    return response;
  }

  const left = leftResult.report;
  const right = rightResult.report;
  // Same integrity guard as report pages: a compare page's title, description,
  // and table all derive from these two payloads, so a mis-keyed cache tier
  // would publish one repository's numbers under another's name. Fail closed —
  // unless the mismatch is a GitHub rename the store itself confirms. The
  // report routes 308 through the recorded redirect chain, but a curated
  // /compare/<slug> route is fixed, so its payloads would otherwise trip this
  // guard forever (facebook/react → react/react served 503s on every page
  // whose registry side still spelled the old name). resolveRenamedCompareEntry
  // accepts a canonical name only when the store's redirect endpoint — a
  // different query path than the report lookup — states it for the requested
  // spelling; anything else keeps failing closed below.
  if (!reportMatchesRoute(left, entry.left) || !reportMatchesRoute(right, entry.right)) {
    const healedEntry = await resolveRenamedCompareEntry(context, entry, left, right);
    if (!healedEntry) return compareUnavailableResponse(context, entry, options);
    entry = healedEntry;
  }
  const model = await buildCompareViewModel(entry, left, right, await editorialPromise);
  // Record the good render for stale-while-error before answering. Each
  // representation is cached as it is produced; the other (if any) survives.
  const stale = envScratchMap(context.env);
  const compareCacheControl = "public, s-maxage=3600, stale-while-revalidate=86400";
  const compareTags = await Promise.all([left, right].map((side) => repositoryCacheTag("github", side.owner, side.repo)));
  const compareCacheTag = ["octo-html", ...new Set(compareTags)].join(",");
  if (options.markdown) {
    const markdown = compareMarkdown(model);
    stale.set(entry.slug, { ...stale.get(entry.slug), markdown });
    const response = markdownResponse(markdown, compareCacheControl, options);
    response.headers.set("cache-tag", compareCacheTag);
    return response;
  }
  const html = injectCuratedCompare(await indexPromise, { ...model, ogImage: `${apiBase(context)}${model.shareImage}` });
  stale.set(entry.slug, { ...stale.get(entry.slug), html });
  const response = withContentDate(htmlResponse(html, compareCacheControl), model.updatedAt, COMPARE_CONTENT_LASTMOD);
  response.headers.set("cache-tag", compareCacheTag);
  return response;
}

/// Serializable view model shared by three renderers of the same comparison:
/// the SSR HTML body, the client React page (#octocounts-compare-data), and
/// the markdown twin. Every reader-visible value — display strings included —
/// is derived here exactly once, so the representations cannot drift.
async function buildCompareViewModel(entry, left, right, editorialMap) {
  const leftDate = left.generatedAt.slice(0, 10);
  const rightDate = right.generatedAt.slice(0, 10);
  const canonical = `https://octocounts.com/compare/${entry.slug}`;
  const interactiveParams = new URLSearchParams({ left: gitHubUrl(entry.left), right: gitHubUrl(entry.right) });
  if (entry.left.ref) interactiveParams.set("leftRef", entry.left.ref);
  if (entry.right.ref) interactiveParams.set("rightRef", entry.right.ref);
  const interactiveHref = `/compare?${interactiveParams.toString()}`;
  const prefill = { left: gitHubUrl(entry.left), right: gitHubUrl(entry.right) };
  if (entry.left.ref) prefill.leftRef = entry.left.ref;
  if (entry.right.ref) prefill.rightRef = entry.right.ref;
  const metrics = [
    ["Files", left.total.files, right.total.files],
    ["Total lines", left.total.lines, right.total.lines],
    ["Code lines", left.total.code, right.total.code],
    ["Comment lines", left.total.comments, right.total.comments],
    ["Blank lines", left.total.blanks, right.total.blanks],
    ["Languages counted", languageCount(left), languageCount(right)],
  ];
  const compatibility = comparePolicies(left, right).status;
  const editorial = (editorialMap ?? await loadCompareEditorial())[entry.slug];
  const side = (report, date) => ({
    repoFullName: report.repoFullName,
    publicPath: report.publicPath,
    snapshotUrl: report.snapshotUrl,
    canonicalUrl: report.canonicalUrl,
    htmlUrl: report.htmlUrl,
    refName: report.refName,
    commitSha: report.commitSha,
    generatedAt: report.generatedAt,
    date,
    totals: { ...report.total, languages: languageCount(report) },
    topLanguages: topLanguages(report, 5).map((language) => ({ name: language.name, code: language.stats.code })),
  });
  return {
    state: "ready",
    slug: entry.slug,
    name: entry.name,
    canonical,
    title: compareTitle(entry.name),
    heading: `${entry.name}: source lines of code compared`,
    // Meta description ~120-140 chars for typical registry names (SEO audit
    // H5): the old template's closing clause ("Totals, language mix, and
    // methodology compared.") pushed every /compare/* page to 174-178 chars.
    // Both headline number pairs and the engine attribution stay.
    description: trimToLimit(`${left.repoFullName} has ${formatNumber(left.total.lines)} total lines (${formatNumber(left.total.code)} code); ${right.repoFullName} has ${formatNumber(right.total.lines)} total lines (${formatNumber(right.total.code)} code), counted with ${engineName(left, right)}.`),
    interactiveHref,
    prefill,
    left: side(left, leftDate),
    right: side(right, rightDate),
    // Display strings, not raw numbers: the client renders them verbatim so a
    // browser locale (Intl grouping) can never disagree with the SSR body.
    rows: metrics.map(([label, leftValue, rightValue]) => ({ label, left: formatNumber(leftValue), right: formatNumber(rightValue) })),
    summaryText: compareSummaryText(entry, left, right, leftDate, rightDate),
    languageMixText: compareLanguageMixText(left, right),
    factsText: compareFactsText(left, right),
    methodologyText: compareMethodologyText(left, right, leftDate, rightDate),
    compatibility,
    policyText: comparePolicyText(left, right),
    disclaimerText: "Note: code size is not code quality. More lines means more source material, not a better project.",
    editorial: editorial ? {
      ...editorial,
      scope: `Background notes recorded on ${editorial.verifiedAt}. They are historical context; the figures above are the current counts. ${editorial.scope}`,
    } : null,
    relatedLinks: [
      { href: "/compare", label: "Interactive repository comparison" },
      { href: "/popular", label: "Popular SLOC reports" },
      { href: "/languages", label: "Largest codebases by programming language" },
      { href: "/research", label: "Original research: how filtering changes SLOC counts" },
      { href: "/docs/methodology", label: "Counting methodology" },
      { href: "/docs/glossary", label: "SLOC and code metrics glossary" },
    ],
    // Comparisons that share a repository with this one, so the curated
    // corpus links to itself instead of only to the hub and two reports.
    relatedComparisons: adjacentComparisons(entry.slug).map(related => ({ slug: related.slug, name: related.name })),
    // Path of the comparison's share card on the API host; the caller makes
    // it absolute with its own API base.
    shareImage: `/og/compare?left=${encodeURIComponent(`${entry.left.owner}/${entry.left.repo}`)}&right=${encodeURIComponent(`${entry.right.owner}/${entry.right.repo}`)}`,
    updatedAt: [left.generatedAt, right.generatedAt, COMPARE_CONTENT_LASTMOD].sort().at(-1),
  };
}

/// Minimal view model for the two degraded states, so the client page keeps
/// the same heading and canonical identity as the SSR fallback it replaces.
function compareFallbackViewModel(entry, state) {
  return {
    state,
    slug: entry.slug,
    name: entry.name,
    canonical: `https://octocounts.com/compare/${entry.slug}`,
    title: compareTitle(entry.name),
    heading: `${entry.name}: source lines of code compared`,
    interactiveHref: `/compare/${entry.slug}`,
  };
}

/// Markdown twin of injectCuratedCompare: rendered from the same view model,
/// so summary/mix/methodology sentences, the pipe table, and absolute links
/// carry identical facts to the HTML page and the client React page.
function compareMarkdown(model) {
  const table = [
    `| Metric | [${model.left.repoFullName}](https://octocounts.com${model.left.publicPath}) | [${model.right.repoFullName}](https://octocounts.com${model.right.publicPath}) |`,
    "| --- | ---: | ---: |",
    ...model.rows.map((row) => `| ${row.label} | ${row.left} | ${row.right} |`),
  ].join("\n");
  const methodology = model.methodologyText.replace(
    "See the counting methodology",
    "See the [counting methodology](https://octocounts.com/docs/methodology)"
  );
  return `# ${model.name}: source lines of code compared

${model.summaryText}

${table}

${model.languageMixText}

${model.factsText}

${methodology} ${model.policyText}

${model.editorial ? `## About this comparison

${model.editorial.scope}

${model.editorial.insights.join("\n\n")}

_${model.editorial.caution}_

Sources: ${model.editorial.sources.map((source) => `[${source.label}](${source.url})`).join(" · ")}. Statements verified ${model.editorial.verifiedAt}.

` : ""}Evidence and next steps:

- [${model.left.repoFullName} SLOC report](https://octocounts.com${model.left.publicPath})
- [${model.right.repoFullName} SLOC report](https://octocounts.com${model.right.publicPath})
${[model.left, model.right].filter((side) => side.snapshotUrl).map((side) => `- [${side.repoFullName} saved report](${side.snapshotUrl})`).join("\n")}
- [Compare ${model.left.repoFullName} and ${model.right.repoFullName} interactively](https://octocounts.com${model.interactiveHref})

${model.disclaimerText}

${model.relatedComparisons?.length ? `## Related comparisons\n\n${model.relatedComparisons.map(entry => `- [${entry.name}: lines of code compared](https://octocounts.com/compare/${entry.slug})`).join("\n")}\n\n` : ""}## Related OctoCounts pages

${model.relatedLinks.map((link) => `- [${link.label}](https://octocounts.com${link.href})`).join("\n")}
`;
}

function compareMissingMarkdown(entry) {
  const fullNames = `${entry.left.owner}/${entry.left.repo} and ${entry.right.owner}/${entry.right.repo}`;
  return `# ${entry.name}: source lines of code compared\n\nA cached OctoCounts report is not available for both repositories yet (${fullNames}), so this comparison cannot be rendered. Open https://octocounts.com/compare/${entry.slug} with JavaScript enabled to run the analyses, then revisit this page.\n`;
}

const SEO_REPORT_TIMEOUT_MS = 8_000;
// Module-level state survives across requests within a Cloudflare Workers
// isolate, so one sitemap regeneration asks the backend for the whole
// indexable-repository set at most once per TTL. The old check fired one
// /api/seo/report fetch per unique registry repository — roughly 200
// subrequests against a Workers budget of 50 on the free plan.
const COMPARE_EXISTENCE_TTL_MS = 3_600_000;
const compareExistenceCache = new Map();

/// Test hook: the existence cache would otherwise leak between test cases.
export function __resetCompareExistenceCacheForTests() {
  compareExistenceCache.clear();
  compareRedirectCache.clear();
}

// Rename confirmations per registry spelling ("owner/repo" lowercased →
// canonical slug or null). Renames only ever grow, so a confirmed answer is
// cached for a long TTL; a failed lookup is cached briefly so one broken page
// does not spend extra subrequests on every hit.
const COMPARE_REDIRECT_TTL_MS = 24 * 3_600_000;
const COMPARE_REDIRECT_MISS_TTL_MS = 600_000;
const compareRedirectCache = new Map();

/// Ask the store's redirect endpoint where a registry spelling lives now.
/// Returns the canonical "owner/repo" slug, or null when no redirect is
/// recorded (the answer is cached for the short miss TTL) or the lookup fails
/// transiently (not cached; the next pass retries).
async function redirectConfirmedSlug(context, target) {
  const key = `${target.owner}/${target.repo}`.toLowerCase();
  const cached = compareRedirectCache.get(key);
  if (cached) {
    const ttl = cached.slug ? COMPARE_REDIRECT_TTL_MS : COMPARE_REDIRECT_MISS_TTL_MS;
    if (Date.now() - cached.checkedAt < ttl) return cached.slug;
  }
  try {
    const params = new URLSearchParams({ provider: "github", owner: target.owner, repo: target.repo });
    const response = await fetch(`${apiBase(context)}/api/seo/redirect?${params.toString()}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(SEO_REPORT_TIMEOUT_MS),
    });
    if (!response.ok && response.status !== 404) {
      response.body?.cancel?.().catch(() => {});
      return null;
    }
    let slug = null;
    if (response.ok) {
      const payload = await response.json().catch(() => null);
      if (typeof payload?.redirectSlug !== "string" || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(payload.redirectSlug)) return null;
      slug = payload.redirectSlug;
    } else {
      response.body?.cancel?.().catch(() => {});
    }
    compareRedirectCache.set(key, { slug, checkedAt: Date.now() });
    return slug;
  } catch {
    return null;
  }
}

/// Replace registry sides whose report payload answered under a different
/// name with the redirect-confirmed canonical spelling. Returns the healed
/// entry, or null when any mismatched side stays unexplained — a mismatch is
/// also the signature of a mis-keyed cache tier, so an unconfirmed canonical
/// name never stands in for the registry spelling.
async function resolveRenamedCompareEntry(context, entry, left, right) {
  const healed = { ...entry };
  const sides = [["left", entry.left, left], ["right", entry.right, right]];
  const lookups = await Promise.all(
    sides.map(([, target, report]) =>
      reportMatchesRoute(report, target) ? Promise.resolve(undefined) : redirectConfirmedSlug(context, target)
    )
  );
  for (let i = 0; i < sides.length; i++) {
    const [key, target, report] = sides[i];
    const slug = lookups[i];
    if (slug === undefined) continue;
    if (!slug) return null;
    const slash = slug.indexOf("/");
    const owner = slug.slice(0, slash);
    const repo = slug.slice(slash + 1);
    if (!owner || !repo) return null;
    healed[key] = { ...target, owner, repo };
    if (!reportMatchesRoute(report, healed[key])) return null;
  }
  return healed;
}

/// Per-request-env scratch caches, keyed per env the way indexHtmlCache is so
/// test contexts (fresh env objects) never share state with each other while a
/// production isolate (one env for its lifetime) does. Holds:
/// - "<compare slug>" -> { html, markdown }: last-good curated-compare
///   renders for stale-while-error (see compareUnavailableResponse).
/// - "rotating-reports:<day>" -> [loc]: the hub pages' daily report slice
///   (see fetchRotatingReportLocs).
/// - "stats:last-good" -> validated /api/stats payload (see statsPageResponse).
/// Key namespaces cannot collide: registry slugs contain no ":".
const lastGoodEnvCache = new WeakMap();

function envScratchMap(env) {
  let store = lastGoodEnvCache.get(env);
  if (!store) {
    store = new Map();
    lastGoodEnvCache.set(env, store);
  }
  return store;
}

/// Fetch an /api/seo/report and classify the outcome:
/// - "ok": report exists (response attached, unread)
/// - "missing": 404 — the repository has no cached report
/// - "unavailable": 5xx, network error, or timeout — transient backend trouble
async function fetchSeoReport(context, target, timeoutMs = SEO_REPORT_TIMEOUT_MS) {
  try {
    const reportId = new URL(context.request.url).searchParams.get("reportId");
    const response = await fetch(reportId ? `${apiBase(context)}/api/reports/${encodeURIComponent(reportId)}` : seoReportUrl(context, target), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) {
      const stored = await response.json();
      if (reportId && (stored?.id !== reportId || stored.repository?.provider !== "github")) return { state: "unavailable" };
      const report = reportId ? snapshotSeoReport(stored) : stored;
      const validStats = (stats) => ["files", "lines", "code", "comments", "blanks"].every((key) => Number.isFinite(stats?.[key]) && stats[key] >= 0);
      if (!report || !["repoFullName", "refName", "commitSha", "generatedAt", "publicPath", "canonicalUrl", "title", "description"].every((key) => typeof report[key] === "string")
        || !Number.isFinite(Date.parse(report.generatedAt)) || !validStats(report.total)
        || !Array.isArray(report.languages) || !report.languages.every((language) => typeof language?.name === "string" && validStats(language.stats))) return { state: "unavailable" };
      const policy = report.countingPolicy;
      if (policy && (typeof policy.version !== "string" || typeof policy.repositoryAttributes?.status !== "string"
        || !["includeDocs", "includeTests", "includeGenerated"].every((key) => typeof policy[key] === "boolean")
        || !["ignoredDirs", "ignoredLanguages"].every((key) => Array.isArray(policy[key]) && policy[key].every((value) => typeof value === "string")))) return { state: "unavailable" };
      return { state: "ok", report };
    }
    response.body?.cancel?.().catch(() => {});
    if (response.status === 404) return { state: "missing" };
    return { state: "unavailable" };
  } catch {
    return { state: "unavailable" };
  }
}

function snapshotSeoReport(report) {
  const { owner, name: repo, htmlUrl } = report.repository;
  const repoFullName = `${owner}/${repo}`;
  const publicPath = `/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commit/${encodeURIComponent(report.commitSha)}`;
  const params = new URLSearchParams({ reportId: report.id });
  if (report.analysisOptions) params.set("analysis", JSON.stringify(report.analysisOptions));
  const canonicalUrl = `https://octocounts.com${publicPath}?${params}`;
  const top = report.languages[0];
  return {
    ...report, isSnapshot: true, reportId: report.id, provider: "github", owner, repo, repoFullName, htmlUrl, canonicalSlug: repoFullName,
    publicPath, canonicalUrl, snapshotUrl: canonicalUrl,
    title: `${repoFullName}: ${formatNumber(report.total.code)} lines of code | OctoCounts`,
    description: `${repoFullName} contains ${formatNumber(report.total.code)} code lines across ${formatNumber(report.total.files)} files and ${report.languages.length} languages at commit ${report.commitSha.slice(0, 12)}.`,
    citation: `${repoFullName}: ${formatNumber(report.total.code)} code lines at commit ${report.commitSha.slice(0, 12)}, counted with ${report.tokeiVersion} on ${report.generatedAt.slice(0, 10)}. Saved result ${report.id}.`,
    topLanguage: top ? { name: top.name, code: top.stats.code, percent: report.total.code ? top.stats.code / report.total.code * 100 : 0 } : null,
  };
}

/// 503 + no-store: ask crawlers to retry later. The body is the plain SPA
/// shell — no noindex injection and nothing the CDN is allowed to cache.
/// A transient backend failure used to serve the bare, generic index.html
/// shell here — same <title>, same meta description, and its only <h1>
/// sitting inside a <noscript> block search-engine H1 detection typically
/// ignores. Every report/compare URL hit by the same outage therefore
/// looked byte-identical to a crawler, which is exactly what surfaced as
/// "duplicate title tag" / "duplicate meta description" across unrelated
/// repo pages (and "missing <h1>") in Bing Webmaster Tools. `meta` gives
/// each URL its own real title/description/H1 even while unavailable; the
/// 503 + no-store still tell crawlers not to index or cache this response.
function serviceUnavailableResponse(index, meta, options = {}) {
  if (options.markdown) {
    const response = markdownResponse(`# ${meta.title}\n\n${meta.description}\n`, "no-store", { status: 503 });
    response.headers.set("retry-after", "60");
    return response;
  }
  const html = meta ? injectHeadAndNoscript(index, meta) : index;
  return new Response(html, {
    status: 503,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "60",
      ...securityHeaders(),
    },
  });
}

async function collectionUnavailableResponse(context, path, title, options = {}) {
  const message = "Live data is temporarily unavailable. Please try again shortly.";
  if (options.markdown || options.feed) {
    return new Response(`${title}\n\n${message}\n`, {
      status: 503,
      headers: { "content-type": `${options.markdown ? "text/markdown" : "text/plain"}; charset=utf-8`, "cache-control": "no-store", "retry-after": "60", ...securityHeaders() },
    });
  }
  return serviceUnavailableResponse(await indexHtml(context), {
    title, description: message, canonical: `https://octocounts.com${path}`,
    robots: "index,follow", ogImage: "https://octocounts.com/og-image.jpg",
    bodyContent: `<section><h1>${escapeHtml(pageHeading(title))}</h1><p>${message}</p></section>`,
  });
}

function validStats(stats) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  return validateExploreStats(stats) && ["reportsGenerated", "repositoriesAnalyzed", "linesCounted", "codeLinesCounted", "languagesDetected"].every((key) => count(stats.totals?.[key]))
    && Array.isArray(stats.sources) && stats.sources.every((row) => typeof row?.source === "string" && count(row.reports))
    && Array.isArray(stats.languages) && stats.languages.every((row) => typeof row?.language === "string" && count(row.code) && count(row.reports))
    && Array.isArray(stats.topRepositories) && stats.topRepositories.every((repo) => typeof repo?.owner === "string" && typeof repo.repo === "string"
      && REPORT_SITEMAP_LOC_PATTERN.test(`https://octocounts.com${repo.publicPath}`) && count(repo.total?.lines) && count(repo.total?.code));
}

/// Sitemap entries for curated comparisons whose both sides have cached
/// reports. The backend answers for the whole registry in one query; a
/// definitive "no reports for this repo" drops the slug (its SSR page is
/// noindex, so listing it would teach Google to ignore the sitemap). An
/// unreachable backend returns null so the sitemap can respond with 503.
async function indexableCompareEntries(context) {
  const uniqueRepos = new Map();
  for (const entry of COMPARE_REGISTRY) {
    for (const target of [entry.left, entry.right]) {
      uniqueRepos.set(`${target.owner.toLowerCase()}/${target.repo.toLowerCase()}`, { owner: target.owner, repo: target.repo });
    }
  }

  const cached = compareExistenceCache.get("indexable-pairs");
  let indexable = cached && Date.now() - cached.checkedAt < COMPARE_EXISTENCE_TTL_MS ? cached.pairs : null;
  if (!indexable) {
    indexable = await fetchIndexablePairs(context, [...uniqueRepos.values()]);
    if (!indexable) return null;
    compareExistenceCache.set("indexable-pairs", { pairs: indexable, checkedAt: Date.now() });
  }

  return COMPARE_REGISTRY.filter((entry) => {
    const left = indexable.has(`${entry.left.owner.toLowerCase()}/${entry.left.repo.toLowerCase()}`);
    const right = indexable.has(`${entry.right.owner.toLowerCase()}/${entry.right.repo.toLowerCase()}`);
    return left && right;
  }).map((entry) => ({
    slug: entry.slug,
    loc: `https://octocounts.com/compare/${entry.slug}`,
  }));
}

/// One POST to /api/seo/repos-indexable returns the subset of repositories
/// with an indexable cached report. Returns null on any failure.
async function fetchIndexablePairs(context, repos) {
  try {
    const response = await fetch(`${apiBase(context)}/api/seo/repos-indexable`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ repos }),
      signal: AbortSignal.timeout(SEO_REPORT_TIMEOUT_MS),
    });
    if (!response.ok) {
      response.body?.cancel?.().catch(() => {});
      return null;
    }
    const payload = await response.json();
    if (!payload || !Array.isArray(payload.repos) || !payload.repos.every((repo) => isGitHubPathPart(repo?.owner) && isGitHubPathPart(repo?.repo))) return null;
    return new Set(payload.repos.map((repo) => `${String(repo.owner).toLowerCase()}/${String(repo.repo).toLowerCase()}`));
  } catch {
    return null;
  }
}

function seoReportUrl(context, target) {
  const params = new URLSearchParams({ provider: "github", owner: target.owner, repo: target.repo });
  const ref = target.ref || target.refName;
  if (ref) params.set("refName", ref);
  if (target.refKind) params.set("refKind", target.refKind);
  return `${apiBase(context)}/api/seo/report?${params.toString()}`;
}

/// JSON-LD dateModified values are ISO 8601 instants; the backend serializes
/// generatedAt with nanosecond precision (e.g. ...T13:57:14.791200737+00:00),
/// which schema consumers do not all parse. Truncate fractional seconds to
/// milliseconds; values already at ms/second precision pass through.
function isoMilliseconds(value) {
  return typeof value === "string" ? value.replace(/(\.\d{3})\d+/, "$1") : value;
}

/// A fetched report is usable for a route only when it describes that route's
/// repository. Case-insensitive on purpose: the store returns the canonical
/// casing for a differently-cased URL, which the caller then 308s to — that is
/// a redirect, not contamination. A genuinely different repo means some tier
/// between this function and the store answered with the wrong payload.
function reportMatchesRoute(report, target) {
  return (
    typeof report?.repoFullName === "string" &&
    report.repoFullName.toLowerCase() === `${target.owner}/${target.repo}`.toLowerCase() &&
    (target.refKind !== "commit" || report.commitSha.toLowerCase().startsWith(target.refName.toLowerCase()))
  );
}

/// Per-URL metadata for the 503 branch (backend down) and the integrity
/// guard (wrong-repo payload). Not noindex: the 503 status alone tells
/// crawlers this is transient and to retry later. Stacking noindex on top
/// risks a crawler deindexing a normally-indexable URL over a passing blip.
function routeReportPath(route) {
  const base = `/${route.provider}/${encodeURIComponent(route.owner)}/${encodeURIComponent(route.repo)}`;
  if (!route.refName || !["tree", "commit"].includes(route.refKind)) return base;
  return `${base}/${route.refKind}/${route.refName.split("/").map(encodeURIComponent).join("/")}`;
}

function routeReportName(route) {
  const ref = route.refKind === "commit" ? String(route.refName || "").slice(0, 12) : route.refName;
  return `${route.owner}/${route.repo}${ref ? ` @ ${ref}` : ""}`;
}

function reportUnavailableMeta(route) {
  const fullName = routeReportName(route);
  return {
    title: `${fullName} SLOC report | OctoCounts`,
    description: `Source line count report for ${fullName} is temporarily unavailable. Please try again shortly.`,
    canonical: `https://octocounts.com${routeReportPath(route)}`,
    robots: "index,follow,max-image-preview:large,max-snippet:-1",
    ogImage: "https://octocounts.com/og-image.jpg",
    jsonLd: null,
    // The h1 is the repository itself (owner/repo), matching the client-side
    // hero on /github/ routes — page identity, not the product name.
    bodyContent: `<section><h1>${escapeHtml(fullName)} lines of code</h1><p>This report is temporarily unavailable. Please try again in a moment.</p></section>`,
  };
}

function injectCuratedCompare(index, model) {
  const table = `<table><thead><tr><th>Metric</th><th><a href="${escapeAttr(model.left.publicPath)}">${escapeHtml(model.left.repoFullName)}</a></th><th><a href="${escapeAttr(model.right.publicPath)}">${escapeHtml(model.right.repoFullName)}</a></th></tr></thead><tbody>${model.rows
    .map((row) => `<tr><td>${escapeHtml(row.label)}</td><td>${escapeHtml(row.left)}</td><td>${escapeHtml(row.right)}</td></tr>`)
    .join("")}</tbody></table>`;
  const internalLinks = `<nav aria-label="Related OctoCounts pages"><ul>${model.relatedLinks
    .map((link) => `<li><a href="${escapeAttr(link.href)}">${escapeHtml(link.label)}</a></li>`)
    .join("")}</ul></nav>`;
  // The methodology sentence keeps its inline /docs/methodology link in HTML;
  // the client splits the same plain string on the same anchor phrase.
  const methodology = `<p>${escapeHtml(model.methodologyText).replace("See the counting methodology", 'See the <a href="/docs/methodology">counting methodology</a>')} ${escapeHtml(model.policyText)}</p>`;
  const editorialHtml = model.editorial
    ? `<section aria-label="About this comparison"><h2>About this comparison</h2><p>${escapeHtml(model.editorial.scope)}</p>${model.editorial.insights
        .map((insight) => `<p>${escapeHtml(insight)}</p>`)
        .join("")}<p><em>${escapeHtml(model.editorial.caution)}</em></p><p>Sources: ${model.editorial.sources
        .map((source) => `<a href="${escapeAttr(source.url)}" rel="noreferrer">${escapeHtml(source.label)}</a>`)
        .join(" · ")}. Statements verified ${escapeHtml(model.editorial.verifiedAt)}.</p></section>`
    : "";
  const bodyContent = `<section>${ssrBreadcrumbNav([{ name: "OctoCounts", href: "/" }, { name: "Compare", href: "/compare" }, { name: model.name }])}<h1>${escapeHtml(model.heading)}</h1><p id="octocounts-compare-summary">${escapeHtml(model.summaryText)}</p>${table}<p>${escapeHtml(model.languageMixText)}</p><p>${escapeHtml(model.factsText)}</p>${methodology}${editorialHtml}<p>Evidence and next steps:</p><ul>
    <li><a href="${escapeAttr(model.left.publicPath)}">${escapeHtml(model.left.repoFullName)} SLOC report</a></li>
    <li><a href="${escapeAttr(model.right.publicPath)}">${escapeHtml(model.right.repoFullName)} SLOC report</a></li>
    <li><a href="${escapeAttr(model.interactiveHref)}">Compare ${escapeHtml(model.left.repoFullName)} and ${escapeHtml(model.right.repoFullName)} interactively</a></li>
    ${[model.left, model.right].filter((side) => side.snapshotUrl).map((side) => `<li><a href="${escapeAttr(side.snapshotUrl)}" rel="nofollow">${escapeHtml(side.repoFullName)} saved report</a></li>`).join("")}
  </ul><p>${escapeHtml(model.disclaimerText)}</p>${relatedComparisonsHtml(model.relatedComparisons)}${internalLinks}</section>`;

  const html = injectHeadAndNoscript(index, {
    title: model.title,
    description: model.description,
    canonical: model.canonical,
    robots: "index,follow,max-image-preview:large,max-snippet:-1",
    ogImage: model.ogImage ?? "https://octocounts.com/og-image.jpg",
    ogImageAlt: model.ogImage ? `${model.name} source lines of code compared: ${model.left.repoFullName} ${model.rows[2].left} code lines, ${model.right.repoFullName} ${model.rows[2].right} code lines` : undefined,
    jsonLd: compareJsonLd(model),
    mdAlternate: `${model.canonical}.md`,
    // Two machine-readable payloads for the client page: the full view model
    // it renders (SG-01: JS readers keep the comparison instead of losing it
    // to the generic tool) and the prefill the embedded interactive tool
    // starts from.
    extraHead: `<script type="application/json" id="octocounts-compare-data">${escapeScriptJson(model)}</script>
<script type="application/json" id="octocounts-compare-prefill">${escapeScriptJson(model.prefill)}</script>`,
    bodyContent,
  });
  // The answer is complete in the SSR document and needs no API connection,
  // font or JavaScript modules for its first paint.
  return html
    .replace(/<link rel="(?:modulepreload|preload" as="font)"[^>]*>\s*/g, "")
    .replace(/<link rel="preconnect"[^>]*>\s*/g, "");
}

/// Comparisons related to this page by shared repository or language.
function relatedComparisonsHtml(related = []) {
  if (!related.length) return "";
  return `<section><h2>Related comparisons</h2><ul>${related
    .map(entry => `<li><a href="/compare/${escapeAttr(entry.slug)}">${escapeHtml(entry.name)}: lines of code compared</a></li>`)
    .join("")}</ul></section>`;
}

function gitHubUrl(target) {
  return `https://github.com/${target.owner}/${target.repo}`;
}

/// The answer first: how the two code counts relate, or why no ratio is given.
function compareSummaryText(entry, left, right, leftDate, rightDate) {
  const parts = entry.name.split(" vs ");
  const [leftName, rightName] = parts.length === 2 ? parts : [left.repoFullName, right.repoFullName];
  const compatibility = comparePolicies(left, right).status;
  const leftCode = Number(left.total.code);
  const rightCode = Number(right.total.code);
  const reason = compatibility === "different"
    ? "the two counts used different engines or counting rules"
    : compatibility === "unknown"
      ? "the counting rules of at least one report were not recorded"
      : leftCode && rightCode ? "" : "one report has no counted code lines";
  let answer = `${leftName} has ${formatNumber(leftCode)} code lines and ${rightName} has ${formatNumber(rightCode)}. No ratio is given because ${reason}.`;
  if (!reason) {
    const ratio = Math.max(leftCode, rightCode) / Math.min(leftCode, rightCode);
    const [big, small] = leftCode >= rightCode
      ? [[leftName, leftCode], [rightName, rightCode]]
      : [[rightName, rightCode], [leftName, leftCode]];
    answer = ratio <= 1.05
      ? `${leftName} and ${rightName} have about the same amount of code (${formatNumber(leftCode)} and ${formatNumber(rightCode)} lines).`
      : `${big[0]} has about ${ratio < 3 ? ratio.toFixed(1) : Math.round(ratio)}x the code of ${small[0]} (${formatNumber(big[1])} vs ${formatNumber(small[1])} lines).`;
  }
  const dated = leftDate === rightDate ? `on ${leftDate}` : `on ${leftDate} and ${rightDate}`;
  return `${answer} Counted ${dated} from ${left.repoFullName} and ${right.repoFullName}.`;
}

/// Pair-specific numbers behind the table: file count, file size, comments.
function compareFactsText(left, right) {
  const perFile = (report) => formatNumber(Math.round(Number(report.total.code) / Math.max(Number(report.total.files), 1)));
  const comments = (report) => `${((Number(report.total.comments) / Math.max(Number(report.total.lines), 1)) * 100).toFixed(1)}%`;
  return `${left.repoFullName} has ${formatNumber(left.total.files)} counted files averaging ${perFile(left)} code lines each; ${right.repoFullName} has ${formatNumber(right.total.files)} averaging ${perFile(right)}. Comments make up ${comments(left)} of all lines in ${left.repoFullName} and ${comments(right)} in ${right.repoFullName}.`;
}

/// The effective rules, once when both sides share them. The ignored
/// directory names themselves are listed in the methodology page.
function comparePolicyText(left, right) {
  const rules = ({ countingPolicy: policy }, listDirs) => {
    if (!policy) return "counting rules not recorded";
    const toggles = [["docs", policy.includeDocs], ["tests", policy.includeTests], ["generated files", policy.includeGenerated]]
      .map(([name, included]) => `${name} ${included ? "included" : "excluded"}`).join(", ");
    const dirs = listDirs ? policy.ignoredDirs.join(", ") || "none" : `${policy.ignoredDirs.length}`;
    const languages = policy.ignoredLanguages.length ? `; ignored languages: ${policy.ignoredLanguages.join(", ")}` : "";
    return `${toggles}; ${listDirs ? `ignored directory names: ${dirs}` : `${dirs} ignored directory names`}${languages}; .gitattributes declarations: ${policy.repositoryAttributes.status}`;
  };
  const engines = left.tokeiVersion === right.tokeiVersion ? "" : `Engine versions: ${left.repoFullName} ${left.tokeiVersion || "unknown"}, ${right.repoFullName} ${right.tokeiVersion || "unknown"}. `;
  const sameDirs = JSON.stringify([...(left.countingPolicy?.ignoredDirs ?? [])].sort()) === JSON.stringify([...(right.countingPolicy?.ignoredDirs ?? [])].sort());
  if (left.countingPolicy && right.countingPolicy && sameDirs && rules(left) === rules(right)) return `${engines}Both sides: ${rules(left)}.`;
  return `${engines}${left.repoFullName}: ${rules(left, true)}. ${right.repoFullName}: ${rules(right, true)}.`;
}

function compareLanguageMixText(left, right) {
  const leftTop = topLanguages(left, 5);
  const rightTop = topLanguages(right, 5);
  const format = (report, languages) => languages
    .slice(0, 3)
    .map((language) => `${language.name} (${((language.stats.code / Math.max(Number(report.total.code) || 0, 1)) * 100).toFixed(1)}% of code)`)
    .join(", ");
  const leftNames = new Set(leftTop.map((language) => language.name));
  const rightNames = new Set(rightTop.map((language) => language.name));
  const shared = [...leftNames].filter((name) => rightNames.has(name));
  const leftOnly = [...leftNames].filter((name) => !rightNames.has(name));
  const rightOnly = [...rightNames].filter((name) => !leftNames.has(name));
  const clauses = [];
  if (shared.length) clauses.push(`${shared.join(", ")} ${shared.length > 1 ? "appear" : "appears"} in both top language lists`);
  if (leftOnly.length) clauses.push(`${leftOnly.join(", ")} ${leftOnly.length > 1 ? "appear" : "appears"} only in ${left.repoFullName}'s top languages`);
  if (rightOnly.length) clauses.push(`${rightOnly.join(", ")} ${rightOnly.length > 1 ? "appear" : "appears"} only in ${right.repoFullName}'s top languages`);
  const difference = clauses.length ? `${clauses.join("; ")}.` : "No language ranks in the top five of both repositories.";
  return `Top languages in ${left.repoFullName}: ${format(left, leftTop)}. Top languages in ${right.repoFullName}: ${format(right, rightTop)}. ${difference}`;
}

function topLanguages(report, count) {
  return [...report.languages].sort((a, b) => b.stats.code - a.stats.code).slice(0, count);
}

function compareMethodologyText(left, right, leftDate, rightDate) {
  return `Methodology: both counts come from cached OctoCounts reports generated with ${engineName(left, right)}. ${left.repoFullName} was counted at ref ${left.refName} (commit ${left.commitSha.slice(0, 12)}) on ${leftDate}; ${right.repoFullName} was counted at ref ${right.refName} (commit ${right.commitSha.slice(0, 12)}) on ${rightDate}. See the counting methodology for ignored directories and analysis options.`;
}

function compareJsonLd(model) {
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Dataset",
        "@id": `${model.canonical}#dataset`,
        name: `${model.name} source line count comparison`,
        description: model.description,
        url: model.canonical,
        license: "https://creativecommons.org/licenses/by/4.0/",
        dateModified: isoMilliseconds(model.updatedAt),
        isAccessibleForFree: true,
        measurementTechnique: model.policyText,
        keywords: ["source lines of code", "SLOC comparison", model.name, model.left.repoFullName, model.right.repoFullName],
        variableMeasured: ["files", "lines", "code", "comments", "blanks", "languages"],
        // Same merge rule as the report pages' Dataset: inline for standalone
        // validity, keyed to the homepage Organization @id with its sameAs (H4).
        creator: {
          "@type": "Organization",
          "@id": ORGANIZATION_ID,
          name: "OctoCounts",
          url: "https://octocounts.com/",
          logo: ORGANIZATION_LOGO,
          sameAs: ORGANIZATION_SAME_AS,
        },
        isBasedOn: [model.left.snapshotUrl || model.left.canonicalUrl, model.right.snapshotUrl || model.right.canonicalUrl],
      },
      {
        "@type": "WebPage",
        "@id": `${model.canonical}#webpage`,
        url: model.canonical,
        name: compareTitle(model.name),
        description: model.description,
        inLanguage: "en",
        publisher: { "@id": ORGANIZATION_ID },
        ...(model.updatedAt ? { dateModified: isoMilliseconds(model.updatedAt) } : {}),
        isPartOf: { "@id": "https://octocounts.com/#website" },
        breadcrumb: { "@id": `${model.canonical}#breadcrumbs` },
        mainEntity: { "@id": `${model.canonical}#dataset` },
        // The editorial notes record when they were checked, not who checked them.
        ...(model.editorial?.verifiedAt ? { lastReviewed: model.editorial.verifiedAt } : {}),
      },
      {
        "@type": "BreadcrumbList",
        "@id": `${model.canonical}#breadcrumbs`,
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "OctoCounts", item: "https://octocounts.com/" },
          { "@type": "ListItem", position: 2, name: "Compare", item: "https://octocounts.com/compare" },
          { "@type": "ListItem", position: 3, name: model.name, item: model.canonical },
        ],
      },
    ],
  };
}

function injectCompareFallback(index, entry) {
  const fullNames = `${entry.left.owner}/${entry.left.repo} and ${entry.right.owner}/${entry.right.repo}`;
  return injectHeadAndNoscript(index, {
    title: compareTitle(entry.name),
    description: `Source line count comparison of ${fullNames}. Analyze these public GitHub repositories with OctoCounts.`,
    canonical: `https://octocounts.com/compare/${entry.slug}`,
    robots: "noindex,follow,max-image-preview:large",
    ogImage: "https://octocounts.com/og-image.jpg",
    jsonLd: null,
    extraHead: `<script type="application/json" id="octocounts-compare-data">${escapeScriptJson(compareFallbackViewModel(entry, "missing"))}</script>`,
    bodyContent: `<section><h1>${escapeHtml(entry.name)}: source lines of code compared</h1><p>A cached OctoCounts report is not available for both repositories yet, so this comparison cannot be rendered. Open this page with JavaScript enabled to run the analyses, then revisit this page.</p></section>`,
  });
}

/// /languages and /languages/:slug. The hub lists every language that has
/// a leaderboard; a leaderboard ranks the largest repositories whose primary
/// programming language is that language. The model comes from
/// language-pages.js and rides into the client page as JSON.
async function languagePageResponse(context, slug, options = {}) {
  const path = slug === null ? LANGUAGES_PATH : `${LANGUAGES_PATH}/${slug}`;
  const fallbackTitle = slug === null ? LANGUAGE_HUB_TITLE : "Language leaderboard | OctoCounts";
  const indexPromise = options.markdown ? null : indexHtml(context);
  const index = await fetchLanguageIndex(context);
  // An empty index is no hub: a page with no rows answers 404 below.
  if (!index || (slug === null && !index.languages.length)) {
    if (index && slug === null) return languageNotFoundResponse(context, slug, options);
    return collectionUnavailableResponse(context, path, fallbackTitle, options);
  }
  let model;
  if (slug === null) {
    model = languageHubModel(index);
  } else {
    const summary = LANGUAGE_SLUG_PATTERN.test(slug) ? index.languages.find((entry) => entry.slug === slug) : null;
    if (!summary) return languageNotFoundResponse(context, slug, options);
    const page = await fetchLanguagePage(context, slug, summary, index.leaderboardSize);
    // The cached index can still list a language whose board is already gone.
    if (page === "missing") return languageNotFoundResponse(context, slug, options);
    if (!page) return collectionUnavailableResponse(context, path, fallbackTitle, options);
    model = languageLeaderboardModel(page, index);
  }
  if (options.markdown) return markdownResponse(languagePageMarkdown(model), "public, s-maxage=3600, stale-while-revalidate=86400", options);
  const html = injectHeadAndNoscript(await indexPromise, {
    title: model.title,
    description: model.description,
    canonical: `https://octocounts.com${path}`,
    robots: "index,follow,max-image-preview:large,max-snippet:-1",
    ogImage: model.kind === "leaderboard" ? `${apiBase(context)}/og/language/${encodeURIComponent(model.slug)}` : "https://octocounts.com/og-image.jpg",
    ogImageAlt: model.kind === "leaderboard" ? languageOgImageAlt(model) : undefined,
    jsonLd: languagePageJsonLd(model),
    mdAlternate: `https://octocounts.com${path}.md`,
    extraHead: `<script type="application/json" id="octocounts-language-data">${escapeScriptJson(model)}</script>`,
    bodyContent: languagePageHtml(model),
  });
  return withContentDate(htmlResponse(html, "public, s-maxage=3600, stale-while-revalidate=86400"), model.dataAsOf, LANGUAGE_CONTENT_LASTMOD);
}

async function fetchLanguagePage(context, slug, summary, leaderboardSize) {
  try {
    const response = await fetch(`${apiBase(context)}/api/seo/language/${encodeURIComponent(slug)}`, {
      headers: { accept: "application/json" }, signal: AbortSignal.timeout(SEO_REPORT_TIMEOUT_MS),
    });
    if (response.status === 404) {
      response.body?.cancel?.().catch(() => {});
      return "missing";
    }
    if (!response.ok) {
      response.body?.cancel?.().catch(() => {});
      return null;
    }
    const page = await response.json();
    // The page must agree with the index entry it was looked up through, and
    // every row must be a report this site can actually serve. The repository
    // counts may differ: index and board are cached independently.
    if (!page || page.slug !== slug || page.language !== summary.language
      || !Number.isSafeInteger(page.repositories) || page.repositories <= 0
      || !Array.isArray(page.reports) || !page.reports.length || page.reports.length > leaderboardSize) return null;
    for (const report of page.reports) {
      if (!report || typeof report.repoFullName !== "string" || typeof report.publicPath !== "string"
        || typeof report.canonicalUrl !== "string" || report.canonicalUrl !== `https://octocounts.com${report.publicPath}`
        || !REPORT_SITEMAP_LOC_PATTERN.test(report.canonicalUrl)
        || !["code", "lines", "files"].every(key => Number.isSafeInteger(report.total?.[key]) && report.total[key] >= 0)
        || !Number.isSafeInteger(report.languageCode) || report.languageCode < 0
        || !Number.isFinite(report.languageShare) || report.languageShare < 0 || report.languageShare > 100
        || typeof report.generatedAt !== "string" || !Number.isFinite(Date.parse(report.generatedAt))) return null;
    }
    return page;
  } catch {
    return null;
  }
}

/// A real 404 for a language without a leaderboard: a soft 200 would put a
/// page with no content into the index.
async function languageNotFoundResponse(context, slug, options = {}) {
  const path = slug === null ? LANGUAGES_PATH : `${LANGUAGES_PATH}/${slug}`;
  const plainMessage = slug === null
    ? "No language has enough measured repositories for a leaderboard yet."
    : `OctoCounts has no ${slug} leaderboard.`;
  if (options.markdown) return notFoundResponse(`# Language leaderboard not found\n\n${plainMessage} Browse https://octocounts.com/languages.\n`, true);
  const message = slug === null
    ? "No language has enough measured repositories for a leaderboard yet."
    : `OctoCounts has no ${escapeHtml(slug)} leaderboard.`;
  return htmlResponse(injectHeadAndNoscript(await indexHtml(context), {
    title: "Language leaderboard not found | OctoCounts",
    description: "This language has no OctoCounts leaderboard. Browse the languages that have one.",
    canonical: `https://octocounts.com${path}`,
    robots: "noindex,follow,max-image-preview:large",
    ogImage: "https://octocounts.com/og-image.jpg",
    jsonLd: null,
    bodyContent: `<section><h1>Language leaderboard not found</h1><p>${message} <a href="${LANGUAGES_PATH}">Browse the languages that have one</a>.</p></section>`,
  }), "public, max-age=60", { status: 404 });
}

function languageTableHtml(model) {
  if (!model.rows.length) return "";
  return `<table class="language-table">${model.caption ? `<caption>${escapeHtml(model.caption)}</caption>` : ""}<thead><tr>${model.columns.map(column => `<th>${escapeHtml(column)}</th>`).join("")}</tr></thead><tbody>${model.rows
    .map(row => `<tr>${row.map(cell => `<td>${cell.href ? `<a href="${escapeAttr(cell.href)}">${escapeHtml(cell.text)}</a>` : escapeHtml(cell.text)}</td>`).join("")}</tr>`)
    .join("")}</tbody></table>`;
}

function languagePageHtml(model) {
  const faqTitle = model.kind === "hub" ? "Language leaderboards FAQ" : `${model.language} leaderboard FAQ`;
  const related = `<nav aria-label="Related OctoCounts pages"><ul>${model.relatedLinks
    .map(link => `<li><a href="${escapeAttr(link.href)}">${escapeHtml(link.label)}</a></li>`)
    .join("")}</ul></nav>`;
  // Visible breadcrumb mirroring languagePageJsonLd's BreadcrumbList: home,
  // the languages hub, then this leaderboard (hub pages stop one level up).
  // The curated comparisons of this language, where the registry has some.
  const comparisons = model.comparisons?.length
    ? `<section><h2>Curated comparisons in ${escapeHtml(model.language)}</h2><ul>${model.comparisons
      .map(entry => `<li><a href="/compare/${escapeAttr(entry.slug)}">${escapeHtml(entry.name)}: lines of code compared</a></li>`)
      .join("")}</ul></section>`
    : "";
  return `<section>${ssrBreadcrumbNav(model.kind === "hub"
    ? [{ name: "OctoCounts", href: "/" }, { name: "Languages" }]
    : [{ name: "OctoCounts", href: "/" }, { name: "Languages", href: LANGUAGES_PATH }, { name: model.language }])}<h1>${escapeHtml(model.heading)}</h1><p>${escapeHtml(model.intro)}</p>${model.sibling ? `<p>${escapeHtml(model.sibling.text)}${model.sibling.link ? ` <a href="${escapeAttr(model.sibling.link.href)}">${escapeHtml(model.sibling.link.label)}</a>.` : ""}</p>` : ""}${languageTableHtml(model)}<p>${escapeHtml(model.afterTable)}</p><h2>${escapeHtml(faqTitle)}</h2>${model.faq
    .map(item => `<h3>${escapeHtml(item.question)}</h3>${answerHtml(item.answer)}`)
    .join("")}${comparisons}${related}</section>`;
}

function languagePageMarkdown(model) {
  const table = model.rows.length
    ? `| ${model.columns.join(" | ")} |\n| ${model.columns.map(() => "---").join(" | ")} |\n${model.rows
      .map(row => `| ${row.map(cell => (cell.href ? `[${cell.text}](${cell.href.startsWith("/") ? `https://octocounts.com${cell.href}` : cell.href})` : cell.text)).join(" | ")} |`)
      .join("\n")}\n`
    : "";
  return `# ${model.heading}

${model.intro}
${model.sibling ? `\n${model.sibling.text}${model.sibling.link ? ` [${model.sibling.link.label}](https://octocounts.com${model.sibling.link.href}).` : ""}\n` : ""}
${model.caption ? `${model.caption}:\n\n` : ""}${table}
${model.afterTable}

## FAQ

${model.faq.map(item => `### ${item.question}\n\n${item.answer}`).join("\n\n")}

${model.comparisons?.length ? `## Curated comparisons in ${model.language}\n\n${model.comparisons.map(entry => `- [${entry.name}: lines of code compared](https://octocounts.com/compare/${entry.slug})`).join("\n")}\n\n` : ""}## Related OctoCounts pages

${model.relatedLinks.map(link => `- [${link.label}](${link.href.startsWith("/") ? `https://octocounts.com${link.href}` : link.href})`).join("\n")}
`;
}

// Sitemap layout: /sitemap.xml is a sitemap index over child files so the
// programmatic /github/* report pages cannot bury the core pages and the
// curated comparisons in one long URL list. Search engines report and crawl
// each child independently, which keeps crawl budget on the pages that need
// it and lets Search Console show each group on its own. Report pages are
// split by tier and chunked, because that set keeps growing.
const REPORTS_SITEMAP_PAGE_SIZE = 10_000;

function sitemapCacheHeaders() {
  return {
    "content-type": "application/xml; charset=utf-8",
    "cache-control": "public, s-maxage=3600, stale-while-revalidate=86400",
    ...securityHeaders(),
  };
}

function urlsetResponse(entries) {
  const localized = entries.some((entry) => entry.alternates?.length);
  const urls = entries
    .map(
      (entry) => `  <url>
    <loc>${escapeXml(entry.loc)}</loc>
${(entry.alternates || []).map((alternate) => `    <xhtml:link rel="alternate" hreflang="${escapeAttr(alternate.hreflang)}" href="${escapeAttr(alternate.href)}" />\n`).join("")}${entry.lastmod ? `    <lastmod>${escapeXml(entry.lastmod)}</lastmod>\n` : ""}  </url>`
    )
    .join("\n");
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${localized ? ` xmlns:xhtml="http://www.w3.org/1999/xhtml"` : ""}>\n${urls}\n</urlset>\n`, {
    headers: sitemapCacheHeaders(),
  });
}

const compareInventoryRepoList = [...new Set(COMPARE_REGISTRY.flatMap(({ left, right }) =>
  [left, right].map(({ owner, repo }) => `${owner}/${repo}`)))];
const compareInventoryRepoSet = new Set(compareInventoryRepoList.map((slug) => slug.toLowerCase()));
const compareInventoryRepos = compareInventoryRepoList.join(",");

/// One bounded view of the report inventory. The API answers three shapes
/// and this function returns one:
/// - view=rotating → { locs }
/// - view=page    → { entries }
/// - view=index   → { entries (the requested repositories), shards }
/// where every shard is { file, tier, page, lastmod }. `tier` is "core",
/// "tail" or null for the flat files an older API still serves.
async function fetchSitemapView(context, params) {
  try {
    const response = await fetch(`${apiBase(context)}/api/seo/sitemap?${new URLSearchParams(params)}`, {
      headers: { accept: "application/json" }, signal: AbortSignal.timeout(SEO_REPORT_TIMEOUT_MS),
    });
    if (!response.ok) {
      response.body?.cancel?.().catch(() => {});
      return null;
    }
    const payload = await response.json();
    // The oldest API nodes ignore query parameters and return the complete
    // array. They carry no star counts, so every report is long tail there.
    if (Array.isArray(payload)) {
      const entries = filterReportSitemapEntries(payload);
      if (params.view === "rotating") return { locs: rotatingReportLocs(entries, Number(params.day)) };
      if (params.view === "page") {
        const page = Number(params.page);
        return { entries: params.tier === "core" ? [] : entries.slice((page - 1) * REPORTS_SITEMAP_PAGE_SIZE, page * REPORTS_SITEMAP_PAGE_SIZE) };
      }
      const shards = [];
      for (let i = 0; i < entries.length; i += REPORTS_SITEMAP_PAGE_SIZE) {
        shards.push({ file: `sitemap-reports-${shards.length + 1}`, tier: null, page: shards.length + 1, lastmod: maxLastmod(entries.slice(i, i + REPORTS_SITEMAP_PAGE_SIZE)) });
      }
      return { entries, shards };
    }
    if (!Array.isArray(payload?.entries)) return null;
    const entries = filterReportSitemapEntries(payload.entries);
    if (params.view === "rotating") return { locs: entries.map(entry => entry.loc) };
    if (params.view === "page") return { entries };
    const shards = normalizeSitemapShards(payload.shards);
    return shards ? { entries, shards } : null;
  } catch {
    return null;
  }
}

/// Shards as the API describes them: objects since the tier split, bare
/// dates before it. Null when the shape is neither, so the caller answers
/// 503 rather than publishing an index that hides report pages.
function normalizeSitemapShards(shards) {
  if (!Array.isArray(shards) || shards.length === 0) return null;
  if (shards.every(date => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date))) {
    return shards.map((lastmod, index) => ({ file: `sitemap-reports-${index + 1}`, tier: null, page: index + 1, lastmod }));
  }
  if (!shards.every(shard => shard && ["core", "tail"].includes(shard.tier)
    && Number.isSafeInteger(shard.page) && shard.page > 0
    && typeof shard.lastmod === "string" && /^\d{4}-\d{2}-\d{2}$/.test(shard.lastmod))) return null;
  return shards.map(shard => ({ file: `sitemap-reports-${shard.tier}-${shard.page}`, tier: shard.tier, page: shard.page, lastmod: shard.lastmod }));
}

const LANGUAGE_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/// The languages that have a leaderboard, validated, or null. Shared by the
/// language pages and the language sitemap. A bad envelope fails closed, but a
/// bad or duplicate entry is only dropped: one bad row once took down every
/// language page. Null when entries exist and none is valid.
function validLanguageIndex(index) {
  if (!index || !Array.isArray(index.languages) || !Number.isSafeInteger(index.minRepositories) || index.minRepositories < 1
    || !Number.isSafeInteger(index.leaderboardSize) || index.leaderboardSize < 1 || index.languages.length > 500) return null;
  const seen = new Set();
  const languages = index.languages.filter((entry) => {
    if (!entry || typeof entry.language !== "string" || !entry.language || entry.language.length > 60
      || typeof entry.slug !== "string" || !LANGUAGE_SLUG_PATTERN.test(entry.slug) || seen.has(entry.slug)
      || !Number.isSafeInteger(entry.repositories) || entry.repositories < 1
      || !Number.isSafeInteger(entry.code) || entry.code < 0 || !Number.isSafeInteger(entry.lines) || entry.lines < 0) return false;
    seen.add(entry.slug);
    return true;
  });
  if (index.languages.length && !languages.length) return null;
  return { ...index, languages };
}

/// One /api/seo/languages fetch per isolate per 15 minutes: the set of
/// languages changes only as reports arrive, and both the language pages and
/// the language sitemap read it on every request.
async function fetchLanguageIndex(context) {
  const scratch = envScratchMap(context.env);
  const cached = scratch.get("languages:index");
  if (cached && Date.now() - cached.at < LANGUAGE_INDEX_TTL_MS) return cached.index;
  try {
    const response = await fetch(`${apiBase(context)}/api/seo/languages`, {
      headers: { accept: "application/json" }, signal: AbortSignal.timeout(SEO_REPORT_TIMEOUT_MS),
    });
    if (!response.ok) {
      response.body?.cancel?.().catch(() => {});
      return null;
    }
    const index = validLanguageIndex(await response.json());
    if (index) scratch.set("languages:index", { at: Date.now(), index });
    return index;
  } catch {
    return null;
  }
}

function cachedLanguageSlugs(context) {
  const cached = envScratchMap(context.env).get("languages:index");
  if (!cached || Date.now() - cached.at >= LANGUAGE_INDEX_TTL_MS) return undefined;
  return new Set(cached.index.languages.map((entry) => entry.slug));
}

const LANGUAGE_INDEX_TTL_MS = 15 * 60_000;

function sitemapUnavailableResponse() {
  return new Response("Sitemap temporarily unavailable\n", {
    status: 503,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "retry-after": "60", ...securityHeaders() },
  });
}

/// Quality gate on the /api/seo/sitemap payload (SEO audit H2). Each entry
/// carries exactly {loc, lastmod} today — no measured totals, no canonical
/// owner/repo casing marker — so only what those two fields can prove is
/// filtered here:
/// - loc must be the canonical report shape this function itself serves,
///   https://octocounts.com/github/:owner/:repo (percent-encoded segments
///   allowed): anything else (another provider's path, a ref URL, a malformed
///   string) is a URL the edge would redirect or 404, not a sitemap entry.
/// - locs that duplicate another entry case-insensitively collapse to the
///   first occurrence: the store keys owner/repo case-sensitively, so one
///   repository analyzed under two casings ships two rows while at most one
///   casing is canonical (the other 308s at report time).
/// - entries that provably measured nothing ("0 code lines across 0 files")
/// or measured fewer files than MIN_INDEXABLE_REPORT_FILES are dropped, but
/// only when the payload actually carries totals: the check
/// reads the total shapes the other SEO endpoints already use (nested
/// total.{files,lines,code} like /api/seo/report, or flat camelCase
/// totalFiles/totalLines/totalCode like /api/seo/related), so the moment the
/// backend adds any of them to the sitemap rows, empty analyses stop being
/// published without another edge change.
/// What this gate CANNOT do, and the backend must: detect a renamed or
/// re-cased repository whose stored owner/repo no longer matches GitHub's
/// live canonical name (e.g. the OctoPoint -> OctoCounts rename entry that
/// 308s). Nothing in {loc, lastmod} reveals that; it needs a store-side
/// canonicalization or a live-name check before the rows are returned.
const REPORT_SITEMAP_LOC_PATTERN = /^https:\/\/octocounts\.com\/github\/[A-Za-z0-9_.~-]+(?:%[0-9A-Fa-f]{2})*\/[A-Za-z0-9_.~-]+(?:%[0-9A-Fa-f]{2})*$/;

// Analyses measuring fewer than this many files are near-zero-value URLs
// (typo owners, markdown-only placeholder repos): Google crawls them and
// drops them ("Crawled - currently not indexed"), spending report-page crawl
// budget on pages that will never rank. Below the floor the sitemap drops
// the entry and the report page itself answers 404, so the URL leaves the
// index instead of sitting in it as thin content. The analysis itself stays
// reachable through the web app, and the floor is deliberately conservative:
// real two-file gists are rare, and a repo that grows past the floor is
// re-listed on its next analysis.

function filterReportSitemapEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const seenLocs = new Set();
  const kept = [];
  for (const entry of entries) {
    if (typeof entry?.loc !== "string" || !REPORT_SITEMAP_LOC_PATTERN.test(entry.loc)) continue;
    const dedupeKey = entry.loc.toLowerCase();
    if (seenLocs.has(dedupeKey)) continue;
    seenLocs.add(dedupeKey);
    if (!sitemapEntryMeasuredAnything(entry)) continue;
    const dataLastmod = entry.dataLastmod || entry.lastmod || undefined;
    kept.push({ ...entry, dataLastmod, lastmod: dataLastmod ?? REPORT_CONTENT_LASTMOD });
  }
  return kept;
}

/// Per-slug lastmod for curated comparisons: the newer of the two reports'
/// data dates and the comparison template date, the same day the page's
/// visible updatedAt names. A slug with a side missing from the report
/// inventory gets no date rather than an invented one.
function compareLastmods(reportEntries) {
  const dates = new Map(reportEntries.map((entry) => [entry.loc.toLowerCase(), entry.dataLastmod ?? entry.lastmod]));
  const side = (target) => dates.get(`https://octocounts.com/github/${target.owner}/${target.repo}`.toLowerCase());
  return new Map(COMPARE_REGISTRY.map((entry) => {
    const [left, right] = [side(entry.left), side(entry.right)];
    return [entry.slug, typeof left === "string" && typeof right === "string" ? [left, right, COMPARE_CONTENT_LASTMOD].sort().at(-1) : undefined];
  }));
}

/// True unless the entry's own totals prove it is not worth indexing: an
/// analysis that measured nothing at all (every total zero), or one whose
/// file count sits below the indexable floor. An entry with no totals at all
/// stays: absence of data is not proof of an empty analysis.
function sitemapEntryMeasuredAnything(entry) {
  const files = entry.total?.files ?? entry.totalFiles;
  if (typeof files === "number" && files < MIN_INDEXABLE_REPORT_FILES) return false;
  const totals = [
    entry.total?.files,
    entry.total?.lines,
    entry.total?.code,
    entry.totalFiles,
    entry.totalLines,
    entry.totalCode,
  ].filter((value) => typeof value === "number");
  return totals.length === 0 || totals.some((value) => value > 0);
}

/// Greatest W3C date among entry lastmods, or null when none carries one.
/// All lastmod values on this site are YYYY-MM-DD, so lexicographic order is
/// chronological order.
function maxLastmod(entries) {
  let max = null;
  for (const entry of entries) {
    if (typeof entry?.lastmod === "string" && entry.lastmod > (max ?? "")) max = entry.lastmod;
  }
  return max;
}

function staticSitemapEntries(snapshot) {
  return STATIC_SITEMAP_ENTRIES.map((entry) => {
    const localized = staticLanguageAlternates(entry.loc);
    if (entry.loc.endsWith("/trending")) return { ...entry, lastmod: snapshot?.date, alternates: localized };
    if (LIVE_COLLECTION_PATHS.has(new URL(entry.loc).pathname)) return { loc: entry.loc, alternates: localized };
    return { ...entry, alternates: localized };
  });
}

function staticLanguageAlternates(loc) {
  const pairs = new Map([
    ["https://octocounts.com/", "https://octocounts.com/zh"],
    // Reciprocity: the zh homepage's own sitemap entry must also carry the
    // en/x-default back-links, or the pair is one-directional.
    ["https://octocounts.com/zh", "https://octocounts.com/"],
    ...[...ZH_DOC_PAGES].flatMap((slug) => [
      [`https://octocounts.com/docs/${slug}`, `https://octocounts.com/zh/docs/${slug}`],
      [`https://octocounts.com/zh/docs/${slug}`, `https://octocounts.com/docs/${slug}`],
    ]),
    ...[...ZH_ROOT_PAGES].flatMap((page) => [
      [`https://octocounts.com/${page}`, `https://octocounts.com/zh/${page}`],
      [`https://octocounts.com/zh/${page}`, `https://octocounts.com/${page}`],
    ]),
  ]);
  const chinese = pairs.get(loc);
  if (!chinese) return undefined;
  const english = loc === "https://octocounts.com/zh" || loc.startsWith("https://octocounts.com/zh/") ? chinese : loc;
  const chineseUrl = english === loc ? chinese : loc;
  return [
    { hreflang: "en", href: english },
    { hreflang: "zh-Hans", href: chineseUrl },
    { hreflang: "x-default", href: english },
  ];
}

async function sitemapIndexResponse(context) {
  // Only the report-page count is unknown up front (compare is a single file
  // and the static list is compiled in), so skip the compare-existence scan
  // here: the index is the hottest sitemap request crawlers make.
  const [view, languages, snapshot] = await Promise.all([
    fetchSitemapView(context, { view: "index", repos: compareInventoryRepos }),
    // null means the list could not be read, not that there is none.
    fetchLanguageIndex(context).catch(() => null),
    trendingSnapshot(context),
  ]);
  if (!view) return sitemapUnavailableResponse();
  // Include a child's freshest lastmod only when its underlying dates are known.
  const staticLastmod = maxLastmod(staticSitemapEntries(snapshot));
  const coreShards = view.shards.filter((shard) => shard.tier !== "tail" && !String(shard.file || "").startsWith("sitemap-reports-tail-"));
  const children = [
    { loc: "https://octocounts.com/sitemap-static.xml", lastmod: snapshot ? staticLastmod : undefined },
    { loc: "https://octocounts.com/sitemap-compare.xml", lastmod: maxLastmod([...compareLastmods(view.entries).values()].map((lastmod) => ({ lastmod }))) },
    // An unread list keeps the child, undated: this response is shared-cached, and
    // the child answers its own retryable 503 during an outage.
    ...(languages && !languages.languages.length
      ? []
      : [{ loc: "https://octocounts.com/sitemap-languages.xml", lastmod: languages ? maxLastmod(languageSitemapEntries(languages)) : undefined }]),
    ...coreShards.map((shard) => ({
      loc: `https://octocounts.com/${shard.file}.xml`,
      lastmod: shard.lastmod > REPORT_CONTENT_LASTMOD ? shard.lastmod : REPORT_CONTENT_LASTMOD,
    })),
  ];
  const sitemaps = children
    .map(
      (child) => `  <sitemap>\n    <loc>${escapeXml(child.loc)}</loc>\n${child.lastmod ? `    <lastmod>${escapeXml(child.lastmod)}</lastmod>\n` : ""}  </sitemap>`
    )
    .join("\n");
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${sitemaps}\n</sitemapindex>\n`,
    { headers: sitemapCacheHeaders() }
  );
}

async function staticSitemapResponse(context) {
  const snapshot = await trendingSnapshot(context);
  return urlsetResponse(staticSitemapEntries(snapshot));
}

async function compareSitemapResponse(context) {
  const [entries, view] = await Promise.all([indexableCompareEntries(context), fetchSitemapView(context, { view: "index", repos: compareInventoryRepos })]);
  if (entries === null) return sitemapUnavailableResponse();
  // Dates are optional: without the report inventory the URLs still list.
  const lastmods = view ? compareLastmods(view.entries) : new Map();
  return urlsetResponse(entries.map((entry) => ({ loc: entry.loc, lastmod: lastmods.get(entry.slug) })));
}

/// An out-of-range or empty reports chunk used to answer 200 with an empty
/// <urlset> — a dead artifact Search Console indexed as a valid-but-empty
/// sitemap (and which nothing referenced). 404 instead: the sitemap index
/// only ever lists non-empty pages, so an empty page is a URL that should
/// not exist.
function sitemapNotFoundResponse() {
  return new Response("Not found\n", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=300",
      "x-robots-tag": "noindex, follow",
      ...securityHeaders(),
    },
  });
}

async function reportsSitemapResponse(context, { tier = null, page }) {
  if (!Number.isSafeInteger(page) || page < 1) return sitemapNotFoundResponse();
  if (tier === "tail") return sitemapNotFoundResponse();
  const params = { view: "page", page };
  // The legacy flat files carry no tier: an API that predates the split
  // answers them as before, and a tiered API answers them from the full list.
  if (tier) params.tier = tier;
  const view = await fetchSitemapView(context, params);
  if (!view) return sitemapUnavailableResponse();
  return view.entries.length ? urlsetResponse(view.entries) : sitemapNotFoundResponse();
}

/// lastmod is the newest report on that board; a backend that does not send it
/// gets none, never a site-wide date. The sitemap index takes the newest.
function languageSitemapEntries(index) {
  return index.languages.map((entry) => ({
    loc: `https://octocounts.com/languages/${entry.slug}`,
    lastmod: Number.isFinite(Date.parse(entry.lastReportAt)) ? new Date(entry.lastReportAt).toISOString().slice(0, 10) : undefined,
  }));
}

/// `/sitemap-languages.xml`: the language hub and one URL per leaderboard.
async function languagesSitemapResponse(context) {
  const index = await fetchLanguageIndex(context);
  if (!index) return sitemapUnavailableResponse();
  // Without a leaderboard there is no hub page either (it answers 404).
  if (!index.languages.length) return sitemapNotFoundResponse();
  const entries = languageSitemapEntries(index);
  return urlsetResponse([{ loc: "https://octocounts.com/languages", lastmod: maxLastmod(entries) }, ...entries]);
}

const trendingSnapshotCache = new WeakMap();

async function trendingSnapshot(context) {
  const assets = context.env.ASSETS;
  if (trendingSnapshotCache.has(assets)) return trendingSnapshotCache.get(assets);
  const url = new URL(context.request.url);
  url.pathname = "/github-trending.json";
  url.search = "";
  const response = await assets.fetch(new Request(url.toString(), { method: "GET", signal: AbortSignal.timeout(SEO_REPORT_TIMEOUT_MS) })).catch(() => null);
  if (!response?.ok) return null;
  const snapshot = await response.json().catch(() => null);
  const validated = validateTrendingSnapshot(snapshot);
  if (validated) trendingSnapshotCache.set(assets, validated);
  return validated;
}

// The SPA shell is immutable for a deployment, so memoize its text per
// ASSETS binding (WeakMap: each isolate has one binding; each test context
// has its own, so memoization never leaks between test fixtures).
const indexHtmlCache = new WeakMap();

async function indexHtml(context) {
  const assets = context.env.ASSETS;
  let html = indexHtmlCache.get(assets);
  if (html === undefined) {
    const url = new URL(context.request.url);
    url.pathname = "/";
    url.search = "";
    // Page validators and HEAD requests must not turn the internal template fetch into an empty body.
    const response = await assets.fetch(new Request(url.toString(), { method: "GET" }));
    html = await response.text();
    indexHtmlCache.set(assets, html);
  }
  return html;
}

function apiBase(context) {
  return (context.env.SEO_API_BASE || API_BASE).replace(/\/+$/, "");
}

function listPageMeta(kind) {
  // Head copy comes from the shared explore-meta module so the edge SSR and
  // the client's SPA navigation metadata stay one string set.
  const kindKey = kind === "monoliths" ? "monoliths" : kind === "recent" ? "recent" : "popular";
  const meta = EXPLORE_COLLECTION_META[kindKey];
  const breadcrumbLabel = EXPLORE_BREADCRUMB_LABELS[kindKey];
  if (kind === "recent") {
    return {
      title: meta.title,
      description: meta.description,
      canonical: meta.canonical,
      breadcrumbLabel,
    };
  }
  if (kind === "monoliths") {
    return {
      // Exactly 60 chars with the suffix (SEO audit H5): the old 76-char
      // title spelled out "largest GitHub repositories by lines of code";
      // "largest repositories by SLOC" keeps the ranking keyword and the
      // site's core term without SERP truncation.
      title: meta.title,
      description: meta.description,
      canonical: meta.canonical,
      breadcrumbLabel,
    };
  }
  return {
    title: meta.title,
    // /popular ranks by GitHub stars at each repository's last analysis.
    // Access counts let a few repeatedly opened personal repositories hold
    // the top of the page; stars track what the wider public knows.
    description: meta.description,
    canonical: meta.canonical,
    breadcrumbLabel,
  };
}

function injectReport(index, report, apiBaseUrl, relatedReports = [], knownLanguageSlugs) {
  const rows = report.languages
    .map(
      (language) => `<tr><td>${escapeHtml(language.name)}</td><td>${formatNumber(language.stats.files)}</td><td>${formatNumber(language.stats.lines)}</td><td>${formatNumber(language.stats.code)}</td><td>${formatNumber(language.stats.comments)}</td><td>${formatNumber(language.stats.blanks)}</td></tr>`
    )
    .join("");
  const faq = reportFaq(report);
  const faqHtml = `<section><h2>Report FAQ</h2>${faq
    .map((item) => `<h3>${escapeHtml(item.question)}</h3>${answerHtml(item.answer)}`)
    .join("")}</section>`;
  // Contextual links out of every report page: crawlers get a path from any
  // long-tail /github/* URL into the curated compare corpus (and vice versa),
  // led by the comparisons this repository itself appears in.
  const relatedCompare = relatedComparisons(report.repoFullName);
  const primary = primaryLanguage(report.languages, report.total?.code);
  const leaderboardPath = primary ? languageLeaderboardPath(primary.name, knownLanguageSlugs) : null;
  const leaderboardHtml = leaderboardPath && primary
    ? `<li><a href="${leaderboardPath}">Largest ${escapeHtml(primary.name)} repositories by lines of code</a></li>`
    : "";
  const relatedCompareHtml = relatedCompare.length
    ? `<li>${relatedCompare
        .map((entry) => `<a href="/compare/${entry.slug}">${escapeHtml(entry.name)}</a>`)
        .join(" · ")}</li>`
    : "";
  // Per-repo CTAs (SEO audit H8): a reader landing on a report already has
  // the repo name in mind, so the badge builder and the diff tool are linked
  // with that context — same li style as the rest of the nav, repo name
  // escaped like every other payload-derived string on the page.
  const repoBadgesCta = `<li><a href="https://octocounts.com/badges">Get README badges for ${escapeHtml(report.repoFullName)}</a></li>`;
  const repoDiffCta = `<li><a href="https://octocounts.com/diff">Diff ${escapeHtml(report.repoFullName)} between refs</a></li>`;
  const internalLinks = `<nav aria-label="Related OctoCounts pages"><ul>
    <li><a href="/recent">Recently analyzed repositories</a></li>
    <li><a href="/popular">Popular SLOC reports</a></li>
    <li><a href="/trending">Trending GitHub repositories</a></li>
    <li><a href="/hall-of-monoliths">Hall of Monoliths</a></li>
    <li><a href="/languages">Largest codebases by programming language</a></li>${leaderboardHtml}${relatedCompareHtml}
    ${repoBadgesCta}
    ${repoDiffCta}
    <li><a href="/docs/count-lines-of-code-github">How to count lines of code in a GitHub repository</a></li>
    <li><a href="/docs/github-token-counter">GitHub repository token counter</a></li>
    <li><a href="/docs/codebase-cost-estimator">Codebase cost estimator</a></li>
    <li><a href="/docs/github-sloc-counter">GitHub SLOC counter guide</a></li>
    <li><a href="/docs/methodology">Counting methodology</a></li>
    <li><a href="/docs/glossary">SLOC and code metrics glossary</a></li>
    <li><a href="/research">How test, docs, and generated-file filtering changes SLOC counts</a></li>
    <li><a href="/docs/api">OctoCounts API docs</a></li>
    <li><a href="/docs">All OctoCounts guides</a></li>
  </ul></nav>`;
  // Visible, not just linked from <meta property="og:image">: a crawler that
  // never executes JavaScript otherwise sees a text-only page even though a
  // per-repo chart image already exists at this URL. AI answer engines weigh
  // multi-modal pages more heavily, and the alt text doubles as another
  // self-contained citable summary next to the one in #octocounts-citation.
  const ogImageUrl = report.isSnapshot ? "https://octocounts.com/og-image.jpg" : `${apiBaseUrl}/og/${encodeURIComponent(report.provider)}/${encodeURIComponent(report.owner)}/${encodeURIComponent(report.repo)}`;
  // The OG card sits right under the h1 and is the page's LCP element (a
  // ~39 KB cross-origin PNG, ~1s cold). fetchpriority plus a head preload
  // starts the cross-origin fetch with the first bytes of the document
  // instead of after HTML/CSS parsing discovers the <img>. crossorigin
  // matches the preload: a no-cors <img> cannot reuse a cors preload.
  const ogImageHtml = report.isSnapshot ? "" : `<img src="${escapeAttr(ogImageUrl)}" width="1200" height="630" alt="${escapeAttr(report.citation)}" crossorigin="anonymous" fetchpriority="high" />`;
  // The h1 is the repository (owner/repo): the page's subject and the value
  // the client-side hero renders on /github/ routes — semantically consistent
  // pre- and post-hydration, and never a second "OctoCounts" h1.
  // Visible links to the counted source. The repository used to appear only
  // inside JSON-LD and the embedded JSON, so a reader without JavaScript had
  // no way through to the code these numbers describe.
  const source = reportSourceLinks(report);
  const sourceHtml = source
    ? `<p class="report-source">Source: <a href="${escapeAttr(source.repositoryUrl)}">${escapeHtml(report.repoFullName)} on GitHub</a> &middot; counted commit <a href="${escapeAttr(source.commitUrl)}">${escapeHtml(source.shortSha)}</a></p>`
    : "";
  // Visible breadcrumb mirroring reportJsonLd's BreadcrumbList: home, the
  // primary language's leaderboard (or the recent-reports hub), the repo.
  const breadcrumbParent = primary?.programming && leaderboardPath
    ? { name: `${primary.name} repositories`, href: leaderboardPath }
    : { name: "GitHub reports", href: "/recent" };
  const table = `<section>${ssrBreadcrumbNav([
    { name: "OctoCounts", href: "/" },
    { name: breadcrumbParent.name, href: breadcrumbParent.href },
    { name: report.repoFullName },
  ])}<h1>${escapeHtml(report.repoFullName)} lines of code</h1><p>${escapeHtml(reportCapsuleText(report))}</p>${sourceHtml}${ogImageHtml}${reportInsights(report)}<table><thead><tr><th>Language</th><th>Files</th><th>Lines</th><th>Code</th><th>Comments</th><th>Blanks</th></tr></thead><tbody>${rows}</tbody></table></section>`;
  // Peer links between report pages: every long-tail /github/* URL both
  // receives and hands out crawl paths, so the report corpus is a web instead
  // of a list of dead ends reachable only from /recent and /popular.
  const similarReposHtml = relatedReports.length
    ? `<section><h2>Similar repository reports</h2><p>Other public repositories with an OctoCounts report, ranked by top language and code size similarity:</p><ul>${relatedReports
        .map((item) => `<li><a href="${escapeAttr(item.publicPath)}">${escapeHtml(item.repoFullName)}</a> — ${escapeHtml(item.topLanguage || "mixed")}, ${formatNumber(item.totalCode)} code lines</li>`)
        .join("")}</ul></section>`
    : "";
  // Aligned with the backend's sitemap tiering (CORE_REPORT_INDEX_MIN_STARS):
  // the long tail is a report with no known star count, fewer than 1,000
  // stars, or fewer than 500 counted code lines — except curated-comparison
  // inventory repositories, whose pages anchor the /compare corpus. null
  // stars is tail on purpose: the pre-stars API shape marked everything tail.
  const isLowStarTail = (report.stars == null
      || report.stars < CORE_REPORT_INDEX_MIN_STARS
      || (Number(report.total?.code) || 0) < MIN_INDEXABLE_TAIL_CODE_LINES)
    && !compareInventoryRepoSet.has(String(report.repoFullName || "").toLowerCase());
  const jsonSummary = reportSummaryJson(report, relatedReports, { noindex: Boolean(report.isSnapshot || report.refKind === "commit" || isLowStarTail) });
  const html = injectHeadAndNoscript(index, {
    title: report.title,
    description: report.description,
    canonical: report.canonicalUrl,
    robots: report.isSnapshot || report.refKind === "commit" || isLowStarTail ? "noindex,follow" : "index,follow,max-image-preview:large,max-snippet:-1",
    ogImage: ogImageUrl,
    ogImageAlt: report.isSnapshot ? "OctoCounts" : report.citation,
    jsonLd: reportJsonLd(report, knownLanguageSlugs),
    mdAlternate: `${report.canonicalUrl}${report.isSnapshot ? "&" : "?"}format=md`,
    extraHead: `<script type="application/json" id="octocounts-report-summary">${escapeScriptJson(jsonSummary)}</script>`,
    bodyContent: table + `<section><h2>Counting rules and retention</h2><p>${escapeHtml(reportPolicyText(report))}</p><p>${escapeHtml(REPORT_RETENTION_TEXT)}</p></section>` + reportReproduceHtml(report) + faqHtml + similarReposHtml + internalLinks,
  });
  // The OG card is this page's LCP element. Downloading alongside the shell's
  // ~180 KB of modulepreloaded JavaScript, it painted ~1.9 s into a slow-4G
  // load; without the preloads the scripts follow their entry module and the
  // card paints ~0.6 s sooner. The page above is complete without scripts,
  // so only the client takeover waits for them. The preloaded font is the
  // topbar wordmark's, and this markup has no topbar until React renders one.
  if (report.isSnapshot) return html;
  // The preload sits after <meta charset> and the API preconnect — before the
  // inline stylesheet, so a streamed document discovers the image early — and
  // carries crossorigin="anonymous" to match the <img> (a mismatched cors mode
  // double-fetches). Function replacements only: the URL can contain "$".
  const stripped = html.replace(/<link rel="(?:modulepreload|preload" as="font)"[^>]*>\s*/g, "");
  const ogPreload = `<link rel="preload" as="image" href="${escapeAttr(ogImageUrl)}" crossorigin="anonymous" fetchpriority="high" />`;
  if (/<link rel="preconnect"[^>]*>/i.test(stripped)) {
    return stripped.replace(/<link rel="preconnect"[^>]*>/i, (match) => `${match}${ogPreload}`);
  }
  return stripped.replace(/<meta charset="UTF-8" \/>/i, (match) => `${match}${ogPreload}`);
}

/// Reproducibility block for report pages, rendered by the HTML page and the
/// markdown twin with identical wording. The backend only sends snapshotUrl
/// when the configuration is known; pre-tracking reports must say "unknown"
/// explicitly and never fall back to claiming a default configuration.
function reportReproduceHtml(report) {
  if (report.snapshotUrl) {
    return `<section><h2>Reproduce this report</h2><p><a href="${escapeAttr(report.snapshotUrl)}" rel="nofollow">Reproduce this exact report and configuration</a>.</p></section>`;
  }
  return `<section><h2>Reproduce this report</h2><p>Configuration unknown; this report predates option tracking.</p></section>`;
}

function reportReproduceMarkdown(report) {
  if (report.snapshotUrl) {
    return `## Reproduce this report\n\n[Reproduce this exact report and configuration](${report.snapshotUrl}).`;
  }
  return `## Reproduce this report\n\nConfiguration unknown; this report predates option tracking.`;
}

function reportInsights(report) {
  const history = reportHistorySummaryText(report);
  return `<section><h2>Repository size insights</h2><p>${escapeHtml(reportInsightsText(report))}</p>${history ? `<p>${escapeHtml(history)}</p>` : ""}</section><section><h2>Estimated LLM token count &amp; context window fit</h2><p>${escapeHtml(reportTokenEstimateText(report))}</p><p>Translate this estimate into concrete prompt budgets and model context windows with the <a href="/docs/github-token-counter">GitHub repository token counter guide</a>.</p></section>`;
}

/// The report's full language count: SEO payloads list only their first
/// twelve languages and state the total separately (older backends did not).
function languageCount(report) {
  return Number.isSafeInteger(report.languageCount) ? report.languageCount : report.languages.length;
}


/// `options.noindex` is the edge's own indexability decision for this URL
/// (saved snapshot, commit view, or the low-star long tail). The hydrated
/// page reads it back from #octocounts-report-summary so client-side
/// metadata sync can never upgrade an SSR noindex,follow page; `stars`
/// rides along for the same reason (the client's own threshold check).
function reportSummaryJson(report, relatedReports = [], options = {}) {
  return {
    product: "OctoCounts",
    relatedReports,
    reportType: "source-line-count",
    // false is emitted on purpose: "the edge said indexable" is a stronger
    // signal than "unknown", and lets the client skip its own star-tail
    // heuristic (which cannot know the compare-inventory exception).
    noindex: options.noindex === true,
    stars: typeof report.stars === "number" ? report.stars : undefined,
    repository: {
      provider: report.provider,
      fullName: report.repoFullName,
      owner: report.owner,
      repo: report.repo,
      htmlUrl: report.htmlUrl,
    },
    canonicalUrl: report.canonicalUrl,
    generatedAt: report.generatedAt,
    refName: report.refName,
    commitSha: report.commitSha,
    tokeiVersion: report.tokeiVersion,
    durationMs: report.durationMs,
    analysisKey: report.analysisKey,
    analysisOptions: report.analysisOptions,
    reportId: report.reportId,
    countingPolicy: report.countingPolicy,
    snapshotUrl: report.snapshotUrl,
    totals: report.total,
    historySummary: report.historySummary,
    topLanguage: report.topLanguage,
    languageCount: languageCount(report),
    languages: report.languages,
    citation: report.citation,
    methodology: "https://octocounts.com/docs/methodology",
  };
}


function injectFallback(index, route) {
  const fullName = routeReportName(route);
  return injectHeadAndNoscript(index, {
    title: `${fullName} SLOC report | OctoCounts`,
    description: `Source line count report for ${fullName}. Analyze this public ${route.provider} repository with OctoCounts.`,
    canonical: `https://octocounts.com${routeReportPath(route)}`,
    robots: "noindex,follow,max-image-preview:large",
    ogImage: "https://octocounts.com/og-image.jpg",
    jsonLd: null,
    bodyContent: `<section><h1>${escapeHtml(fullName)} lines of code</h1><p>No cached report exists yet. Open this page with JavaScript enabled to run an analysis.</p></section>`,
  });
}

// Every replacement below is a function, never a string: String.replace reads
// `$&`, `` $` `` and `$'` in a string replacement as splice directives, and the
// inserted text includes third-party prose (GitHub Trending descriptions).
// escapeHtml leaves `$` and backticks alone, so it cannot defuse them.
async function exploreMarkup(context, seeds) {
  const url = new URL(context.request.url);
  const locale = url.searchParams.get("lng") === "zh" ? "zh" : "en";
  const bootstrap = { pathname: url.pathname, search: url.search, locale, now: Date.now(), seeds };
  const html = await renderExplore(bootstrap);
  const head = `<script type="application/json" id="octocounts-explore-bootstrap">${escapeScriptJson(bootstrap)}</script>`
    + explorePreloads.map((file) => `<link rel="modulepreload" href="/${escapeAttr(file)}" crossorigin />`).join("");
  return { html, head, locale };
}

function injectHeadAndNoscript(index, meta) {
  let html = index
    .replace(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>\s*/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>\s*/gi, "");
  html = html.replace(/<title>.*?<\/title>/i, () => `<title>${escapeHtml(meta.title)}</title>`);
  html = setMeta(html, "name", "description", meta.description);
  html = setMeta(html, "name", "robots", meta.robots);
  html = setMeta(html, "property", "og:title", meta.title);
  html = setMeta(html, "property", "og:description", meta.description);
  html = setMeta(html, "property", "og:url", meta.canonical);
  html = setMeta(html, "property", "og:image", meta.ogImage);
  // The image type follows the URL: the static OG card is a JPEG, the API's
  // per-repo/trending/compare cards are PNGs.
  html = setMeta(html, "property", "og:image:type", ogImageType(meta.ogImage));
  // Only overridden pages (per-repo report cards) carry a specific alt; the
  // static pages keep the homepage's generic og:image:alt, which matches
  // their unchanged og:image. twitter:image:alt is always stated — the shell
  // carries no default of its own for that one.
  const imageAlt = meta.ogImageAlt ?? "OctoCounts source line count report preview";
  html = setMeta(html, "property", "og:image:alt", imageAlt);
  html = setMeta(html, "name", "twitter:image:alt", imageAlt);
  html = setMeta(html, "name", "twitter:title", meta.title);
  html = setMeta(html, "name", "twitter:description", meta.description);
  html = setMeta(html, "name", "twitter:image", meta.ogImage);
  html = html.replace(/<link rel="canonical" href="[^"]*" \/>/i, () => `<link rel="canonical" href="${escapeAttr(meta.canonical)}" />`);
  if (meta.jsonLd) {
    html = html.replace("</head>", () => `<script type="application/ld+json">${escapeScriptJson(withReferencedEntities(meta.jsonLd))}</script>\n</head>`);
  }
  // Crawler discovery for the markdown twin (?format=md / .md suffix).
  if (meta.mdAlternate) {
    html = html.replace("</head>", () => `<link rel="alternate" type="text/markdown" href="${escapeAttr(meta.mdAlternate)}" />\n</head>`);
  }
  if (meta.extraHead) {
    html = html.replace("</head>", () => `${meta.extraHead}\n</head>`);
  }
  // Explore hydrates the shared React tree. Other routes keep readable facts
  // inside #root for no-JS clients until createRoot replaces their fallback.
  // Edge-rendered bodies get a <main> landmark: the shell's own <main> is the
  // no-JavaScript fallback this function removes, and a reader without
  // JavaScript would otherwise land on a page with none. Explore SSR already
  // renders the app tree with its <main>.
  const body = meta.bodyContent
    ? meta.explore ? meta.bodyContent : `<main id="main" class="oc-ssr">${meta.bodyContent}</main>`
    : "";
  // email_off: Cloudflare's obfuscation reads package specs such as
  // "@scope/name@1.2.3" as addresses and rewrites them. The markers sit outside
  // #root so the tree React hydrates is untouched.
  const root = `<div id="root"${meta.explore ? ` data-oc-ssr="explore" data-oc-hydrate="explore" data-oc-locale="${meta.explore}"` : ""}>${body}</div>`;
  html = html.replace('<div id="root"></div>', () => body ? `<!--email_off-->${root}<!--/email_off-->` : root);
  if (meta.explore) html = html.replace(/<html lang="[^"]*"/, `<html lang="${meta.explore === "zh" ? "zh-Hans" : meta.explore}"`);
  return html;
}

/// og:image:type for the head: the homepage card is a JPEG, every API-generated
/// card (per-repo, trending, compare, language) is a PNG.
function ogImageType(url) {
  if (/\.jpe?g(?:[?#]|$)/i.test(url)) return "image/jpeg";
  if (/\.webp(?:[?#]|$)/i.test(url)) return "image/webp";
  return "image/png";
}

function setMeta(html, attr, key, content) {
  const escaped = escapeAttr(content);
  const pattern = new RegExp(`<meta ${attr}="${escapeRegExp(key)}" content="[^"]*" \\/>`, "i");
  const replacement = `<meta ${attr}="${key}" content="${escaped}" />`;
  if (pattern.test(html)) return html.replace(pattern, () => replacement);
  return html.replace("</head>", () => `${replacement}\n</head>`);
}

function escapeScriptJson(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/// Renders a Q&A answer as one <p> per blank-line-separated chunk. FAQ
/// answers are one Answer.text string in JSON-LD (schema.org has no
/// multi-paragraph answer type), so a long answer is written with internal
/// "\n\n" breaks and split here for humans reading the rendered page —
/// AI extraction still gets the single self-contained string it wants.
function answerHtml(text) {
  return text
    .split(/\n\n+/)
    .map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`)
    .join("");
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}

function escapeAttr(value) {
  return escapeHtml(value);
}

function escapeXml(value) {
  return escapeHtml(value);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatNumber(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function notFoundResponse(message = "Not found", markdown = false) {
  return new Response(message, {
    status: 404,
    headers: {
      "content-type": `${markdown ? "text/markdown" : "text/plain"}; charset=utf-8`,
      "cache-control": "public, max-age=60",
      "x-robots-tag": "noindex, follow",
      ...securityHeaders(),
    },
  });
}

/// Last-Modified from the content's own dates; without one the CDN stamps the
/// render time. No known report date means no header.
function withContentDate(response, reportDate, templateLastmod) {
  const report = Date.parse(reportDate);
  if (Number.isFinite(report)) response.headers.set("last-modified", new Date(Math.max(report, Date.parse(templateLastmod))).toUTCString());
  return response;
}

function htmlResponse(html, cacheControl, options) {
  const headers = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": cacheControl,
    ...securityHeaders(options),
  };
  // An explicit mdAlternate covers responses whose body is a stream (the
  // prerendered home) — the head link cannot be read without buffering.
  const mdAlternate = options?.mdAlternate
    ?? (typeof html === "string" ? html.match(/<link rel="alternate" type="text\/markdown" href="([^"]+)" \/>/i)?.[1]?.replace(/&amp;/g, "&") : undefined);
  if (mdAlternate) {
    headers.Link = `<${mdAlternate}>; rel="alternate"; type="text/markdown"`;
  }
  if (mdAlternate || options?.varyAccept !== false) {
    headers.Vary = "Accept";
  }
  // status is set only by the missing-report fallback (404); every other
  // caller leaves it undefined, which the Response constructor reads as 200.
  return new Response(html, { status: options?.status, headers });
}

/// Markdown twins share the cache policy of their HTML page and the lockdown
/// header set; the body may be a string or a stream (static .md asset).
///
function markdownResponse(markdown, cacheControl, options = {}) {
  return new Response(markdown, {
    // status is set only by the missing-report markdown fallback (404).
    status: options.status,
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      // Every markdown twin is a non-canonical serialization of its HTML page;
      // keep the .md URL out of the index while the links inside it stay
      // crawlable (follow). Covers report/compare/trending/stats/extension
      // twins and the docs/research .md assets served through this function.
      "x-robots-tag": "noindex, follow",
      "cache-control": cacheControl,
      vary: "Accept",
      ...securityHeaders(),
    },
  });
}

async function withHtmlSecurity(response) {
  if (!response.body) return response;
  if (!response.headers.get("content-type")?.includes("text/html")) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(securityHeaders())) headers.set(name, value);
  // Static HTML now ships its own analytics boot tag (added at build time in
  // public/), so the body only needs rewriting when the tag is missing.
  // Reading a clone leaves the original body streamable: when no rewrite
  // happens the asset's own ETag/Last-Modified/Content-Length stay valid and
  // a conditional request still answers 304 instead of re-downloading.
  let html;
  try {
    html = await response.clone().text();
  } catch {
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
  const mdAlternate = html.match(/<link rel="alternate" type="text\/markdown" href="([^"]+)"\s*\/?>/i)?.[1]?.replace(/&amp;/g, "&");
  if (mdAlternate) {
    headers.set("Link", `<${mdAlternate}>; rel="alternate"; type="text/markdown"`);
    const vary = new Set((headers.get("vary") || "").split(",").map((value) => value.trim()).filter(Boolean));
    vary.add("Accept");
    headers.set("Vary", [...vary].join(", "));
  }
  if (!(response.ok && !html.includes('src="/analytics.js"'))) {
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
  const rewritten = html.replace(/<\/head>/i, '<script type="module" src="/analytics.js"></script></head>');
  headers.delete("content-length");
  headers.delete("etag");
  headers.delete("last-modified");
  return new Response(rewritten, { status: response.status, statusText: response.statusText, headers });
}

function securityHeaders(options) {
  // frameable is set only for /embed/ responses: those pages exist to be
  // iframed by third-party sites, so they drop X-Frame-Options and open
  // frame-ancestors. Every other page keeps the fully locked-down set.
  const frameable = Boolean(options && options.frameable);
  return {
    "x-content-type-options": "nosniff",
    ...(frameable ? {} : { "x-frame-options": "DENY" }),
    "referrer-policy": "strict-origin-when-cross-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
    "cross-origin-opener-policy": "same-origin",
    "content-security-policy": `default-src 'self'; script-src 'self' ${BOOT_SCRIPT_HASH} https://cloud.umami.is https://plausible.io https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: https://www.google.com https://*.googleusercontent.com; font-src 'self'; connect-src 'self' https://api.octocounts.com https://www.githubstatus.com https://cloud.umami.is https://gateway.umami.is https://plausible.io https://cloudflareinsights.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors ${frameable ? "*" : "'none'"}; upgrade-insecure-requests`,
  };
}
