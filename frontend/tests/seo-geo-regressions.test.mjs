import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

import { onRequest } from "../functions/[[path]].js";
import { COMPARE_EDITORIAL } from "../functions/compare-editorial.js";
import { reportJsonLd } from "../functions/report-schema.js";

const ROOT = new URL("../", import.meta.url);
const shell = await readFile(new URL("index.html", ROOT), "utf8");

function context(path, assets = {}) {
  return {
    request: new Request(`https://octocounts.com${path}`),
    env: {
      SEO_API_BASE: "https://api.test",
      ASSETS: {
        fetch: async (request) => {
          const pathname = new URL(request.url).pathname;
          if (assets[pathname] !== undefined) return new Response(assets[pathname], { headers: { "content-type": pathname.endsWith(".md") ? "text/markdown" : pathname.endsWith(".json") ? "application/json" : "text/html" } });
          return new Response(shell, { headers: { "content-type": "text/html" } });
        },
      },
    },
  };
}

function schemaNodes(html) {
  const nodes = [];
  for (const match of html.matchAll(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    const value = JSON.parse(match[1]);
    const visit = (node) => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== "object") return;
      nodes.push(node);
      Object.values(node).forEach(visit);
    };
    visit(value);
  }
  return nodes;
}

test("Organization and extension identities form one consistent entity graph", async () => {
  const expected = [
    "https://github.com/huanglizhuo/OctoCounts",
    "https://chromewebstore.google.com/detail/octocounts-%E2%80%94-github-sloc/gkgjpjdnaklagijmekoolhcpebmoldbj",
    "https://microsoftedge.microsoft.com/addons/detail/octocounts-%E2%80%93-github-sloc-/ehifednhpbpekkadndaipnngopbhpoim",
    "https://addons.mozilla.org/en-US/firefox/addon/octocounts-github-sloc/",
    "https://www.npmjs.com/package/octocounts",
    "https://www.npmjs.com/package/octocounts-mcp",
    "https://github.com/huanglizhuo/octocounts-sloc-diff-action",
    "https://github.com/marketplace/actions/octocounts-sloc-diff",
    "https://registry.modelcontextprotocol.io/servers/io.github.huanglizhuo/octocounts-mcp",
    "https://glama.ai/mcp/servers/huanglizhuo/OctoCounts",
    "https://cursor.directory/mcp/octocounts-mcp",
    "https://alternativeto.net/software/octocounts/about/",
  ];
  for (const file of ["index.html", "public/about.html"]) {
    const nodes = schemaNodes(await readFile(new URL(file, ROOT), "utf8"));
    // The homepage graph now leads with bare @id references (WebSite.publisher
    // -> #organization), so the finder must skip reference stubs.
    const organization = nodes.find((node) => node["@id"] === "https://octocounts.com/#organization" && node["@type"] === "Organization");
    assert.deepEqual(organization.sameAs, expected, file);
  }

  const extension = await (await onRequest(context("/extension"))).text();
  const nodes = schemaNodes(extension);
  const application = nodes.find((node) => node["@type"] === "SoftwareApplication");
  assert.equal(application["@id"], "https://octocounts.com/#extension");
  assert.equal(application.operatingSystem, "Any");
  assert.equal(application.screenshot, "https://octocounts.com/octocounts-light-card.webp");
  assert.equal(application.browserRequirements, "Requires Chrome, Edge, or Firefox on desktop");
  assert.equal(application.sameAs.length, 3);
  assert.ok(nodes.some((node) => node["@type"] === "BreadcrumbList"));

  const about = schemaNodes(await readFile(new URL("public/about.html", ROOT), "utf8"));
  const organization = about.find((node) => node["@id"] === "https://octocounts.com/#organization" && node["@type"] === "Organization");
  assert.deepEqual(organization.founder, { "@id": "https://github.com/huanglizhuo" });
  assert.ok(about.some((node) => node["@type"] === "BreadcrumbList"));
});

test("every static TechArticle has image and publisher logo; English articles have id and language", async () => {
  const files = (await readdir(new URL("public/docs", ROOT))).filter((file) => file.endsWith(".html")).map((file) => `public/docs/${file}`);
  files.push("public/zh/docs/github-sloc-counter.html", "public/zh/docs/methodology.html", "public/zh/docs/faq.html", "public/zh/docs/cli.html", "public/zh/docs/mcp-server.html", "public/zh/docs/github-action.html", "public/zh/docs/best-sloc-counter-tools.html", "public/zh/docs/glossary.html", "public/research.html");
  assert.equal(files.length, 31);
  for (const file of files) {
    const nodes = schemaNodes(await readFile(new URL(file, ROOT), "utf8"));
    const byId = new Map(nodes.filter((node) => node["@id"] && node["@type"]).map((node) => [node["@id"], node]));
    const article = nodes.find((node) => node["@type"] === "TechArticle");
    assert.equal(article.image, "https://octocounts.com/og-image.jpg", file);
    const publisher = article.publisher?.["@type"] ? article.publisher : byId.get(article.publisher?.["@id"]);
    // The publisher logo is an ImageObject with explicit dimensions — the
    // same node the homepage graph and the edge functions inline.
    assert.deepEqual(publisher?.logo, {
      "@type": "ImageObject",
      url: "https://octocounts.com/favicons/web-app-manifest-512x512.png",
      width: 512,
      height: 512,
    }, file);
    if (!file.includes("/zh/")) {
      assert.match(article["@id"], /^https:\/\/octocounts\.com\/.+#article$/, file);
      assert.equal(article.inLanguage, "en", file);
    }
  }
});

test("Chinese developer-tool guides have complete metadata, mirrors and reciprocal links", async () => {
  const manifest = JSON.parse(await readFile(new URL("content/content-manifest.json", ROOT), "utf8"));
  for (const slug of ["cli", "mcp-server", "github-action", "best-sloc-counter-tools"]) {
    const englishUrl = `https://octocounts.com/docs/${slug}`;
    const chineseUrl = `https://octocounts.com/zh/docs/${slug}`;
    const english = await readFile(new URL(`public/docs/${slug}.html`, ROOT), "utf8");
    const chinese = await readFile(new URL(`public/zh/docs/${slug}.html`, ROOT), "utf8");
    const markdown = await readFile(new URL(`public/zh/docs/${slug}.md`, ROOT), "utf8");
    assert.match(chinese, /<html lang="zh-Hans">/, slug);
    assert.ok(chinese.includes(`<link rel="canonical" href="${chineseUrl}" />`), slug);
    assert.ok(chinese.includes(`<link rel="alternate" type="text/markdown" href="${chineseUrl}.md" />`), slug);
    assert.match(chinese, /<meta property="og:locale" content="zh_CN" \/>/, slug);
    assert.ok(english.includes(`hreflang="zh-Hans" href="${chineseUrl}"`), slug);
    assert.ok(chinese.includes(`hreflang="en" href="${englishUrl}"`), slug);
    assert.ok(markdown.includes(`规范页面：${chineseUrl}`), slug);
    assert.doesNotMatch(markdown, /\]\((?!https:\/\/)[^)]+\)/, `${slug} Markdown links are absolute`);

    const nodes = schemaNodes(chinese);
    const article = nodes.find((node) => node["@type"] === "TechArticle");
    assert.equal(article["@id"], `${chineseUrl}#article`, slug);
    assert.equal(article.inLanguage, "zh-Hans", slug);
    assert.equal(article.datePublished, "2026-12-08", slug);
    assert.equal(article.dateModified, manifest.pages[chineseUrl], slug);
    assert.equal(article.mainEntityOfPage, chineseUrl, slug);
    const breadcrumbs = nodes.find((node) => node["@type"] === "BreadcrumbList");
    assert.deepEqual(breadcrumbs.itemListElement.map((item) => item.item), ["https://octocounts.com/zh", chineseUrl], slug);
    assert.equal(breadcrumbs.itemListElement[0].name, "中文首页", slug);
  }
});

test("research and largest-codebase Datasets have licenses, creators and aligned article references", async () => {
  const research = schemaNodes(await readFile(new URL("public/research.html", ROOT), "utf8"));
  const article = research.find((node) => node["@type"] === "TechArticle");
  const datasets = research.filter((node) => node["@type"] === "Dataset");
  assert.equal(article["@id"], "https://octocounts.com/research#article");
  assert.deepEqual(article.speakable.cssSelector, ["h1", ".note"]);
  for (const dataset of datasets) {
    assert.equal(dataset.license, "https://creativecommons.org/licenses/by/4.0/");
    assert.ok(dataset.creator["@id"]);
  }
  assert.equal(datasets[0].isPartOf["@id"], article["@id"]);
  assert.equal(datasets[1].creator["@id"], "https://octocounts.com/#organization");

  const largest = schemaNodes(await readFile(new URL("public/docs/largest-codebases.html", ROOT), "utf8"));
  const archives = largest.filter((node) => node["@type"] === "Dataset");
  assert.equal(archives.length, 2);
  for (const dataset of archives) {
    assert.equal(dataset.license, "https://creativecommons.org/licenses/by/4.0/");
    assert.equal(dataset.creator["@id"], "https://octocounts.com/#organization");
    assert.match(dataset.url, /#(?:november|october)-2026$/);
    assert.match(dataset.datePublished, /^2026-(?:10|11)-/);
    assert.deepEqual(dataset.variableMeasured, ["code lines", "total lines", "files", "top language", "commit SHA"]);
  }

  const report = reportJsonLd({
    canonicalUrl: "https://octocounts.com/github/octo/repo", repoFullName: "octo/repo", description: "fixture",
    generatedAt: "2026-11-20T00:00:00Z", tokeiVersion: "tokei-15.0.0", total: { files: 5, lines: 10, code: 8, comments: 1, blanks: 1 },
    languages: [{ name: "Rust" }], owner: "octo", repo: "repo", provider: "github", htmlUrl: "https://github.com/octo/repo", commitSha: "abcdef1",
  });
  assert.equal(report["@graph"][0].license, "https://creativecommons.org/licenses/by/4.0/");
});

test("404 uses only self-hosted fonts and all llms URL list items use Markdown links", async () => {
  const errorPage = await readFile(new URL("public/404.html", ROOT), "utf8");
  assert.doesNotMatch(errorPage, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
  assert.match(errorPage, /@font-face[^}]+jetbrains-mono-400-latin\.woff2/);
  assert.match(errorPage, /@font-face[^}]+jetbrains-mono-700-latin\.woff2/);

  for (const file of ["public/llms.txt", "public/llms-full.txt", "public/zh/llms.txt"]) {
    const text = await readFile(new URL(file, ROOT), "utf8");
    for (const line of text.split("\n").filter((line) => line.startsWith("- ") && line.includes("http") && !line.includes("`https://"))) {
      assert.match(line, /^- \[[^\]]+\]\(https:\/\/[^)]+\)[:：]\s*.+/, `${file}: ${line}`);
    }
  }
  const llms = await readFile(new URL("public/llms.txt", ROOT), "utf8");
  assert.match(llms, /GET \/api\/stats/);
  assert.match(llms, /## Optional\n\n- \[Contact\]/);
  assert.doesNotMatch(llms, /\[Curated comparisons\]/);
  const full = await readFile(new URL("public/llms-full.txt", ROOT), "utf8");
  assert.ok(full.indexOf("## API") < full.indexOf("## Optional"));
  assert.ok(full.trimEnd().endsWith("<!-- END COMPARE PAGES -->"));
});

test("stats and comparison Datasets include licenses, API distribution and bounded social metadata", async (t) => {
  const stats = {
    totals: { reportsGenerated: 0, repositoriesAnalyzed: 0, linesCounted: 0, codeLinesCounted: 0, languagesDetected: 0 },
    windows: { reportsToday: 0, reports7d: 0, reports30d: 0, repositoriesToday: 0, repositories7d: 0, repositories30d: 0 },
    sources: [], languages: [], topRepositories: [], recentRepositories: [],
  };
  const comparisonReport = (owner, repo, code) => ({
    provider: "github", owner, repo, repoFullName: `${owner}/${repo}`, htmlUrl: `https://github.com/${owner}/${repo}`,
    publicPath: `/github/${owner}/${repo}`, canonicalUrl: `https://octocounts.com/github/${owner}/${repo}`,
    title: `${owner}/${repo}`, description: "fixture", citation: "fixture",
    generatedAt: "2026-11-20T00:00:00Z", refName: "main", commitSha: "abcdef1234567890abcdef1234567890abcdef12",
    tokeiVersion: "tokei-15.0.0", durationMs: 1, languageCount: 1,
    topLanguage: { name: "TypeScript", code, percent: 100 },
    languages: [{ name: "TypeScript", stats: { files: 5, lines: code + 2, code, comments: 1, blanks: 1 } }],
    total: { files: 5, lines: code + 2, code, comments: 1, blanks: 1 },
  });
  t.mock.method(globalThis, "fetch", async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/api/stats") return Response.json(stats);
    const owner = url.searchParams.get("owner");
    const repo = url.searchParams.get("repo");
    return Response.json(comparisonReport(owner, repo, owner === "react" ? 100 : 200));
  });
  const statsHtml = await (await onRequest(context("/stats"))).text();
  const statsDataset = schemaNodes(statsHtml).find((node) => node["@type"] === "Dataset");
  assert.equal(statsDataset.license, "https://creativecommons.org/licenses/by/4.0/");
  assert.equal(statsDataset.distribution.contentUrl, "https://api.octocounts.com/api/stats");
  assert.match(statsHtml, /<title>GitHub Lines of Code Statistics \| OctoCounts<\/title>/);

  const compareHtml = await (await onRequest(context("/compare/react-vs-vue"))).text();
  const compareDataset = schemaNodes(compareHtml).find((node) => node["@type"] === "Dataset");
  assert.equal(compareDataset.license, "https://creativecommons.org/licenses/by/4.0/");
  assert.equal(compareDataset.creator["@id"], "https://octocounts.com/#organization");
  assert.ok(compareDataset.description.length <= 160);
  const alt = compareHtml.match(/<meta property="og:image:alt" content="([^"]+)"/)[1];
  assert.ok(compareHtml.includes(`<meta name="twitter:image:alt" content="${alt}"`));
});

test("Markdown alternates produce Link and Vary headers and Accept negotiation serves the twin", async () => {
  const html = await readFile(new URL("public/contact.html", ROOT), "utf8");
  const markdown = await readFile(new URL("public/contact.md", ROOT), "utf8");
  const assets = { "/contact": html, "/contact.md": markdown };
  const response = await onRequest(context("/contact", assets));
  assert.equal(response.headers.get("link"), '<https://octocounts.com/contact.md>; rel="alternate"; type="text/markdown"');
  assert.match(response.headers.get("vary") ?? "", /Accept/);

  for (const [accept, expectsMarkdown] of [
    ["text/markdown", true],
    ["text/markdown;q=0.9, text/html;q=0.8", true],
    ["text/html, text/markdown;q=0.5", false],
    ["text/markdown;q=0", false],
  ]) {
    const negotiated = context("/contact", assets);
    negotiated.request = new Request("https://octocounts.com/contact", { headers: { accept } });
    const twin = await onRequest(negotiated);
    assert.match(twin.headers.get("content-type") ?? "", expectsMarkdown ? /^text\/markdown/ : /^text\/html/, accept);
    assert.match(twin.headers.get("vary") ?? "", /Accept/, accept);
    const body = await twin.text();
    if (expectsMarkdown) assert.equal(body, markdown, accept);
    else assert.match(body, /<html lang="en">/, accept);
  }
});

test("static sitemap has reciprocal localized alternates and report dates stay truthful", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json([{ loc: "https://octocounts.com/github/octo/old", lastmod: "2026-07-14" }]));
  const response = await onRequest(context("/sitemap-static.xml"));
  const xml = await response.text();
  assert.match(xml, /xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml"/);
  for (const [english, chinese] of [
    ["https://octocounts.com/", "https://octocounts.com/zh"],
    ["https://octocounts.com/docs", "https://octocounts.com/zh/docs"],
    ["https://octocounts.com/docs/glossary", "https://octocounts.com/zh/docs/glossary"],
    ["https://octocounts.com/docs/faq", "https://octocounts.com/zh/docs/faq"],
    ["https://octocounts.com/docs/methodology", "https://octocounts.com/zh/docs/methodology"],
    ["https://octocounts.com/docs/github-sloc-counter", "https://octocounts.com/zh/docs/github-sloc-counter"],
    ["https://octocounts.com/docs/cli", "https://octocounts.com/zh/docs/cli"],
    ["https://octocounts.com/docs/mcp-server", "https://octocounts.com/zh/docs/mcp-server"],
    ["https://octocounts.com/docs/github-action", "https://octocounts.com/zh/docs/github-action"],
    ["https://octocounts.com/docs/best-sloc-counter-tools", "https://octocounts.com/zh/docs/best-sloc-counter-tools"],
  ]) {
    assert.ok(xml.includes(`hreflang="en" href="${english}"`));
    assert.ok(xml.includes(`hreflang="zh-Hans" href="${chinese}"`));
  }
  const reports = await (await onRequest(context("/sitemap-reports-1.xml"))).text();
  assert.match(reports, /<lastmod>2026-07-14<\/lastmod>/);
  assert.doesNotMatch(reports, /<lastmod>2026-11-24<\/lastmod>/);
});

test("edge boundaries canonicalize page one and noindex invalid or mixed-language responses", async (t) => {
  const pageOne = await onRequest(context("/recent?page=1&source=test"));
  assert.equal(pageOne.status, 308);
  assert.equal(pageOne.headers.get("location"), "https://octocounts.com/recent?source=test");
  const combined = await onRequest(context("/recent//?page=1&utm_source=test"));
  assert.equal(combined.status, 308);
  assert.equal(combined.headers.get("location"), "https://octocounts.com/recent?utm_source=test");
  const wwwContext = context("/about/?page=1");
  wwwContext.request = new Request("https://www.octocounts.com/about/?page=1");
  const wwwCombined = await onRequest(wwwContext);
  assert.equal(wwwCombined.status, 308);
  assert.equal(wwwCombined.headers.get("location"), "https://octocounts.com/about");

  for (const path of ["/embed/github/bad%20owner/repo", "/github/bad%20owner/repo"]) {
    const response = await onRequest(context(path));
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get("x-robots-tag"), "noindex, follow");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  }

  const embed = await (await onRequest(context("/embed/github/octo/repo"))).text();
  assert.match(embed, /rel="canonical" href="https:\/\/octocounts\.com\/embed\/github\/octo\/repo"/);

  t.mock.method(globalThis, "fetch", async () => Response.json({ languages: [], minRepositories: 10, leaderboardSize: 50 }));
  const missing = await onRequest(context("/languages/missing.md"));
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get("content-type") ?? "", /^text\/markdown/);
  assert.equal(missing.headers.get("x-robots-tag"), "noindex, follow");
});

test("Trending SSR uses a bounded dynamic OG card from the validated snapshot", async (t) => {
  const snapshot = {
    source: "https://github.com/trending",
    generatedAt: "2026-12-08T02:17:00Z",
    date: "2026-12-08",
    repositories: [1, 2, 3, 4].map((rank) => ({
      rank,
      fullName: `octo/repo-${rank}`,
      publicPath: `/github/octo/repo-${rank}`,
      description: "A trending repository.",
      language: "Rust",
      starsToday: rank,
    })),
  };
  t.mock.method(globalThis, "fetch", async () => Response.json({ entries: [] }));
  const response = await onRequest(context("/trending", { "/github-trending.json": JSON.stringify(snapshot) }));
  assert.equal(response.status, 200);
  const html = await response.text();
  const expected = new URL("https://api.test/og/trending");
  expected.searchParams.set("date", snapshot.date);
  expected.searchParams.set("count", "4");
  expected.searchParams.set("top", "octo/repo-1,octo/repo-2,octo/repo-3");
  const image = html.match(/<meta property="og:image" content="([^"]+)"/)[1].replaceAll("&amp;", "&");
  const twitterImage = html.match(/<meta name="twitter:image" content="([^"]+)"/)[1].replaceAll("&amp;", "&");
  assert.equal(image, expected.toString());
  assert.equal(twitterImage, expected.toString());
  assert.doesNotMatch(image, /repo-4/);
  const alt = html.match(/<meta property="og:image:alt" content="([^"]+)"/)[1];
  const twitterAlt = html.match(/<meta name="twitter:image:alt" content="([^"]+)"/)[1];
  assert.equal(alt, "GitHub Trending — Daily SLOC Snapshot 2026-12-08: 4 repositories. Top repositories: octo/repo-1, octo/repo-2, octo/repo-3.");
  assert.equal(twitterAlt, alt);
});

test("Explore mixed-language SSR stays noindex and editorial has no empty insights or typo", async (t) => {
  const snapshot = { source: "https://github.com/trending", generatedAt: "2026-11-20T00:00:00Z", date: "2026-11-20", repositories: [] };
  t.mock.method(globalThis, "fetch", async () => Response.json({ entries: [] }));
  const response = await onRequest(context("/trending?lng=zh", { "/github-trending.json": JSON.stringify(snapshot) }));
  assert.match(await response.text(), /<meta name="robots" content="noindex,follow"/);

  const editorial = await readFile(new URL("functions/compare-editorial.js", ROOT), "utf8");
  assert.doesNotMatch(editorial, /the contains/);
  for (const [slug, entry] of Object.entries(COMPARE_EDITORIAL)) assert.ok(entry.insights.length > 0, slug);
});

test("robots.txt opens ai-train=yes across major AI crawlers", async () => {
  const robots = await readFile(new URL("public/robots.txt", ROOT), "utf8");
  assert.doesNotMatch(robots, /ai-train=no/);
  for (const bot of [
    "*",
    "GPTBot",
    "OAI-SearchBot",
    "ChatGPT-User",
    "ClaudeBot",
    "Claude-SearchBot",
    "Claude-User",
    "anthropic-ai",
    "PerplexityBot",
    "Perplexity-User",
    "Google-Extended",
    "Applebot",
    "Applebot-Extended",
    "CCBot",
    "Bytespider",
    "Meta-ExternalAgent",
    "Amazonbot",
    "DuckAssistBot",
  ]) {
    const escaped = bot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const group = robots.match(new RegExp(`User-agent: ${escaped}\\n([\\s\\S]*?)(?:\\n\\s*\\n|$)`));
    assert.ok(group, `${bot} group exists`);
    assert.match(group[1], /Content-Signal: search=yes,ai-input=yes,ai-train=yes/, `${bot} ai-train=yes`);
  }
});

test("report pages noindex low-star tail repos, link language breadcrumbs, and render LLM token estimates", async (t) => {
  const makeReport = (owner, repo, stars) => ({
    reportId: "rep-1",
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
    stars,
    historySummary: { firstDate: "2024-01-01", firstLines: 12000, latestDate: "2026-12-01", latestLines: 18000, sampleCount: 13 },
    total: { files: 40, lines: 18000, code: 15000, comments: 1500, blanks: 1500 },
    languageCount: 2,
    languages: [{ name: "Rust", stats: { files: 35, lines: 16000, code: 14000, comments: 1000, blanks: 1000 } }],
  });

  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === "/api/seo/report") {
      const owner = url.searchParams.get("owner");
      const repo = url.searchParams.get("repo");
      return Response.json(makeReport(owner, repo, repo === "popular-rs" ? 5000 : 12));
    }
    if (url.pathname === "/api/seo/related") return Response.json({ reports: [] });
    return new Response("not found", { status: 404 });
  });

  const coreHtml = await (await onRequest(context("/github/acme/popular-rs"))).text();
  assert.match(coreHtml, /<meta name="robots" content="index,follow,max-image-preview:large,max-snippet:-1"/);
  assert.match(coreHtml, /Estimated LLM token count &amp; context window fit/);
  assert.match(coreHtml, /approximately 150\.0K LLM tokens/);
  assert.match(coreHtml, /Between 2024-01-01 and 2026-12-01 \(13 sampled commits\), code lines changed from 12,000 to 18,000\./);
  // One H1 wording, the history sentence in the embedded summary for the
  // client, and nothing about an animation the rendered page does not have.
  assert.match(coreHtml, /<h1>[^<]+ lines of code<\/h1>/);
  assert.match(coreHtml, /"historySummary":\{/);
  assert.doesNotMatch(coreHtml, /growth animation|GPT-|Gemini/);
  const { reportHistorySummaryText } = await import("../functions/report-copy.js");
  assert.equal(reportHistorySummaryText({ historySummary: { sampleCount: 13, firstLines: 0, latestLines: 5 } }), "");
  const breadcrumbs = schemaNodes(coreHtml).find((node) => node["@type"] === "BreadcrumbList");
  assert.equal(breadcrumbs.itemListElement[1].name, "Rust repositories");
  assert.equal(breadcrumbs.itemListElement[1].item, "https://octocounts.com/languages/rust");

  const coreMd = await (await onRequest(context("/github/acme/popular-rs?format=md"))).text();
  assert.match(coreMd, /## Estimated LLM token count & context window fit/);
  assert.match(coreMd, /approximately 150\.0K LLM tokens/);
  assert.match(coreMd, /Between 2024-01-01 and 2026-12-01 \(13 sampled commits\), code lines changed from 12,000 to 18,000\./);

  const tailHtml = await (await onRequest(context("/github/acme/tiny-tail"))).text();
  assert.match(tailHtml, /<meta name="robots" content="noindex,follow"/);
});

test("tool hubs date and place their WebPage, /compare lists its pairs, reports name only programming languages", async () => {
  for (const path of ["/compare", "/diff", "/badges", "/extension"]) {
    const nodes = schemaNodes(await (await onRequest(context(path))).text());
    const page = nodes.find((node) => node.isPartOf?.["@id"] === "https://octocounts.com/#website");
    assert.ok(page, `${path} isPartOf`);
    assert.match(page.dateModified, /^\d{4}-\d{2}-\d{2}$/, `${path} dateModified`);
    if (path === "/compare") assert.ok(page.mainEntity.itemListElement.length > 0, "compare ItemList");
  }
  const graph = reportJsonLd({
    canonicalUrl: "https://octocounts.com/github/octo/repo", repoFullName: "octo/repo", description: "fixture",
    generatedAt: "2026-11-20T00:00:00Z", total: { files: 5, lines: 10, code: 8, comments: 1, blanks: 1 },
    languages: [{ name: "Rust" }, { name: "JSON" }, { name: "Markdown" }], owner: "octo", repo: "repo", provider: "github", htmlUrl: "https://github.com/octo/repo", commitSha: "abcdef1",
  })["@graph"];
  assert.ok(graph.some((node) => node["@type"] === "WebPage"));
  assert.deepEqual(graph.find((node) => node["@type"] === "SoftwareSourceCode").programmingLanguage, ["Rust"]);
});
