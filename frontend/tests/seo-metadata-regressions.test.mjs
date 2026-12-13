// Regression tests for the SSR/CSR metadata alignment batch: low-star tail
// noindex parity, hreflang reciprocity, markdown negotiation on the home and
// collection routes, answer-first curated comparisons, visible breadcrumbs,
// and the smaller head/structured-data fixes. Each test pins the behavior a
// crawler or a hydrated page must observe after the fix.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { onRequest } from "../functions/[[path]].js";
import { COMPARE_REGISTRY } from "../functions/compare-registry.js";
import { reportJsonLd } from "../functions/report-schema.js";

const ROOT = new URL("../", import.meta.url);
const shell = await readFile(new URL("dist/index.html", ROOT), "utf8");
const appSource = await readFile(new URL("src/App.tsx", ROOT), "utf8");
const exploreAppSource = await readFile(new URL("src/growth/ExploreApp.tsx", ROOT), "utf8");
const growthPageSource = await readFile(new URL("src/pages/GrowthPage.tsx", ROOT), "utf8");

function context(path, assets = {}) {
  return {
    request: new Request(`https://octocounts.com${path}`),
    env: {
      SEO_API_BASE: "https://api.test",
      ASSETS: {
        fetch: async (request) => {
          const pathname = new URL(request.url).pathname;
          if (assets[pathname] !== undefined) {
            return new Response(assets[pathname], { headers: { "content-type": pathname.endsWith(".md") || pathname.endsWith(".txt") ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8" } });
          }
          return new Response(shell, { headers: { "content-type": "text/html; charset=utf-8" } });
        },
      },
    },
  };
}

const makeReport = (owner, repo, overrides = {}) => ({
  provider: "github",
  owner,
  repo,
  repoFullName: `${owner}/${repo}`,
  htmlUrl: `https://github.com/${owner}/${repo}`,
  publicPath: `/github/${owner}/${repo}`,
  canonicalUrl: `https://octocounts.com/github/${owner}/${repo}`,
  title: `${owner}/${repo}: 15,000 lines of code | OctoCounts`,
  description: `${owner}/${repo} has 15,000 lines of code.`,
  citation: `As of 2026-12-08, ${owner}/${repo} contains 18,000 total lines.`,
  generatedAt: "2026-12-08T00:00:00Z",
  refName: "main",
  commitSha: "abcdef1234567890",
  tokeiVersion: "tokei 14.0.0",
  durationMs: 100,
  total: { files: 40, lines: 18000, code: 15000, comments: 1500, blanks: 1500 },
  topLanguage: { name: "Rust", code: 14000, percent: 93 },
  languages: [{ name: "Rust", stats: { files: 35, lines: 16000, code: 14000, comments: 1000, blanks: 1000 } }],
  ...overrides,
});

function summaryOf(html) {
  return JSON.parse(html.match(/<script type="application\/json" id="octocounts-report-summary">([\s\S]*?)<\/script>/)[1]);
}

function schemaNodes(html) {
  const nodes = [];
  for (const match of html.matchAll(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    const visit = (node) => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== "object") return;
      nodes.push(node);
      Object.values(node).forEach(visit);
    };
    visit(JSON.parse(match[1]));
  }
  return nodes;
}

test("low-star tail noindex matches the backend core threshold and stamps the SSR summary", async (t) => {
  const cases = [
    // [report, expected robots substring, description]
    [makeReport("acme", "popular-rs", { stars: 5000 }), "index,follow", "core stars stay indexable"],
    [makeReport("acme", "tiny-tail", { stars: 12 }), "noindex,follow", "below 1,000 stars is tail"],
    [makeReport("acme", "unknown-stars"), "noindex,follow", "null stars is tail on purpose"],
    [makeReport("acme", "thin-code", { stars: 5000, total: { files: 40, lines: 600, code: 480, comments: 60, blanks: 60 } }), "noindex,follow", "under 500 code lines is tail even at high stars"],
    [makeReport("react", "react", { stars: 12 }), "index,follow", "compare-inventory repositories stay indexable at low stars"],
  ];
  for (const [report, expected, label] of cases) {
    const reports = new Map([[`${report.owner}/${report.repo}`, report]]);
    t.mock.method(globalThis, "fetch", async (input) => {
      const url = new URL(typeof input === "string" ? input : input.url);
      if (url.pathname === "/api/seo/related") return Response.json({ reports: [] });
      const fixture = reports.get(`${url.searchParams.get("owner")}/${url.searchParams.get("repo")}`);
      return fixture ? Response.json(fixture) : new Response(null, { status: 404 });
    });
    const html = await (await onRequest(context(report.publicPath))).text();
    assert.ok(html.includes(`<meta name="robots" content="${expected}`), `${label}: robots ${expected}`);
    // The SSR summary carries the edge's decision so hydration cannot flip it.
    const summary = summaryOf(html);
    assert.equal(summary.noindex, expected === "noindex,follow", `${label}: summary noindex flag`);
    assert.equal(summary.stars, report.stars, `${label}: summary stars`);
    t.mock.restoreAll();
  }
});

test("the hydrated report page preserves the SSR noindex decision instead of re-deriving it", async () => {
  // The edge stamps the decision into #octocounts-report-summary; the client
  // captures it once at module load and ORs it into every robots value it
  // writes, so an SSR noindex,follow page can never flip to index,follow.
  const edge = await readFile(new URL("functions/[[path]].js", ROOT), "utf8");
  assert.match(edge, /noindex: options\.noindex === true/);
  assert.match(appSource, /function readSsrIndexability/);
  assert.match(appSource, /const ssrIndexability = readSsrIndexability\(\);/);
  assert.match(appSource, /\|\| \(ssrDecided \? ssrIndexability\.noindex! : false\)/);
  // The summary is the authority even before the report arrives: the DOM
  // robots value is only the fallback when the flag is missing.
  assert.match(appSource, /noindex === undefined[\s\S]*?\/\\bnoindex\\b\/\.test\(document\.head\.querySelector\('meta\[name="robots"\]'\)/);
  // The homepage passes a localized og:image:alt (no more "OctoCounts"
  // fallback) and never rewrites a head that already matches the locale.
  assert.match(appSource, /defaultImageAlt: t\("app\.ogImageAlt"\)/);
  assert.match(appSource, /imageAlt: report && !noindex \? description : defaultImageAlt/);
  assert.match(appSource, /function headMetadataMatches\(/);
  const locales = JSON.parse(await readFile(new URL("src/locales/en.json", ROOT), "utf8"));
  const zhLocales = JSON.parse(await readFile(new URL("src/locales/zh.json", ROOT), "utf8"));
  assert.equal(locales.app.ogImageAlt, "OctoCounts source line count report preview");
  assert.equal(typeof zhLocales.app.ogImageAlt, "string");
  assert.ok(zhLocales.app.ogImageAlt.length > 0);
});

test("the /zh sitemap entry carries reciprocal en and x-default alternates", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json([]));
  const xml = await (await onRequest(context("/sitemap-static.xml"))).text();
  const zhBlock = xml.split("<url>").find((block) => block.includes("<loc>https://octocounts.com/zh</loc>"));
  assert.ok(zhBlock, "/zh entry present");
  assert.match(zhBlock, /hreflang="en" href="https:\/\/octocounts\.com\/"/);
  assert.match(zhBlock, /hreflang="zh-Hans" href="https:\/\/octocounts\.com\/zh"/);
  assert.match(zhBlock, /hreflang="x-default" href="https:\/\/octocounts\.com\/"/);
  const homeBlock = xml.split("<url>").find((block) => block.includes("<loc>https://octocounts.com/</loc>"));
  assert.match(homeBlock, /hreflang="zh-Hans" href="https:\/\/octocounts\.com\/zh"/);
});

test("the homepage negotiates its llms.txt markdown twin with Link and Vary headers", async () => {
  const llms = await readFile(new URL("public/llms.txt", ROOT), "utf8");
  const zhLlms = await readFile(new URL("public/zh/llms.txt", ROOT), "utf8");
  const home = await readFile(new URL("dist/home.html", ROOT), "utf8");
  const homeZh = await readFile(new URL("dist/home-zh.html", ROOT), "utf8");
  const assets = {
    "/home.html": home,
    "/home-zh.html": homeZh,
    "/llms.txt": llms,
    "/zh/llms.txt": zhLlms,
  };

  const html = await onRequest(context("/", assets));
  assert.match(html.headers.get("content-type") ?? "", /^text\/html/);
  assert.equal(html.headers.get("link"), '<https://octocounts.com/llms.txt>; rel="alternate"; type="text/markdown"');
  assert.match(html.headers.get("vary") ?? "", /Accept/);

  for (const [path, body] of [
    ["/?format=md", llms],
    ["/.md", llms],
    ["/zh?format=md", zhLlms],
    ["/zh.md", zhLlms],
  ]) {
    const markdown = await onRequest(context(path, assets));
    assert.equal(markdown.status, 200, path);
    assert.match(markdown.headers.get("content-type") ?? "", /^text\/markdown/, path);
    assert.equal(markdown.headers.get("x-robots-tag"), "noindex, follow", path);
    assert.match(markdown.headers.get("vary") ?? "", /Accept/, path);
    assert.equal(await markdown.text(), body, path);
  }

  // Accept negotiation serves the twin; a browser Accept keeps the HTML.
  for (const [accept, expectsMarkdown] of [
    ["text/markdown", true],
    ["text/markdown;q=0.9, text/html;q=0.8", true],
    ["text/html, text/markdown;q=0.5", false],
  ]) {
    const negotiated = context("/", assets);
    negotiated.request = new Request("https://octocounts.com/", { headers: { accept } });
    const response = await onRequest(negotiated);
    assert.match(response.headers.get("content-type") ?? "", expectsMarkdown ? /^text\/markdown/ : /^text\/html/, accept);
  }
});

test("collection, tool and badge pages publish markdown twins and advertise them", async (t) => {
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === "/api/seo/sitemap") return Response.json([]);
    if (url.pathname === "/api/seo/recent" || url.pathname === "/api/seo/popular" || url.pathname === "/api/seo/monoliths") {
      return Response.json({
        page: 1,
        hasNext: false,
        reports: [{
          owner: "octo-org", repo: "octo-repo", repoFullName: "octo-org/octo-repo",
          publicPath: "/github/octo-org/octo-repo", canonicalUrl: "https://octocounts.com/github/octo-org/octo-repo",
          description: "A useful repository.", generatedAt: "2026-11-01T00:00:00Z",
          topLanguage: "Rust", total: { files: 50, lines: 2000, code: 1500 }, languages: [{ name: "Rust", stats: { code: 1400 } }],
        }],
      });
    }
    return Response.json({ reports: [] });
  });

  for (const path of ["/recent", "/popular", "/hall-of-monoliths"]) {
    const html = await (await onRequest(context(path))).text();
    assert.ok(html.includes(`<link rel="alternate" type="text/markdown" href="https://octocounts.com${path}.md" />`), `${path} head alternate`);
    const markdown = await (await onRequest(context(`${path}.md`))).text();
    assert.match(await (await onRequest(context(path))).headers.get("link") ?? "", /rel="alternate"; type="text\/markdown"/, `${path} Link header`);
    assert.ok(markdown.startsWith(`# ${path === "/hall-of-monoliths" ? "Hall of Monoliths: largest repositories by SLOC" : path === "/recent" ? "Recently analyzed repositories" : "Popular SLOC reports"}\n`), `${path} markdown heading`);
    assert.ok(markdown.includes("[octo-org/octo-repo](https://octocounts.com/github/octo-org/octo-repo)"), `${path} links its reports`);
  }

  for (const path of ["/compare", "/diff", "/badges"]) {
    const response = await onRequest(context(path));
    const html = await response.text();
    assert.ok(html.includes(`<link rel="alternate" type="text/markdown" href="https://octocounts.com${path}.md" />`), `${path} head alternate`);
    assert.equal(response.headers.get("link"), `<https://octocounts.com${path}.md>; rel="alternate"; type="text/markdown"`, `${path} Link header`);
    assert.match(response.headers.get("vary") ?? "", /Accept/, `${path} Vary header`);
    const markdown = await (await onRequest(context(`${path}?format=md`))).text();
    assert.match(await (await onRequest(context(`${path}?format=md`))).headers.get("content-type") ?? "", /^text\/markdown/, `${path} twin type`);
    assert.equal(markdown.split("\n")[0], `# ${path === "/compare" ? "Compare repository SLOC" : path === "/diff" ? "Compare branch SLOC diff" : "GitHub SLOC badges for your README"}`, `${path} twin heading`);
  }

  // The /diff twin carries the full guide the HTML page renders.
  const diffMarkdown = await (await onRequest(context("/diff.md"))).text();
  assert.match(diffMarkdown, /## Diff FAQ\n\n### Is the SLOC diff the same as Git/);
  const badgesMarkdown = await (await onRequest(context("/badges.md"))).text();
  assert.match(badgesMarkdown, /## Badge types and URLs\n\n- Summary: total lines and code lines: `https:\/\/api\.octocounts\.com\/badge\/:owner\/:repo`/);
});

test("report 304 responses keep the markdown Link and Vary negotiation headers", async (t) => {
  const report = makeReport("acme", "popular-rs", { stars: 5000 });
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === "/api/seo/related") return Response.json({ reports: [] });
    return Response.json(report);
  });
  const first = await onRequest(context(report.publicPath));
  assert.equal(first.status, 200);
  const etag = first.headers.get("etag");
  assert.ok(etag);
  const conditional = context(report.publicPath);
  conditional.request = new Request(`https://octocounts.com${report.publicPath}`, { headers: { "if-none-match": etag } });
  const fresh = await onRequest(conditional);
  assert.equal(fresh.status, 304);
  assert.equal(fresh.body, null);
  assert.equal(fresh.headers.get("vary"), "Accept");
  assert.equal(fresh.headers.get("link"), `<${report.canonicalUrl}?format=md>; rel="alternate"; type="text/markdown"`);
  assert.ok(fresh.headers.get("cache-tag"));
});

test("curated comparisons lead with the answer capsule and keep boilerplate below the table", async (t) => {
  const policy = {
    version: "v2",
    includeDocs: false,
    includeTests: false,
    includeGenerated: false,
    ignoredDirs: [],
    ignoredLanguages: [],
    repositoryAttributes: { status: "off", generatedFiles: 0, vendoredFiles: 0, excludedFiles: 0 },
  };
  const report = (owner, repo, totals) => makeReport(owner, repo, {
    stars: 5000,
    generatedAt: "2026-11-01T00:00:00Z",
    commitSha: "abcdef1234567890abcdef1234567890abcdef12",
    countingPolicy: policy,
    total: totals,
    languages: [{ name: "TypeScript", stats: { files: totals.files - 200, lines: totals.lines - 5000, code: totals.code - 5000, comments: 2500, blanks: 2500 } }],
  });
  const fixtures = new Map([
    ["react/react", report("react", "react", { files: 1200, lines: 90000, code: 80000, comments: 5000, blanks: 5000 })],
    ["vuejs/core", report("vuejs", "core", { files: 1000, lines: 60000, code: 50000, comments: 5000, blanks: 5000 })],
  ]);
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const fixture = fixtures.get(`${url.searchParams.get("owner")}/${url.searchParams.get("repo")}`);
    return fixture ? Response.json(fixture) : new Response(null, { status: 404 });
  });
  const html = await (await onRequest(context("/compare/react-vs-vue"))).text();
  const main = html.split('<main id="main" class="oc-ssr">')[1];
  const h1 = main.indexOf("<h1>");
  const summary = main.indexOf('<p id="octocounts-compare-summary">');
  const table = main.indexOf("<table>");
  const disclaimer = main.indexOf("code size is not code quality");
  const capsule = main.indexOf("The React vs Vue comparison on OctoCounts shows");
  assert.ok(h1 < summary, "the summary paragraph is directly under the h1");
  assert.ok(summary < table, "the summary paragraph precedes the comparison table");
  assert.ok(table < disclaimer, "the disclaimer sits below the table");
  assert.ok(table < capsule, "the capsule boilerplate sits below the table");
  const summaryText = main.slice(summary, main.indexOf("</p>", summary));
  // The direct answer names real line counts, the size ratio, and dates —
  // not the capsule's boilerplate.
  assert.match(summaryText, /react\/react contains 90,000 total lines \(80,000 code\) across 1,200 files/);
  assert.match(summaryText, /vuejs\/core contains 60,000 total lines \(50,000 code\) across 1,000 files/);
  assert.match(summaryText, /as of 2026-11-01/);
  assert.match(summaryText, /react\/react has about 1\.6x the counted code lines of vuejs\/core under the same engine and counting rules/);
  // The markdown twin mirrors the same answer-first order.
  const markdown = await (await onRequest(context("/compare/react-vs-vue.md"))).text();
  assert.ok(markdown.indexOf("react/react contains 90,000 total lines") < markdown.indexOf("| Metric |"));
  assert.ok(markdown.indexOf("code size is not code quality") > markdown.indexOf("| Metric |"));
  // Visible breadcrumb matches the page's BreadcrumbList.
  assert.match(html, /<nav class="ssr-breadcrumb" aria-label="Breadcrumb"><ol><li><a href="\/">OctoCounts<\/a><\/li><li><a href="\/compare">Compare<\/a><\/li><li aria-current="page">React vs Vue<\/li><\/ol><\/nav>/);
});

test("tool pages describe the product instead of crawler plumbing", async () => {
  for (const path of ["/compare", "/diff", "/badges"]) {
    const html = await (await onRequest(context(path))).text();
    assert.doesNotMatch(html, /this summary exists so the link preview and crawlers see a real page/i, path);
    assert.doesNotMatch(html, /JavaScript runs the (interactive builder|comparison)/i, path);
  }
  const functions = await readFile(new URL("functions/[[path]].js", ROOT), "utf8");
  assert.doesNotMatch(functions, /link preview and crawlers see a real page/);
});

test("dynamic SSR routes render a visible breadcrumb matching their BreadcrumbList", async (t) => {
  // Report pages: home -> language leaderboard (or recent) -> repository.
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === "/api/seo/related") return Response.json({ reports: [] });
    return Response.json(makeReport("octo-org", "octo-repo", { stars: 5000 }));
  });
  const reportHtml = await (await onRequest(context("/github/octo-org/octo-repo"))).text();
  // The fixture's primary language is Rust, so the trail runs through the Rust
  // leaderboard — the same parent the page's BreadcrumbList JSON-LD names.
  assert.match(reportHtml, /<nav class="ssr-breadcrumb" aria-label="Breadcrumb"><ol><li><a href="\/">OctoCounts<\/a><\/li><li><a href="\/languages\/rust">Rust repositories<\/a><\/li><li aria-current="page">octo-org\/octo-repo<\/li><\/ol><\/nav>/);
  const reportBreadcrumb = schemaNodes(reportHtml).find((node) => node["@type"] === "BreadcrumbList");
  assert.equal(reportBreadcrumb.itemListElement[1].item, "https://octocounts.com/languages/rust");
  t.mock.restoreAll();

  // Language hub and leaderboards: home -> Languages [-> language].
  const languageReports = [
    { repoFullName: "rust-lang/rust", publicPath: "/github/rust-lang/rust", canonicalUrl: "https://octocounts.com/github/rust-lang/rust", total: { files: 100, lines: 3000, code: 2000 }, languageCode: 1800, languageShare: 90, generatedAt: "2026-11-01T00:00:00Z" },
    { repoFullName: "tokio-rs/tokio", publicPath: "/github/tokio-rs/tokio", canonicalUrl: "https://octocounts.com/github/tokio-rs/tokio", total: { files: 50, lines: 1000, code: 800 }, languageCode: 700, languageShare: 87.5, generatedAt: "2026-11-01T00:00:00Z" },
  ];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === "/api/seo/languages") {
      return Response.json({ minRepositories: 1, leaderboardSize: 50, languages: [{ language: "Rust", slug: "rust", repositories: 2, code: 2800, lines: 4000 }] });
    }
    if (url.pathname === "/api/seo/language/rust") {
      return Response.json({ language: "Rust", slug: "rust", repositories: 2, code: 2800, reports: languageReports });
    }
    return Response.json({ entries: [] });
  });
  const hub = await (await onRequest(context("/languages"))).text();
  assert.match(hub, /<nav class="ssr-breadcrumb" aria-label="Breadcrumb"><ol><li><a href="\/">OctoCounts<\/a><\/li><li aria-current="page">Languages<\/li><\/ol><\/nav>/);
  const leaderboard = await (await onRequest(context("/languages/rust"))).text();
  assert.match(leaderboard, /<nav class="ssr-breadcrumb" aria-label="Breadcrumb"><ol><li><a href="\/">OctoCounts<\/a><\/li><li><a href="\/languages">Languages<\/a><\/li><li aria-current="page">Rust<\/li><\/ol><\/nav>/);
  t.mock.restoreAll();

  // Two-level pages mirror their two-level breadcrumbItemList.
  for (const [path, label] of [["/compare", "Compare repositories"], ["/diff", "Branch SLOC diff"], ["/badges", "SLOC badges"], ["/extension", "Browser extension"]]) {
    const html = await (await onRequest(context(path))).text();
    assert.match(html, new RegExp(`<nav class="ssr-breadcrumb" aria-label="Breadcrumb"><ol><li><a href="/">OctoCounts</a></li><li aria-current="page">${label}</li></ol></nav>`), path);
    const breadcrumb = schemaNodes(html).find((node) => node["@type"] === "BreadcrumbList");
    assert.equal(breadcrumb.itemListElement.at(-1).name, label, `${path} JSON-LD matches the visible trail`);
  }

  // Explore pages render the breadcrumb from the hydrated React tree, and
  // the zh locale swaps <html lang> to zh-Hans.
  t.mock.method(globalThis, "fetch", async () => Response.json({ page: 1, limit: 36, hasNext: false, reports: [] }));
  for (const [path, label] of [["/recent", "Recent reports"], ["/popular", "Popular reports"], ["/hall-of-monoliths", "Hall of Monoliths"]]) {
    const html = await (await onRequest(context(path))).text();
    assert.match(html, new RegExp(`<nav class="ssr-breadcrumb" aria-label="Breadcrumb"><ol><li><a href="/">OctoCounts</a></li><li aria-current="page">${label}</li></ol></nav>`), path);
  }
  const zh = await (await onRequest(context("/popular?lng=zh"))).text();
  assert.match(zh, /<html lang="zh-Hans">/);
  assert.match(zh, /data-oc-locale="zh"/);
  t.mock.restoreAll();
});

test("report pages and their markdown twins link the token counter and cost estimator guides", async (t) => {
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === "/api/seo/related") return Response.json({ reports: [] });
    return Response.json(makeReport("octo-org", "octo-repo", { stars: 5000 }));
  });
  const html = await (await onRequest(context("/github/octo-org/octo-repo"))).text();
  assert.match(html, /<h2>Estimated LLM token count &amp; context window fit<\/h2><p>[^<]+<\/p><p>Translate this estimate into concrete prompt budgets and model context windows with the <a href="\/docs\/github-token-counter">GitHub repository token counter guide<\/a>\.<\/p>/);
  assert.match(html, /href="\/docs\/codebase-cost-estimator">Codebase cost estimator<\/a>/);
  const markdown = await (await onRequest(context("/github/octo-org/octo-repo?format=md"))).text();
  assert.match(markdown, /\[GitHub repository token counter guide\]\(https:\/\/octocounts\.com\/docs\/github-token-counter\)/);
  // The client footer and the explore footer link both guides.
  assert.match(appSource, /href="\/docs\/github-token-counter">\{t\("footer\.tokenCounter"\)\}/);
  assert.match(appSource, /href="\/docs\/codebase-cost-estimator">\{t\("footer\.costEstimator"\)\}/);
  const marketingShell = await readFile(new URL("src/growth/MarketingShell.tsx", ROOT), "utf8");
  assert.match(marketingShell, /href="\/docs\/github-token-counter"/);
  assert.match(marketingShell, /href="\/docs\/codebase-cost-estimator"/);
});

test("head injection states og:image:type and twitter:image:alt everywhere", async (t) => {
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === "/api/seo/related") return Response.json({ reports: [] });
    return Response.json(makeReport("octo-org", "octo-repo", { stars: 5000 }));
  });
  const report = await (await onRequest(context("/github/octo-org/octo-repo"))).text();
  assert.ok(report.includes('<meta property="og:image:type" content="image/png" />'));
  assert.ok(report.includes('<meta name="twitter:image:alt" content="As of 2026-12-08, octo-org/octo-repo contains 18,000 total lines." />'));
  t.mock.restoreAll();

  const compare = await (await onRequest(context("/compare"))).text();
  assert.ok(compare.includes('<meta property="og:image:type" content="image/jpeg" />'));
  assert.ok(compare.includes('<meta name="twitter:image:alt" content="OctoCounts source line count report preview" />'));
});

test("report Datasets carry datePublished and isAccessibleForFree", () => {
  const graph = reportJsonLd({
    canonicalUrl: "https://octocounts.com/github/octo/repo", repoFullName: "octo/repo", description: "fixture",
    generatedAt: "2026-11-20T00:00:00Z", tokeiVersion: "tokei-15.0.0", total: { files: 5, lines: 10, code: 8, comments: 1, blanks: 1 },
    languages: [{ name: "Rust" }], owner: "octo", repo: "repo", provider: "github", htmlUrl: "https://github.com/octo/repo", commitSha: "abcdef1",
  })["@graph"];
  const dataset = graph.find((node) => node["@type"] === "Dataset");
  assert.equal(dataset.datePublished, "2026-11-20T00:00:00Z");
  assert.equal(dataset.dateModified, "2026-11-20T00:00:00Z");
  assert.equal(dataset.isAccessibleForFree, true);
});

test("www URLs fix the hostname, slash and extension in a single redirect", async () => {
  for (const [pathname, location] of [
    ["/recent?page=2&source=test", "https://octocounts.com/recent?page=2&source=test"],
    ["/about/", "https://octocounts.com/about"],
    ["/docs//faq//", "https://octocounts.com/docs/faq"],
    ["/about.html?x=1", "https://octocounts.com/about?x=1"],
    ["/home.html", "https://octocounts.com/"],
  ]) {
    const www = context(pathname);
    www.request = new Request(`https://www.octocounts.com${pathname}`);
    const response = await onRequest(www);
    assert.equal(response.status, 308, pathname);
    assert.equal(response.headers.get("location"), location, pathname);
  }
});

test("the IndexNow key file answers with cache and security headers", async () => {
  const key = "a".repeat(32);
  const response = await onRequest({ ...context(`/${key}.txt`), env: { ...context("/").env, INDEXNOW_KEY: key } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), key);
  assert.equal(response.headers.get("cache-control"), "public, max-age=86400");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
});

test("withHtmlSecurity preserves validated assets that already ship the analytics boot", async () => {
  const assetContext = (body, headers = {}) => ({
    request: new Request("https://octocounts.com/whatever"),
    env: { ASSETS: { fetch: async () => new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8", ...headers } }) } },
  });
  // An asset that already carries /analytics.js streams through unchanged
  // with its validators intact.
  const withBoot = await readFile(new URL("public/research.html", ROOT), "utf8");
  const etag = '"asset-etag"';
  const lastModified = "Mon, 01 Jan 2026 00:00:00 GMT";
  const kept = await onRequest(assetContext(withBoot, { etag, "last-modified": lastModified, "content-length": String(withBoot.length) }));
  assert.equal(kept.status, 200);
  assert.equal(await kept.text(), withBoot);
  assert.equal(kept.headers.get("etag"), etag, "validators survive when no rewrite is needed");
  assert.equal(kept.headers.get("last-modified"), lastModified);
  assert.equal(kept.headers.get("x-content-type-options"), "nosniff");
  // An asset without the boot gets exactly one injected tag and loses the
  // now-stale validators.
  const shellWithoutBoot = shell;
  assert.doesNotMatch(shellWithoutBoot, /src="\/analytics\.js"/);
  const rewritten = await onRequest(assetContext(shellWithoutBoot, { etag, "last-modified": lastModified, "content-length": String(shellWithoutBoot.length) }));
  const body = await rewritten.text();
  assert.equal((body.match(/src="\/analytics\.js"/g) ?? []).length, 1);
  assert.ok(body.includes('<script type="module" src="/analytics.js"></script></head>'));
  assert.equal(rewritten.headers.get("etag"), null);
  assert.equal(rewritten.headers.get("last-modified"), null);
  assert.equal(rewritten.headers.get("content-length"), null);
});

test("the Explore SPA navigation re-applies the SSR head exactly", async () => {
  // The client effect reads the shared explore-meta module (not the localized
  // hero strings), updates the OG card and its alt on navigation, re-emits
  // CollectionPage JSON-LD, and re-points the markdown alternate — it never
  // leaves the previous collection's image or schema in the head.
  assert.match(exploreAppSource, /import \{ EXPLORE_BREADCRUMB_LABELS, EXPLORE_COLLECTION_META, TRENDING_TITLE, trendingDescription, trendingOgImage, trendingOgImageAlt \} from "\.\.\/\.\.\/functions\/explore-meta\.js";/);
  assert.match(exploreAppSource, /\['meta\[property="og:image"\]', image\], \['meta\[property="og:image:alt"\]', imageAlt\],/);
  assert.match(exploreAppSource, /\['meta\[name="twitter:image"\]', image\], \['meta\[name="twitter:image:alt"\]', imageAlt\],/);
  assert.match(exploreAppSource, /const image = kind === "trending" && trendingSnapshot \? trendingOgImage\(trendingSnapshot\) : "https:\/\/octocounts\.com\/og-image\.jpg";/);
  assert.match(exploreAppSource, /alternate\.href = meta\.mdAlternate;/);
  assert.match(exploreAppSource, /exploreCollectionJsonLd\(kind, canonical\.href, title, description, trendingSnapshot\)/);
  assert.match(exploreAppSource, /"@type": "CollectionPage"/);
  // The trending snapshot mirror is a disabled observer: no SSR fetch, just
  // cache reflection so the metadata re-runs when the page's data lands.
  assert.match(exploreAppSource, /useQuery\(\{ \.\.\.trendingSnapshotQueryOptions\(\), enabled: false \}\)\.data;/);

  // The edge and the client read one module: the SSR titles it injects are
  // the strings the client navigation lands on.
  const edge = await readFile(new URL("functions/[[path]].js", ROOT), "utf8");
  assert.ok(edge.includes('import { EXPLORE_BREADCRUMB_LABELS, EXPLORE_COLLECTION_META, STATS_DESCRIPTION, STATS_TITLE, TRENDING_TITLE, trendingDescription, trendingOgImage, trendingOgImageAlt, trendingTopRepositories } from "./explore-meta.js";'));
  const meta = await readFile(new URL("functions/explore-meta.js", ROOT), "utf8");
  assert.match(meta, /title: "Recently analyzed repositories \| OctoCounts"/);
  assert.match(meta, /title: "Popular SLOC reports \| OctoCounts"/);
  assert.match(meta, /title: "Hall of Monoliths: largest repositories by SLOC \| OctoCounts"/);
  assert.match(meta, /title: TRENDING_TITLE/);
});

test("the growth replay page title matches its SSR route", async () => {
  assert.match(growthPageSource, /`\$\{owner\}\/\$\{repo\} code growth replay \| OctoCounts`/);
  const edge = await readFile(new URL("functions/[[path]].js", ROOT), "utf8");
  assert.match(edge, /`\$\{fullName\} code growth replay \| OctoCounts`/);
});

test("curated compare Datasets cite the full organization identity", async (t) => {
  const report = (owner, repo, code) => makeReport(owner, repo, {
    stars: 5000,
    generatedAt: "2026-11-01T00:00:00Z",
    commitSha: "abcdef1234567890abcdef1234567890abcdef12",
    total: { files: 1000, lines: code + 4000, code, comments: 2000, blanks: 2000 },
    languages: [{ name: "TypeScript", stats: { files: 900, lines: code, code: code - 1000, comments: 1000, blanks: 1000 } }],
  });
  const fixtures = new Map([
    ["react/react", report("react", "react", 100000)],
    ["vuejs/core", report("vuejs", "core", 80000)],
  ]);
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const fixture = fixtures.get(`${url.searchParams.get("owner")}/${url.searchParams.get("repo")}`);
    return fixture ? Response.json(fixture) : new Response(null, { status: 404 });
  });
  const html = await (await onRequest(context("/compare/react-vs-vue"))).text();
  const dataset = schemaNodes(html).find((node) => node["@type"] === "Dataset");
  assert.equal(dataset.creator["@id"], "https://octocounts.com/#organization");
  // The full sameAs set (including the cursor.directory MCP listing) is
  // mirrored by the function's organization identity.
  assert.ok(dataset.creator.sameAs.includes("https://cursor.directory/mcp/octocounts-mcp"));
  assert.equal(dataset.creator.sameAs.length, new Set(dataset.creator.sameAs).size);
  assert.ok(COMPARE_REGISTRY.length > 0);
});
