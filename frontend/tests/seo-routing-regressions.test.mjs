import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { onRequest } from "../functions/[[path]].js";

const shell = await readFile(new URL("../index.html", import.meta.url), "utf8");

function context(path) {
  return {
    request: new Request(`https://octocounts.com${path}`),
    env: {
      SEO_API_BASE: "https://api.test",
      ASSETS: { fetch: async () => new Response(shell, { headers: { "content-type": "text/html" } }) },
    },
  };
}

test("report and comparison outages preserve the requested Markdown representation", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("unavailable", { status: 503 }));
  for (const path of [
    "/github/octo-org/octo-repo.md",
    "/github/octo-org/octo-repo?format=md",
    "/compare/react-vs-vue.md",
    "/compare/react-vs-vue?format=md",
  ]) {
    const response = await onRequest(context(path));
    assert.equal(response.status, 503, path);
    assert.match(response.headers.get("content-type"), /^text\/markdown/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("retry-after"), "60");
    assert.equal(response.headers.get("x-robots-tag"), "noindex, follow");
    const body = await response.text();
    assert.match(body, /temporarily unavailable/);
    assert.doesNotMatch(body, /<!doctype|<script|<html/i);
  }
  const html = await onRequest(context("/github/octo-org/octo-repo"));
  assert.equal(html.status, 503);
  assert.match(html.headers.get("content-type"), /^text\/html/);
});

test("historical live shares strip only their explicit public defaults", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  const path = "/github/example/repository/tree/release/v1";
  const options = { ignoredDirs: [], ignoredLanguages: [], profile: "default", includeDocs: false, includeTests: false, includeGenerated: false };
  const params = new URLSearchParams({ analysis: JSON.stringify(options), format: "md" });
  const response = await onRequest(context(`${path}?${params}`));
  assert.equal(response.status, 308);
  assert.equal(response.headers.get("location"), `https://octocounts.com${path}?format=md`);
  params.set("reportId", "saved");
  assert.equal((await onRequest(context(`${path}?${params}`))).status, 404);
  params.delete("reportId");
  params.delete("format");
  params.set("analysis", JSON.stringify({ ...options, includeTests: true }));
  const custom = await onRequest(context(`${path}?${params}`));
  assert.equal(custom.status, 200);
  assert.match(await custom.text(), /content="noindex,follow"/);
});

test("empty collection pages past page one are hard 404s with a useful return link", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ reports: [] }));
  for (const collection of ["recent", "popular", "hall-of-monoliths"]) {
    const response = await onRequest(context(`/${collection}?page=999`));
    assert.equal(response.status, 404);
    const html = await response.text();
    assert.match(html, /<meta name="robots" content="noindex,follow"/);
    assert.ok(html.includes(`rel="canonical" href="https://octocounts.com/${collection}?page=999"`));
    assert.ok(html.includes(`href="https://octocounts.com/${collection}">Browse the first page</a>`));
    assert.equal((await onRequest(context(`/${collection}`))).status, 200);
  }
});

test("a temporary collection failure stays retryable rather than becoming a missing page", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("unavailable", { status: 503 }));
  const response = await onRequest(context("/recent?page=999"));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("retry-after"), "60");
  // The outage page is a complete page, not a template with holes.
  const html = await response.text();
  assert.doesNotMatch(html, /undefined/);
  assert.match(html, /<h1>Recently analyzed repositories<\/h1>/);
});

test("the sitemap index and second shard request bounded API views", async (t) => {
  const entry = { loc: "https://octocounts.com/github/octo/last", lastmod: "2026-11-17", total: { files: 8 } };
  const calls = [];
  t.mock.method(globalThis, "fetch", async raw => {
    const url = new URL(raw);
    // A failed language lookup still lists the language child, undated.
    if (url.pathname === "/api/seo/languages") return new Response(null, { status: 404 });
    const query = url.searchParams;
    calls.push(query.get("view"));
    // The pre-tier index shape: bare dates, one file per 10,000 reports.
    if (query.get("view") === "index") return Response.json({ shards: ["2026-11-13", "2026-11-17"], entries: [] });
    assert.equal(query.get("page"), "2");
    assert.equal(query.get("tier"), null, "legacy files are asked for without a tier");
    return Response.json({ entries: [entry] });
  });
  const index = await onRequest(context("/sitemap.xml"));
  const indexXml = await index.text();
  // A shard never reports a date older than the report template's own.
  assert.match(indexXml, /sitemap-reports-2\.xml<\/loc>\s*<lastmod>2026-12-26/);
  assert.match(indexXml, /sitemap-reports-1\.xml<\/loc>\s*<lastmod>2026-12-26/);
  assert.match(indexXml, /sitemap-languages\.xml<\/loc>\s*<\/sitemap>/);
  assert.doesNotMatch(indexXml, /sitemap-reports-core|sitemap-reports-tail/);
  const shard = await onRequest(context("/sitemap-reports-2.xml"));
  assert.ok((await shard.text()).includes(entry.loc));
  assert.deepEqual(calls, ["index", "page"]);
});

test("legacy aliases and multi-hop redirects collapse into a single hop", async () => {
  const cases = [
    ["https://octocounts.com/compare/fiber-vs-gin", 301, "https://octocounts.com/compare/gin-vs-fiber"],
    ["https://octocounts.com/compare/fiber-vs-gin.md", 301, "https://octocounts.com/compare/gin-vs-fiber.md"],
    ["https://www.octocounts.com/?lng=zh", 308, "https://octocounts.com/zh"],
    ["https://www.octocounts.com/home", 308, "https://octocounts.com/"],
    ["https://octocounts.com/languages/Rust/", 308, "https://octocounts.com/languages/rust"],
    ["https://octocounts.com/?lng=en", 308, "https://octocounts.com/"],
    ["https://octocounts.com/zh?lng=zh", 308, "https://octocounts.com/zh"],
    ["https://octocounts.com/zh?lng=en", 308, "https://octocounts.com/"],
    ["https://www.octocounts.com/compare/fiber-vs-gin/", 301, "https://octocounts.com/compare/gin-vs-fiber"],
  ];
  for (const [input, status, location] of cases) {
    const response = await onRequest({
      request: new Request(input),
      env: {
        SEO_API_BASE: "https://api.test",
        ASSETS: { fetch: async () => new Response(shell, { headers: { "content-type": "text/html" } }) },
      },
    });
    assert.equal(response.status, status, input);
    assert.equal(response.headers.get("location"), location, input);
  }
});

test("?lng=zh Explore pages stay noindex with self-referencing canonical, zh-Hans inLanguage, and Vary: Accept", async (t) => {
  const snapshot = {
    source: "https://github.com/trending",
    generatedAt: "2026-11-20T00:00:00Z",
    date: "2026-11-20",
    repositories: [],
  };
  const stats = {
    totals: { reportsGenerated: 10, repositoriesAnalyzed: 9, linesCounted: 1000, codeLinesCounted: 800, languagesDetected: 5 },
    windows: { reportsToday: 1, reports7d: 2, reports30d: 3, repositoriesToday: 1, repositories7d: 2, repositories30d: 3 },
    sources: [{ source: "web", reports: 10 }],
    languages: [{ language: "Rust", code: 800, reports: 9 }],
    topRepositories: [],
    recentRepositories: [],
  };
  t.mock.method(globalThis, "fetch", async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/api/stats") return Response.json(stats);
    if (url.pathname === "/api/seo/sitemap") return Response.json({ entries: [] });
    return Response.json({ reports: [] });
  });
  const ctx = (path) => ({
    request: new Request(`https://octocounts.com${path}`),
    env: {
      SEO_API_BASE: "https://api.test",
      ASSETS: {
        fetch: async (req) => new URL(req.url).pathname === "/github-trending.json"
          ? new Response(JSON.stringify(snapshot), { headers: { "content-type": "application/json" } })
          : new Response(shell, { headers: { "content-type": "text/html" } }),
      },
    },
  });
  for (const path of ["/recent?lng=zh", "/popular?lng=zh", "/hall-of-monoliths?lng=zh", "/trending?lng=zh", "/stats?lng=zh"]) {
    const response = await onRequest(ctx(path));
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("vary") ?? "", /Accept/, path);
    const html = await response.text();
    assert.match(html, /<meta name="robots" content="noindex,follow"/, path);
    assert.ok(html.includes(`<link rel="canonical" href="https://octocounts.com${path}" />`), path);
    const doc = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    const jsonLd = doc["@graph"]?.[0] ?? doc;
    assert.equal(jsonLd.url, `https://octocounts.com${path}`, path);
    assert.equal(jsonLd.inLanguage, "zh-Hans", path);
    if (path.startsWith("/stats")) {
      assert.ok(jsonLd.mainEntity.creator.sameAs.includes("https://github.com/marketplace/actions/octocounts-sloc-diff"));
      assert.ok(jsonLd.mainEntity.creator.sameAs.includes("https://registry.modelcontextprotocol.io/servers/io.github.huanglizhuo/octocounts-mcp"));
    }
  }
  const paginated = await onRequest(ctx("/recent?page=2"));
  assert.match(paginated.headers.get("vary") ?? "", /Accept/);
  const notFoundPage = await onRequest(ctx("/recent?page=999"));
  assert.equal(notFoundPage.status, 404);
  assert.match(notFoundPage.headers.get("vary") ?? "", /Accept/);
});

test("snapshot reproduction links carry rel=nofollow and /zh 503 includes security headers", async (t) => {
  const sampleReport = (owner, repo) => ({
    provider: "github",
    owner,
    repo,
    repoFullName: `${owner}/${repo}`,
    htmlUrl: `https://github.com/${owner}/${repo}`,
    publicPath: `/github/${owner}/${repo}`,
    canonicalUrl: `https://octocounts.com/github/${owner}/${repo}`,
    snapshotUrl: `https://octocounts.com/github/${owner}/${repo}/commit/abcdef123456?reportId=r1&analysis=%7B%7D`,
    title: `${owner}/${repo}`,
    description: "fixture",
    citation: "fixture",
    generatedAt: "2026-11-20T00:00:00Z",
    refName: "main",
    commitSha: "abcdef1234567890abcdef",
    tokeiVersion: "tokei-15.0.0",
    durationMs: 1,
    stars: 5000,
    languageCount: 1,
    languages: [{ name: "Rust", stats: { files: 10, lines: 110, code: 100, comments: 5, blanks: 5 } }],
    total: { files: 10, lines: 110, code: 100, comments: 5, blanks: 5 },
  });
  t.mock.method(globalThis, "fetch", async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/api/seo/related") return Response.json({ reports: [] });
    return Response.json(sampleReport(url.searchParams.get("owner"), url.searchParams.get("repo")));
  });
  const reportHtml = await (await onRequest(context("/github/react/react"))).text();
  assert.match(reportHtml, /<a href="[^"]*reportId=r1[^"]*" rel="nofollow">Reproduce this exact report and configuration<\/a>/);
  const reportGraph = JSON.parse(reportHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])["@graph"];
  const reportDataset = reportGraph.find((node) => node["@type"] === "Dataset");
  assert.ok(reportDataset.creator.sameAs.includes("https://github.com/marketplace/actions/octocounts-sloc-diff"));
  assert.ok(reportDataset.creator.sameAs.includes("https://registry.modelcontextprotocol.io/servers/io.github.huanglizhuo/octocounts-mcp"));
  const compareHtml = await (await onRequest(context("/compare/react-vs-vue"))).text();
  assert.match(compareHtml, /<a href="[^"]*reportId=r1[^"]*" rel="nofollow">react\/react saved report<\/a>/);

  const zhOutage = await onRequest({
    request: new Request("https://octocounts.com/zh"),
    env: {
      SEO_API_BASE: "https://api.test",
      ASSETS: { fetch: async () => new Response("missing", { status: 404 }) },
    },
  });
  assert.equal(zhOutage.status, 503);
  assert.equal(zhOutage.headers.get("x-content-type-options"), "nosniff");
  assert.equal(zhOutage.headers.get("x-frame-options"), "DENY");
});

test("/?q=owner/repo from the no-JavaScript forms redirects to the report", async () => {
  const request = (value) => onRequest({
    request: new Request(`https://octocounts.com/?q=${encodeURIComponent(value)}`),
    env: { ASSETS: { fetch: async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }) } },
    params: {},
  });
  for (const [value, path] of [["gin-gonic/gin", "/github/gin-gonic/gin"], [" github.com/vercel/next.js.git/ ", "/github/vercel/next.js"]]) {
    const response = await request(value);
    assert.equal(response.status, 308, value);
    assert.equal(response.headers.get("location"), `https://octocounts.com${path}`, value);
  }
  for (const value of ["../..", "a/b<script>", "javascript:alert(1)//x/y", "//evil.example/a", "a/b/c", "just words"]) {
    const response = await request(value);
    assert.equal(response.headers.get("location"), null, value);
  }
});
