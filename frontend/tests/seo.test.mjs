import assert from "node:assert/strict";
import { assertInternalRefsDefined } from "./jsonld-refs.mjs";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transform } from "esbuild";

import { onRequest, __resetCompareExistenceCacheForTests } from "../functions/[[path]].js";
import { adjacentComparisons, COMPARE_REGISTRY } from "../functions/compare-registry.js";
import { comparePolicies } from "../functions/counting-policy.js";
import { visibleFaqs } from "../scripts/sync-static-faq.mjs";

const ROOT = new URL("../", import.meta.url);
const visibleText = (html) => html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const EXTENSION_PACKAGE = new URL("../../extension/package.json", import.meta.url);
const EDGE_ADD_ON_URL = "https://microsoftedge.microsoft.com/addons/detail/octocounts-%E2%80%93-github-sloc-/ehifednhpbpekkadndaipnngopbhpoim";
const EMPTY_STATS = {
  totals: { reportsGenerated: 0, repositoriesAnalyzed: 0, linesCounted: 0, codeLinesCounted: 0, languagesDetected: 0 },
  windows: { reportsToday: 0, reports7d: 0, reports30d: 0, repositoriesToday: 0, repositories7d: 0, repositories30d: 0 },
  sources: [], languages: [], topRepositories: [], recentRepositories: [],
};
const EMPTY_TRENDING = {
  source: "https://github.com/trending", generatedAt: "2026-10-28T08:25:02.941Z", date: "2026-10-28", repositories: [],
};

const docs = [
  ["github-sloc-counter", "https://octocounts.com/docs/github-sloc-counter"],
  ["methodology", "https://octocounts.com/docs/methodology"],
  ["api", "https://octocounts.com/docs/api"],
];

function requestContext(pathname) {
  return {
    request: new Request(`https://octocounts.com${pathname}`),
    env: {
      ASSETS: {
        fetch: async (request) => new Response(new URL(request.url).pathname, { status: 200 }),
      },
    },
  };
}

async function renderedContext(pathname, snapshot = null) {
  const index = await readFile(new URL("dist/index.html", ROOT), "utf8");
  return {
    request: new Request(`https://octocounts.com${pathname}`),
    env: {
      SEO_API_BASE: "https://api.test",
      ASSETS: {
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          if (path === "/github-trending.json" && snapshot) return Response.json(snapshot);
          return new Response(index, { status: 200, headers: { "content-type": "text/html" } });
        },
      },
    },
  };
}

// Serves the real build outputs the home route depends on: dist/home.html and
// dist/home-zh.html for the prerendered variants, dist/index.html for the SPA
// shell fallback. `missingHome` simulates a deploy that lost its prerendered
// assets.
async function homeAssetContext(pathname, { missingHome = false } = {}) {
  const index = await readFile(new URL("dist/index.html", ROOT), "utf8");
  const files = missingHome ? {} : {
    "/home.html": await readFile(new URL("dist/home.html", ROOT), "utf8"),
    "/home-zh.html": await readFile(new URL("dist/home-zh.html", ROOT), "utf8"),
  };
  return {
    request: new Request(`https://octocounts.com${pathname}`),
    env: {
      ASSETS: {
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          if (files[path] !== undefined) return new Response(files[path], { status: 200, headers: { "content-type": "text/html" } });
          if (path === "/") return new Response(index, { status: 200, headers: { "content-type": "text/html" } });
          return new Response("not found", { status: 404 });
        },
      },
    },
  };
}

test("legacy documentation .html URLs permanently redirect to extensionless canonicals", async () => {
  for (const [slug, canonical] of docs) {
    const response = await onRequest(requestContext(`/docs/${slug}.html`));
    assert.equal(response.status, 308);
    assert.equal(response.headers.get("location"), canonical);
  }
});

test("every static .html asset path redirects to its extensionless canonical", async () => {
  for (const [pathname, canonical] of [
    ["/about.html", "https://octocounts.com/about"],
    ["/contact.html", "https://octocounts.com/contact"],
    ["/privacy.html", "https://octocounts.com/privacy"],
    ["/research.html", "https://octocounts.com/research"],
    ["/index.html", "https://octocounts.com/"],
    ["/docs/faq.html?x=1", "https://octocounts.com/docs/faq?x=1"],
  ]) {
    const response = await onRequest(requestContext(pathname));
    assert.equal(response.status, 308, pathname);
    assert.equal(response.headers.get("location"), canonical, pathname);
  }
  // The error document itself is not a canonical page; it must keep serving
  // with its 404 status instead of redirecting.
  const errorDoc = await onRequest(requestContext("/404.html"));
  assert.notEqual(errorDoc.status, 308);
});

test("legacy launch-kit URLs permanently redirect to the extension guide", async () => {
  for (const [pathname, canonical] of [
    ["/launch-kit", "https://octocounts.com/#extension"],
    ["/launch-kit.html", "https://octocounts.com/#extension"],
    ["/launch-kit/?lang=zh", "https://octocounts.com/?lang=zh#extension"],
  ]) {
    const response = await onRequest(requestContext(pathname));
    assert.equal(response.status, 308);
    assert.equal(response.headers.get("location"), canonical);
  }

  const launchKit = await readFile(new URL("../../docs/launch-kit.html", import.meta.url), "utf8");
  assert.match(launchKit, /Chrome Web Store/);
});
test("www redirects to the apex and preview hosts cannot be indexed", async () => {
  const www = requestContext("/recent?page=2&source=test");
  www.request = new Request("https://www.octocounts.com/recent?page=2&source=test");
  const redirect = await onRequest(www);
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("location"), "https://octocounts.com/recent?page=2&source=test");

  for (const hostname of ["project.pages.dev", "preview.example.com"]) {
    const preview = requestContext("/privacy");
    preview.request = new Request(`https://${hostname}/privacy`);
    const response = await onRequest(preview);
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
  }
  const local = requestContext("/privacy");
  local.request = new Request("http://localhost:8788/privacy");
  assert.equal((await onRequest(local)).headers.get("x-robots-tag"), null);
});

test("trailing-slash URLs permanently redirect to the slash-free canonical", async () => {
  for (const [pathname, expected] of [
    ["/github/huanglizhuo/OctoCounts/", "https://octocounts.com/github/huanglizhuo/OctoCounts"],
    ["/compare/react-vs-vue/", "https://octocounts.com/compare/react-vs-vue"],
    ["/trending/", "https://octocounts.com/trending"],
    ["/badges/", "https://octocounts.com/badges"],
    ["/docs/faq/?foo=bar", "https://octocounts.com/docs/faq?foo=bar"],
  ]) {
    const response = await onRequest(requestContext(pathname));
    assert.equal(response.status, 308, pathname);
    assert.equal(response.headers.get("location"), expected, pathname);
  }
  // The root path itself must not redirect: "/" already has no trailing
  // content to strip, and stripping it would loop.
  const root = await onRequest(requestContext("/"));
  assert.notEqual(root.status, 308);
});

test("renamed repository URLs permanently redirect to the current canonical report", async () => {
  for (const path of [
    "/github/huanglizhuo/OctoCount",
    "/github/huanglizhuo/OctoCount/tree/main",
  ]) {
    const response = await onRequest(requestContext(path));
    assert.equal(response.status, 308);
    assert.equal(response.headers.get("location"), `https://octocounts.com/github/huanglizhuo/OctoCounts${path.endsWith("/tree/main") ? "/tree/main" : ""}`);
  }
});

test("legacy query report URLs permanently redirect to clean public report paths", async () => {
  const response = await onRequest(requestContext("/?q=https%3A%2F%2Fgithub.com%2Fhuanglizhuo%2FQwenASR&ref=main"));
  assert.equal(response.status, 308);
  assert.equal(response.headers.get("location"), "https://octocounts.com/github/huanglizhuo/QwenASR/tree/main");

  const commitResponse = await onRequest(requestContext("/?url=https%3A%2F%2Fgithub.com%2Focto-org%2Frepo.git&ref=abcdef1"));
  assert.equal(commitResponse.status, 308);
  assert.equal(commitResponse.headers.get("location"), "https://octocounts.com/github/octo-org/repo/commit/abcdef1");
});

test("extensionless documentation URLs are served directly", async () => {
  for (const [slug] of docs) {
    const response = await onRequest(requestContext(`/docs/${slug}`));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), `/docs/${slug}`);
  }
});

test("the nginx deployment serves canonical docs and redirects legacy paths", async () => {
  const nginx = await readFile(new URL("nginx.conf", ROOT), "utf8");
  for (const [slug] of docs) {
    assert.match(nginx, new RegExp(`location = /docs/${slug} \\{`));
    assert.match(nginx, new RegExp(`try_files /docs/${slug}\\.html =404;`));
    assert.match(nginx, new RegExp(`location = /docs/${slug}\\.html \\{ return 308 /docs/${slug}; \\}`));
  }
});

test("documentation canonical, Open Graph, and JSON-LD URLs agree", async () => {
  for (const [slug, canonical] of docs) {
    const html = await readFile(new URL(`public/docs/${slug}.html`, ROOT), "utf8");
    assert.match(html, new RegExp(`<link rel="canonical" href="${canonical}"`));
    assert.match(html, new RegExp(`<meta property="og:url" content="${canonical}"`));
    assert.match(html, new RegExp(`"mainEntityOfPage": "${canonical}"`));
  }
});

test("homepage schema describes the web app and extension separately", async () => {
  const extensionPackage = JSON.parse(await readFile(EXTENSION_PACKAGE, "utf8"));
  const html = await readFile(new URL("dist/index.html", ROOT), "utf8");
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((match) => JSON.parse(match[1]));
  // The homepage ships one entity @graph, not loose blocks.
  assert.equal(blocks.length, 1);
  const nodes = blocks.flatMap((block) => (Array.isArray(block["@graph"]) ? block["@graph"] : [block]));
  const app = nodes.find((node) => node["@type"] === "WebApplication");
  const extension = nodes.find((node) => node["@id"] === "https://octocounts.com/#extension");
  const website = nodes.find((node) => node["@type"] === "WebSite");
  const author = nodes.find((node) => node["@type"] === "Person");
  assert.equal(extension.softwareVersion, extensionPackage.version);
  assert.equal(extension.operatingSystem, "Any");
  assert.match(extension.browserRequirements, /Chrome, Edge, or Firefox/);
  assert.equal(extension.downloadUrl.length, 3);
  assert.equal(extension.screenshot, "https://octocounts.com/octocounts-light-card.webp");
  for (const key of ["softwareVersion", "downloadUrl", "screenshot", "datePublished"]) assert.equal(app[key], undefined, key);
  assert.equal(app.offers.price, "0");
  // WebSite.publisher links the site to the Organization by @id.
  assert.deepEqual(website.publisher, { "@id": "https://octocounts.com/#organization" });
  assert.equal(website.potentialAction, undefined, "repository analysis is not site search");
  assert.equal(website.dateModified, undefined, "no hardcoded site-wide freshness claim");
  assert.equal(author.image, undefined, "a promotional card is not an author portrait");
  assert.doesNotMatch(html, /__EXTENSION_VERSION__/);
});

test("donut center number cannot overlap the ring", async () => {
  const styles = await readFile(new URL("src/styles.css", ROOT), "utf8");
  // The center number sizes from the ring (container query), never the
  // viewport, and clips instead of painting over the ring segments.
  const wrap = styles.match(/\.donut-wrap\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(wrap, /container-type:\s*inline-size/);
  const center = styles.match(/\.donut-center strong\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(center, /font-size:\s*clamp\(20px, 13cqw, 36px\)/);
  assert.match(center, /overflow:\s*hidden/);
});

test("performance assets avoid blocked inline fonts and oversized previews", async () => {
  const html = await readFile(new URL("index.html", ROOT), "utf8");
  const styles = await readFile(new URL("src/styles.css", ROOT), "utf8");
  const extensionSection = await readFile(new URL("src/BrowserExtensionSection.tsx", ROOT), "utf8");
  // App tree lives in src/App.tsx since the S1 prerender split (main.tsx is
  // the client entry: createRoot/hydrateRoot only).
  const main = await readFile(new URL("src/App.tsx", ROOT), "utf8");
  const badges = await readFile(new URL("src/badges.tsx", ROOT), "utf8");
  const topbar = await readFile(new URL("src/Topbar.tsx", ROOT), "utf8");

  assert.match(html, /preconnect" href="https:\/\/api\.octocounts\.com"/);
  // Font preloads must match what the first screen actually renders in
  // JetBrains Mono: exactly the 700 weight (the topbar brand wordmark). No
  // CSS rule renders mono at 800 — the hero h1's font-weight:800 sits on the
  // system sans stack — so an 800 preload was ~20.7 KiB of unused critical
  // weight. Pin the preload set to the one critical face so a future
  // dead preload fails here instead of shipping.
  const fontPreloads = html.match(/<link rel="preload" as="font"[^>]*>/g) ?? [];
  assert.equal(fontPreloads.length, 1, `expected exactly the 700 font preload, got: ${fontPreloads.join(" ")}`);
  assert.match(fontPreloads[0] ?? "", /\/fonts\/jetbrains-mono-700-latin\.woff2/);
  assert.match(html, /new URLSearchParams\(location.search\).get\("theme"\)/);
  assert.match(html, /localStorage\.getItem\("octocounts\.theme"\)/);
  assert.doesNotMatch(html, /\/boot\.js/);
  assert.doesNotMatch(html, /octocounts-(?:light|dark)-card\.webp" as="image"/);
  assert.doesNotMatch(styles, /data:font/);
  // Pipeline is now static: avoid an always-running decorative animation.
  assert.doesNotMatch(styles, /@keyframes pipe-packet/);
  assert.doesNotMatch(styles, /animation:\s*pipe-packet/);
  assert.match(extensionSection, /card-768\.webp 768w/);
  assert.match(extensionSection, /loading="lazy" width="1280" height="800"/);
  assert.match(topbar, /octocounts-logo-96\.webp/);
  assert.match(badges, /width="180" height="20"/);
  assert.match(main, /path\.startsWith\("\/github\/"\)/);
  assert.doesNotMatch(main, /gitlab/i);
  assert.match(main, /if \(!isPublicReportPath\) \{[\s\S]*?applyPageMetadata\(\{[\s\S]*?return;/);
  // Charts render eagerly (no DeferredContent) by design: they're the primary
  // above-the-fold content once a report loads, not a below-the-fold extra.
  // The report stack lives in src/report/Runner.tsx since the restructure:
  // the full report leads with its numbers before actions and policy.
  const runner = await readFile(new URL("src/report/Runner.tsx", ROOT), "utf8");
  assert.match(
    runner,
    /isDemo \? \(\s*<>\s*<Summary stats=\{report\.total\} report=\{report\} \/>\s*<Charts report=\{report\} variant="demo" \/>/,
    "demo branch renders Summary directly above Charts",
  );
  assert.match(
    runner,
    /\) : \(\s*<>\s*<Summary stats=\{report\.total\} report=\{report\}[\s\S]*?\/>\s*<ReportActions[\s\S]*?\/>\s*<Suspense fallback=\{<LazySectionFallback[\s\S]*?<CountingPolicyCard report=\{report\} onEditOptions=\{onEditOptions\}[\s\S]*?\/>\s*<\/Suspense>[\s\S]*?<Charts report=\{report\} variant="full" \/>/,
    "full branch renders Summary before ReportActions and Charts",
  );
  // The homepage embeds no full tool forms anymore (T9): compare and diff are
  // whole-click cards into their own pages, and nothing lazy-loads them here.
  assert.doesNotMatch(main, /<CompareRepos|<DiffRefs|<BadgeBuilder|<BadgeWall/);
  assert.match(main, /className="developer-tools tools-grid"/);
});

test("paper panels stay flat and advanced option checkboxes use the theme UI", async () => {
  const styles = await readFile(new URL("src/styles.css", ROOT), "utf8");

  assert.match(styles, /html\[data-scheme="paper"\]\s*\{[\s\S]*?--terminal-shadow:\s*0 0 0 1px[\s\S]*?inset;/);
  assert.match(styles, /\.analysis-options-grid input:not\(\[type="checkbox"\]\)/);
  assert.match(styles, /\.analysis-toggles input\[type="checkbox"\]\s*\{[\s\S]*?appearance:\s*none;/);
  assert.match(styles, /\.analysis-toggles input\[type="checkbox"\]:checked\s*\{[\s\S]*?background:\s*var\(--accent\);/);
});

test("responsive navigation and the two-mode theme control avoid orphaned UI", async () => {
  const styles = await readFile(new URL("src/styles.css", ROOT), "utf8");
  const main = await readFile(new URL("src/App.tsx", ROOT), "utf8");
  const scheme = await readFile(new URL("src/scheme.tsx", ROOT), "utf8");
  const types = await readFile(new URL("src/types.ts", ROOT), "utf8");

  const english = await readFile(new URL("src/locales/en.json", ROOT), "utf8");
  const chinese = await readFile(new URL("src/locales/zh.json", ROOT), "utf8");

  assert.match(types, /type Scheme = "matrix" \| "paper"/);
  assert.doesNotMatch(`${styles}\n${main}\n${types}\n${english}\n${chinese}`, /amber/i);
  assert.match(scheme, /onClick=\{\(\) => setScheme\(isNight \? "paper" : "matrix"\)\}/);
  assert.match(scheme, /aria-pressed=\{isNight\}/);
  assert.match(styles, /@media \(max-width: 1180px\)\s*\{[\s\S]*?\.topbar\s*\{[\s\S]*?max-height: none;/);
  assert.match(styles, /\.report-index-grid\s*\{[\s\S]*?display: flex;[\s\S]*?flex-wrap: wrap;/);
  assert.match(styles, /\.report-index-link\s*\{[\s\S]*?flex: 1 1 180px;/);
});

test("language colors meet the matrix contrast threshold and the paper ink floor", async () => {
  const source = await readFile(new URL("src/colorContrast.ts", ROOT), "utf8");
  const compiled = await transform(source, { loader: "ts", format: "esm", target: "es2020" });
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(compiled.code).toString("base64")}`;
  const { contrastRatio, MIN_GRAPHIC_CONTRAST, parseHexColor, visibleLanguageColor } = await import(moduleUrl);
  const matrixSurface = [20, 27, 23];

  for (const color of ["#000080", "#292929", "#083FA1"]) {
    const adjusted = visibleLanguageColor(color, "matrix");
    assert.ok(contrastRatio(parseHexColor(adjusted), matrixSurface) >= MIN_GRAPHIC_CONTRAST);
  }

  // Paper (light scheme): near-black swatches are lifted to the theme's dim
  // ink lightness (.25) instead of printing as raw black blocks, hue and
  // saturation intact; colors already at or above the floor pass through.
  assert.equal(visibleLanguageColor("#000000", "paper"), "#404040");
  assert.equal(visibleLanguageColor("#292929", "paper"), "#404040");
  assert.equal(visibleLanguageColor("#001100", "paper"), "#008000");
  assert.equal(visibleLanguageColor("#000080", "paper"), "#000080");
  assert.equal(visibleLanguageColor("#083FA1", "paper"), "#083FA1");
});

test("static and Pages Function responses apply production security headers", async () => {
  const headers = await readFile(new URL("public/_headers", ROOT), "utf8");
  const response = await onRequest(await renderedContext("/trending", {
    source: "https://github.com/trending",
    generatedAt: "2026-07-15T02:17:00Z",
    date: "2026-07-15",
    repositories: [],
  }));

  for (const path of ["/docs", "/research", "/about", "/contact", "/privacy"]) {
    assert.ok(headers.includes(`${path}\n  Cache-Control: public, max-age=3600`), `${path} needs its own cache rule`);
  }
  assert.ok(headers.includes("/zh/llms.txt\n  Content-Type: text/plain; charset=utf-8\n  Cache-Control: public, max-age=3600"));
  for (const value of [
    "/fonts/*\n  Cache-Control: public, max-age=31536000, immutable",
    "/octocounts-*.webp\n  Cache-Control: public, max-age=86400, stale-while-revalidate=86400",
    "Strict-Transport-Security: max-age=63072000; includeSubDomains; preload",
    "Cross-Origin-Opener-Policy: same-origin",
  ]) assert.ok(headers.includes(value));
  assert.equal(response.headers.get("strict-transport-security"), "max-age=63072000; includeSubDomains; preload");
  assert.equal(response.headers.get("cross-origin-opener-policy"), "same-origin");
  const csp = response.headers.get("content-security-policy");
  // Compute the boot-script hash from the same dist/index.html the browser
  // executes, so the CSP constant in [[path]].js can never drift from the
  // script it pins (the hash was once hardcoded here and rotted).
  const { createHash } = await import("node:crypto");
  const builtIndex = await readFile(new URL("dist/index.html", ROOT), "utf8");
  const bootScript = builtIndex.match(/<script>([\s\S]*?)<\/script>/)[1];
  const bootHash = createHash("sha256").update(bootScript).digest("base64");
  assert.ok(csp.includes(`'sha256-${bootHash}'`), `CSP must pin the built boot script hash ${bootHash}: ${csp}`);
  // The nonce was removed: nothing ever consumed it and cached HTML replayed
  // the same nonce, defeating its purpose. The pinned boot-script hash remains.
  assert.doesNotMatch(csp, /'nonce-/);
  assert.match(csp, /cloud\.umami\.is/);
  assert.match(csp, /gateway\.umami\.is/);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
  assert.doesNotMatch(response.headers.get("cache-control"), /no-transform/);
});

test("Pages static HTML uses a strict CSP without disabling compression transforms", async () => {
  const response = await onRequest({
    request: new Request("https://octocounts.com/privacy"),
    env: {
      ASSETS: {
        fetch: async () => new Response("<!doctype html><title>OctoCounts</title>", {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "public, max-age=0, must-revalidate",
          },
        }),
      },
    },
  });

  assert.equal(response.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  assert.doesNotMatch(response.headers.get("content-security-policy"), /'nonce-/);
  assert.doesNotMatch(response.headers.get("content-security-policy"), /script-src[^;]*'unsafe-inline'/);
});

test("homepage source and the repository launch kit retain the released Edge add-on", async () => {
  const homepage = await readFile(new URL("index.html", ROOT), "utf8");
  const launchKit = await readFile(new URL("../../docs/launch-kit.html", import.meta.url), "utf8");
  assert.ok(homepage.includes(EDGE_ADD_ON_URL));
  assert.ok(launchKit.includes(EDGE_ADD_ON_URL));
});

test("production frontend image includes the extension version source", async () => {
  const dockerfile = await readFile(new URL("Dockerfile", ROOT), "utf8");
  const compose = await readFile(new URL("../../docker-compose.yml", import.meta.url), "utf8");
  const workflow = await readFile(new URL("../../.github/workflows/build-images.yml", import.meta.url), "utf8");

  assert.match(dockerfile, /COPY frontend\/package\.json frontend\/package-lock\.json \.\//);
  assert.ok(dockerfile.includes("COPY frontend ./"));
  assert.match(dockerfile, /COPY extension\/package\.json \/extension\/package\.json/);
  assert.match(compose, /web:\s+build:\s+context: \.\s+dockerfile: frontend\/Dockerfile/);
  assert.match(workflow, /name: web\s+context: \.\s+dockerfile: \.\/frontend\/Dockerfile/);
});

test("static and generated sitemaps use extensionless documentation URLs", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json([]);
  let generatedXml;
  try {
    const generatedSitemap = await onRequest(requestContext("/sitemap-static.xml"));
    generatedXml = await generatedSitemap.text();
  } finally {
    globalThis.fetch = originalFetch;
  }

  for (const [slug, canonical] of docs) {
    assert.match(generatedXml, new RegExp(`<loc>${canonical}</loc>`));
    assert.doesNotMatch(generatedXml, new RegExp(`/docs/${slug}\\.html`));
  }
  assert.doesNotMatch(generatedXml, /<changefreq>|<priority>/);
});

test("report SSR replaces homepage schema and fallback content", async () => {
  const report = {
    provider: "github",
    owner: "octo-org",
    repo: "octo-repo",
    repoFullName: "octo-org/octo-repo",
    htmlUrl: "https://github.com/octo-org/octo-repo",
    publicPath: "/github/octo-org/octo-repo",
    canonicalUrl: "https://octocounts.com/github/octo-org/octo-repo",
    title: "octo-org/octo-repo: 20,000 lines of code | OctoCounts",
    description: "Source line count for octo-org/octo-repo.",
    citation: "Counted at commit abcdef123456.",
    generatedAt: "2026-07-15T00:00:00Z",
    refName: "main",
    commitSha: "abcdef1234567890abcdef1234567890abcdef12",
    tokeiVersion: "13.0.0",
    durationMs: 100,
    stars: 5000,
    total: { files: 100, lines: 20000, code: 15000, comments: 3000, blanks: 2000 },
    topLanguage: { name: "Rust", code: 12000, percent: 80 },
    languages: [{ name: "Rust", stats: { files: 80, lines: 16000, code: 12000, comments: 2500, blanks: 1500 } }],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => Response.json(new URL(url).pathname === "/api/seo/related" ? { reports: [] } : report);
  try {
    const response = await onRequest(await renderedContext("/github/octo-org/octo-repo"));
    const html = await response.text();
    // SSR facts render inside #root as visible HTML (replaced on hydration),
    // not inside a noscript block, inside a <main> landmark so the pre-JS
    // page has one.
    assert.equal((html.match(/<noscript>/g) ?? []).length, 0);
    assert.match(html, /<div id="root"><main id="main" class="oc-ssr"><section>/);
    assert.equal((html.match(/<main[ >]/g) ?? []).length, 1);
    // The counted source is one click away without JavaScript.
    assert.match(html, /Source: <a href="https:\/\/github\.com\/octo-org\/octo-repo">octo-org\/octo-repo on GitHub<\/a> &middot; counted commit <a href="https:\/\/github\.com\/octo-org\/octo-repo\/tree\/[a-f0-9]+">[a-f0-9]{7,40}<\/a>/);
    assert.match(response.headers.get("server-timing") ?? "", /report;dur=[\d.]+/);
    assert.equal((html.match(/<h1[ >]/g) ?? []).length, 1);
    assert.equal((html.match(/type="application\/ld\+json"/g) ?? []).length, 1);
    assert.match(html, /Repository size insights/);
    assert.match(html, /"@type":"Dataset"/);
    assert.match(html, /"@type":"BreadcrumbList"/);
    assert.doesNotMatch(html, /"@type":"FAQPage"/);
    // SSR prose may include an FAQ, but it is absent from the interactive report.
    assert.doesNotMatch(html, /id="octocounts-citation"|OctoCounts produced this report/);
    const graph = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1])["@graph"];
    const dataset = graph.find((node) => node["@type"] === "Dataset");
    const source = graph.find((node) => node["@type"] === "SoftwareSourceCode");
    assert.equal(dataset.speakable, undefined);
    assert.deepEqual(Object.fromEntries(dataset.variableMeasured.map(({ name, value }) => [name, value])), { ...report.total, languages: report.languages.length });
    assert.equal(source.dateModified, undefined, "analysis time is not source modification time");
    assert.equal(source.version, report.commitSha);
    assert.equal(source.url, `${report.htmlUrl}/tree/${report.commitSha}`);
    assert.deepEqual(dataset.isBasedOn, { "@id": source["@id"] });
    assert.doesNotMatch(html, /"@type":"WebApplication"/);
    assert.doesNotMatch(html, /OctoCounts: count lines of code in GitHub repositories<\/h1>/);
    // Only comparisons that include this repository are linked.
    assert.doesNotMatch(html, /\/compare\/rust-vs-go/);
    assert.equal(response.headers.get("cache-control"), "public, max-age=60, s-maxage=86400, stale-while-revalidate=3600");
    // First paint needs only the document: the shell's stylesheet is inline,
    // and the OG card (the LCP element) is not queued behind modulepreloads
    // or the topbar's font, which this server-rendered page does not show.
    assert.match(html, /<style>@font-face/);
    assert.doesNotMatch(html, /rel="stylesheet"/);
    assert.doesNotMatch(html, /rel="modulepreload"/);
    assert.doesNotMatch(html, /rel="preload" as="font"/);
    assert.match(html, /<script type="module" crossorigin src="\/assets\/index-[^"]+\.js"><\/script>/);
    // The OG image preload sits right after the API preconnect (before the
    // inline stylesheet) and carries crossorigin to match the <img>.
    assert.match(html, /<link rel="preload" as="image" href="https:\/\/api\.test\/og\/github\/octo-org\/octo-repo" crossorigin="anonymous" fetchpriority="high" \/>/);
    assert.ok(html.indexOf('as="image"') < html.indexOf("<style>"));
    assert.ok(html.indexOf('rel="preconnect"') < html.indexOf('as="image"'));
    assert.match(html, /<img src="https:\/\/api\.test\/og\/github\/octo-org\/octo-repo" width="1200" height="630" alt="[^"]+" crossorigin="anonymous" fetchpriority="high" \/>/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("trending SSR publishes a stable canonical collection from the daily snapshot", async () => {
  const snapshot = {
    source: "https://github.com/trending",
    period: "daily",
    generatedAt: "2026-07-15T02:17:00Z",
    date: "2026-07-15",
    repositories: [{
      rank: 1,
      owner: "octo-org",
      name: "octo-repo",
      fullName: "octo-org/octo-repo",
      description: "A useful repository.",
      language: "Rust",
      starsToday: 1234,
      totalStars: 12345,
      htmlUrl: "https://github.com/octo-org/octo-repo",
      publicPath: "/github/octo-org/octo-repo",
    }],
  };
  const response = await onRequest(await renderedContext("/trending", snapshot));
  const html = await response.text();
  assert.match(html, /<link rel="canonical" href="https:\/\/octocounts.com\/trending"/);
  assert.match(html, /octo-org\/octo-repo/);
  assert.match(visibleText(html), /Stars today \+ 1,234/);
  assert.match(html, /"@type":"CollectionPage"/);
  assert.match(html, /"datePublished":"2026-07-15"/);
  assert.equal((html.match(/<h1[ >]/g) ?? []).length, 1);
  assert.equal(response.headers.get("cache-control"), "public, s-maxage=3600, stale-while-revalidate=86400");
});

test("trending HTML, markdown and RSS share validated SLOC and report dates", async () => {
  const snapshot = {
    ...EMPTY_TRENDING,
    repositories: [
      { code: 24800, generatedAt: "2026-10-27T02:17:00Z", reportId: "a".repeat(64) },
      { code: 0, generatedAt: "2026-10-26T02:17:00Z", reportId: "b".repeat(64) },
      null,
      { code: -1, generatedAt: "2026-10-27T02:17:00Z" },
      { code: 42, generatedAt: "invalid" },
    ].map((sloc, index) => ({
      rank: index + 1, fullName: `octo/repo-${index}`, publicPath: `/github/octo/repo-${index}`,
      description: "A repository.", language: "Rust", starsToday: 1234, sloc,
    })),
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ reports: [] });
  try {
    for (const path of ["/trending", "/trending.md", "/trending.xml"]) {
      const response = await onRequest(await renderedContext(path, snapshot));
      assert.equal(response.status, 200);
      const body = await response.text();
      if (path === "/trending") {
        assert.match(visibleText(body), /SLOC 24,800 24,800 Counted 2026-10-27/);
        assert.match(visibleText(body), /SLOC 0 0 Counted 2026-10-26/);
      } else {
        assert.match(body, /24,800 SLOC; counted 2026-10-27/);
        assert.match(body, /0 SLOC; counted 2026-10-26/);
      }
      assert.ok(body.includes("/github/octo/repo-0"));
      assert.doesNotMatch(body, /[?&]reportId=/);
      assert.equal((body.match(path === "/trending" ? /class="trending-missing"/g : /SLOC: no count available/g) ?? []).length, 3);
      assert.doesNotMatch(body, /-1 SLOC|42 SLOC|counted invalid/);
      assert.ok(body.indexOf("octo/repo-0") < body.indexOf("octo/repo-1"));
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("trending bootstrap safely embeds the same snapshot and labels stale data", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ reports: [] }));
  t.mock.method(Date, "now", () => Date.parse("2026-11-04T00:00:00Z"));
  const snapshot = { ...EMPTY_TRENDING, repositories: [{
    rank: 1, fullName: "octo/repo", publicPath: "/github/octo/repo", starsToday: 1, language: null,
    description: '</script><script>alert("unsafe")</script>',
  }] };
  const html = await (await onRequest(await renderedContext("/trending", snapshot))).text();
  const data = html.match(/<script type="application\/json" id="octocounts-explore-bootstrap">([\s\S]*?)<\/script>/)[1];
  assert.deepEqual(JSON.parse(data).seeds["octocounts-trending-data"], snapshot);
  assert.ok(data.includes("\\u003c/script>"));
  assert.ok(!html.includes('<script>alert("unsafe")</script>'));
  assert.match(html, /role="status">Trending update delayed/);
  assert.doesNotMatch(html, /<h1>[^<]*today/);
  const markdown = await (await onRequest(await renderedContext("/trending.md", snapshot))).text();
  assert.match(markdown, /Trending update delayed/);
  const fresh = { ...snapshot, generatedAt: "2026-11-03T20:00:00Z", date: "2026-11-03" };
  const freshHtml = await (await onRequest(await renderedContext("/trending", fresh))).text();
  assert.doesNotMatch(freshHtml, /Trending update delayed/);
});

// Repository owners write Trending descriptions; String.replace would read
// these as splice directives if the SSR passed them as replacement strings.
test("trending SSR renders dollar patterns in third-party descriptions literally", async () => {
  const description = "Costs $` to run, $& more, $' less, $$ total";
  const snapshot = {
    source: "https://github.com/trending",
    period: "daily",
    generatedAt: "2026-07-15T02:17:00Z",
    date: "2026-07-15",
    repositories: [{
      rank: 1, owner: "octo-org", name: "octo-repo", fullName: "octo-org/octo-repo", description,
      language: "Rust", starsToday: 1, totalStars: 2,
      htmlUrl: "https://github.com/octo-org/octo-repo", publicPath: "/github/octo-org/octo-repo",
    }],
  };
  const html = await (await onRequest(await renderedContext("/trending", snapshot))).text();
  assert.ok(html.includes("Costs $` to run, $&amp; more, $&#x27; less, $$ total"), "description must survive verbatim");
  assert.equal((html.match(/<\/head>/g) ?? []).length, 1);
  assert.equal((html.match(/<div id="root" data-oc-ssr="explore" data-oc-hydrate="explore"[^>]*>/g) ?? []).length, 1);
});

test("generated sitemap gives Trending and reports only truthful lastmod values", async () => {
  const snapshot = {
    source: "https://github.com/trending",
    period: "daily",
    generatedAt: "2026-07-15T02:17:00Z",
    date: "2026-07-15",
    repositories: [],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json([{ loc: "https://octocounts.com/github/octo/repo", lastmod: "2026-07-14" }]);
  try {
    const staticXml = await (await onRequest(await renderedContext("/sitemap-static.xml", snapshot))).text();
    assert.match(staticXml, /<loc>https:\/\/octocounts\.com\/trending<\/loc>\s*<lastmod>2026-07-15<\/lastmod>/);
    assert.doesNotMatch(staticXml, /<changefreq>|<priority>/);

    const reportsXml = await (await onRequest(await renderedContext("/sitemap-reports-1.xml", snapshot))).text();
    assert.match(reportsXml, /<loc>https:\/\/octocounts\.com\/github\/octo\/repo<\/loc>\s*<lastmod>2026-07-14<\/lastmod>/);
    assert.doesNotMatch(reportsXml, /<changefreq>|<priority>/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("report sitemap drops sub-floor analyses while keeping real ones", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json([
    { loc: "https://octocounts.com/github/octo/tiny", lastmod: "2026-07-14", total: { files: 2, lines: 40, code: 30 } },
    { loc: "https://octocounts.com/github/octo/real", lastmod: "2026-07-14", total: { files: 120, lines: 900, code: 800 } },
    { loc: "https://octocounts.com/github/octo/flat-tiny", lastmod: "2026-07-14", totalFiles: 1, totalLines: 10, totalCode: 8 },
    // No totals at all: absence of data is not proof of an empty analysis.
    { loc: "https://octocounts.com/github/octo/untotaled", lastmod: "2026-07-14" },
    { loc: "https://octocounts.com/github/octo/empty", lastmod: "2026-07-14", total: { files: 0, lines: 0, code: 0 } },
  ]);
  try {
    const xml = await (await onRequest(await renderedContext("/sitemap-reports-1.xml"))).text();
    assert.match(xml, /<loc>https:\/\/octocounts\.com\/github\/octo\/real<\/loc>/);
    assert.match(xml, /<loc>https:\/\/octocounts\.com\/github\/octo\/untotaled<\/loc>/);
    assert.doesNotMatch(xml, /octo\/tiny/);
    assert.doesNotMatch(xml, /octo\/flat-tiny/);
    assert.doesNotMatch(xml, /octo\/empty/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a report below the indexable file floor answers 404 like a missing report", async () => {
  const report = {
    provider: "github",
    owner: "octo-org",
    repo: "octo-repo",
    repoFullName: "octo-org/octo-repo",
    htmlUrl: "https://github.com/octo-org/octo-repo",
    publicPath: "/github/octo-org/octo-repo",
    canonicalUrl: "https://octocounts.com/github/octo-org/octo-repo",
    title: "octo-org/octo-repo: 30 lines of code | OctoCounts",
    description: "Source line count for octo-org/octo-repo.",
    citation: "Counted at commit abcdef123456.",
    generatedAt: "2026-07-15T00:00:00Z",
    refName: "main",
    commitSha: "abcdef1234567890abcdef1234567890abcdef12",
    tokeiVersion: "13.0.0",
    durationMs: 100,
    total: { files: 2, lines: 40, code: 30, comments: 5, blanks: 5 },
    topLanguage: { name: "Rust", code: 30, percent: 100 },
    languages: [{ name: "Rust", stats: { files: 2, lines: 40, code: 30, comments: 5, blanks: 5 } }],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(report);
  try {
    const response = await onRequest(await renderedContext("/github/octo-org/octo-repo"));
    assert.equal(response.status, 404);
    const html = await response.text();
    // The fallback shell still boots the SPA (the interactive tool keeps the
    // analysis reachable); no thin-report facts are published for indexing.
    assert.doesNotMatch(html, /30 lines of code/);
    const markdown = await onRequest(await renderedContext("/github/octo-org/octo-repo?format=md"));
    assert.equal(markdown.status, 404);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("compare and diff pages carry tool schema with merged author and breadcrumbs", async () => {
  for (const path of ["/compare", "/diff"]) {
    const response = await onRequest(await renderedContext(path));
    const html = await response.text();
    // Assert on the JSON-LD script only: the shell's HTML comments discuss
    // the no-aggregateRating-yet policy by name and would false-positive.
    const jsonLd = html.match(/<script type="application\/ld\+json">([^<]*)<\/script>/)?.[1] ?? "";
    assert.ok(jsonLd, `${path} carries a JSON-LD block`);
    assert.match(jsonLd, /"@type":"WebApplication"/, path);
    assert.match(jsonLd, /"applicationCategory":"DeveloperApplication"/, path);
    assert.match(jsonLd, /"price":"0"/, path);
    assert.match(jsonLd, /"@type":"BreadcrumbList"/, path);
    // Visible facts only: no invented ratings or usage counts.
    assert.doesNotMatch(jsonLd, /aggregateRating|ratingCount|installCount/i, path);
  }
});

test("list and trending pages carry breadcrumbs in their existing JSON-LD", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ reports: [] });
  try {
    for (const path of ["/recent", "/popular"]) {
      const html = await (await onRequest(await renderedContext(path))).text();
      assert.match(html, /"@type":"BreadcrumbList"/, path);
    }
    const trending = await (await onRequest(await renderedContext("/trending", {
      source: "https://github.com/trending",
      generatedAt: "2026-07-15T02:17:00Z",
      date: "2026-07-15",
      repositories: [],
    }))).text();
    assert.match(trending, /"@type":"BreadcrumbList"/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("sitemap index lists the child sitemaps and keeps text assets out of every sitemap", async () => {
  const originalFetch = globalThis.fetch;
  __resetCompareExistenceCacheForTests();
  globalThis.fetch = async (url, init) => {
    const request = new URL(url);
    if (request.pathname === "/api/seo/sitemap") {
      return Response.json([{ loc: "https://octocounts.com/github/octo/repo", lastmod: "2026-07-14" }]);
    }
    if (init?.method === "POST" && request.pathname === "/api/seo/repos-indexable") {
      const body = JSON.parse(init.body);
      return Response.json({ repos: body.repos });
    }
    if (request.pathname === "/api/seo/languages") {
      return Response.json({ minRepositories: 25, leaderboardSize: 100, languages: [
        { language: "Rust", slug: "rust", repositories: 30, code: 1000, lines: 1200, lastReportAt: "2026-08-02T03:04:05Z" },
        { language: "Go", slug: "go", repositories: 30, code: 900, lines: 1100, lastReportAt: "2026-09-01T03:04:05Z" },
      ] });
    }
    return Response.json([]);
  };
  try {
    const indexXml = await (await onRequest(await renderedContext("/sitemap.xml", {
      source: "https://github.com/trending",
      generatedAt: "2026-07-15T02:17:00Z",
      date: "2026-07-15",
      repositories: [],
    }))).text();
    assert.match(indexXml, /<sitemapindex xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
    assert.match(indexXml, /<loc>https:\/\/octocounts\.com\/sitemap-static\.xml<\/loc>/);
    assert.match(indexXml, /<loc>https:\/\/octocounts\.com\/sitemap-compare\.xml<\/loc>/);
    assert.match(indexXml, /<loc>https:\/\/octocounts\.com\/sitemap-reports-1\.xml<\/loc>/);
    assert.doesNotMatch(indexXml, /sitemap-reports-2\.xml/);
    // The index carries no page URLs itself.
    assert.doesNotMatch(indexXml, /<urlset/);

    // Each child states its own freshest lastmod so crawlers can skip
    // unchanged children (the audit's sitemap-index backlog item).
    const edge = await readFile(new URL("functions/[[path]].js", ROOT), "utf8");
    const staticDates = [...edge.matchAll(/\{ loc: "https:\/\/octocounts\.com\/[^"]*", lastmod: "(\d{4}-\d{2}-\d{2})" \}/g)].map((match) => match[1]);
    const expectedStaticMax = staticDates.reduce((a, b) => (b > a ? b : a));
    assert.match(indexXml, new RegExp(`<loc>https://octocounts\\.com/sitemap-static\\.xml</loc>\\s*<lastmod>${expectedStaticMax}</lastmod>`));
    assert.match(indexXml, /<loc>https:\/\/octocounts\.com\/sitemap-compare\.xml<\/loc>\s*<\/sitemap>/);
    assert.match(indexXml, /<loc>https:\/\/octocounts\.com\/sitemap-reports-1\.xml<\/loc>\s*<lastmod>2026-12-26<\/lastmod>/);
    assert.match(indexXml, /<loc>https:\/\/octocounts\.com\/sitemap-languages\.xml<\/loc>\s*<lastmod>2026-09-01<\/lastmod>/);

    for (const path of ["/sitemap-static.xml", "/sitemap-compare.xml", "/sitemap-reports-1.xml"]) {
      const xml = await (await onRequest(await renderedContext(path, {
        source: "https://github.com/trending",
        generatedAt: "2026-07-15T02:17:00Z",
        date: "2026-07-15",
        repositories: [],
      }))).text();
      assert.match(xml, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9"(?: xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml")?>/, path);
      // text/plain assets never belong in an XML sitemap (FIX-2).
      assert.doesNotMatch(xml, /llms\.txt|llms-full\.txt/, path);
    }

    // Out-of-range report chunks 404: the index never lists them, and a 200
    // with an empty <urlset> published a dead artifact as a valid sitemap.
    const overflow = await onRequest(await renderedContext("/sitemap-reports-9.xml", {
      source: "https://github.com/trending",
      generatedAt: "2026-07-15T02:17:00Z",
      date: "2026-07-15",
      repositories: [],
    }));
    assert.equal(overflow.status, 404);
    assert.doesNotMatch(await overflow.text(), /<urlset/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("compare and diff routes return 200 SSR shells with canonical metadata", async () => {
  const cases = [
    ["/compare", "Compare GitHub Repos by Lines of Code | OctoCounts"],
    ["/diff", "Lines of Code Diff Between Branches | OctoCounts"],
  ];
  for (const [pathname, title] of cases) {
    const response = await onRequest(await renderedContext(pathname));
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes(`<title>${title}</title>`), `${pathname} title`);
    assert.ok(
      html.includes(`<link rel="canonical" href="https://octocounts.com${pathname}" />`),
      `${pathname} canonical`
    );
    assert.match(html, /<meta name="robots" content="index,follow/);
    assert.match(html, /<meta property="og:url" content="https:\/\/octocounts.com\/(compare|diff)" \/>/);
    assert.equal((html.match(/<h1[ >]/g) ?? []).length, 1);
    assert.equal((html.match(/<noscript>/g) ?? []).length, 0);
  }
});

// setMeta()/canonical replacement rely on the exact minified shape of the
// meta tags in dist/index.html (attribute order, space before "/>"). A
// Vite/html-minifier upgrade that changes that shape silently degrades every
// SSR page to duplicate meta tags, so pin the shape here.
test("dist index.html keeps the meta shapes the edge injector matches", async () => {
  const html = await readFile(new URL("dist/index.html", ROOT), "utf8");
  for (const attr of ["name", "property"]) {
    const metas = html.match(new RegExp(`<meta ${attr}="[a-z:]+" content="[^"]*" />`, "g")) ?? [];
    assert.ok(metas.length > 0, `no <meta ${attr} ... content="..." /> tags in expected shape`);
  }
  assert.match(html, /<link rel="canonical" href="[^"]*" \/>/);
  assert.match(html, /<title>[^<]*<\/title>/);
  assert.match(html, /<div id="root"><\/div>/);
});

test("sitemaps omit freshness claims for changing collections without a reliable content timestamp", async () => {
  const originalFetch = globalThis.fetch;
  __resetCompareExistenceCacheForTests();
  globalThis.fetch = async (url, init) => {
    const request = new URL(url);
    if (init?.method === "POST" && request.pathname === "/api/seo/repos-indexable") {
      const body = JSON.parse(init.body);
      return Response.json({ repos: body.repos });
    }
    return Response.json([{ loc: "https://octocounts.com/github/octo/repo", lastmod: "2026-07-14" }]);
  };
  try {
    for (const path of ["/sitemap-static.xml", "/sitemap-compare.xml", "/sitemap-reports-1.xml"]) {
      const xml = await (await onRequest(await renderedContext(path, {
        source: "https://github.com/trending",
        generatedAt: "2026-07-15T02:17:00Z",
        date: "2026-07-15",
        repositories: [],
      }))).text();
      const blocks = xml.match(/<url>[\s\S]*?<\/url>/g) ?? [];
      assert.ok(blocks.length > 0, path);
      for (const block of blocks) {
        if (path === "/sitemap-compare.xml" || /<loc>https:\/\/octocounts\.com\/(stats|recent|popular|hall-of-monoliths)<\/loc>/.test(block)) {
          assert.doesNotMatch(block, /<lastmod>/);
        } else {
          assert.match(block, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/, `${path}: ${block}`);
        }
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("robots.txt gives GPTBot an explicit allow with a training content signal", async () => {
  const robots = await readFile(new URL("public/robots.txt", ROOT), "utf8");
  const gptBotGroup = robots.match(/User-agent: GPTBot\n([\s\S]*?)(?:\n\s*\n|$)/);
  assert.ok(gptBotGroup, "GPTBot group exists");
  assert.match(gptBotGroup[1], /Content-Signal: search=yes,ai-input=yes,ai-train=yes/);
  assert.match(gptBotGroup[1], /Allow: \//);
});

test("homepage schema includes the OctoCounts Organization entity", async () => {
  const html = await readFile(new URL("index.html", ROOT), "utf8");
  assert.match(html, /"@type":\s*"Organization"/);
  assert.match(html, /"name":\s*"OctoCounts"/);
  assert.match(html, /https:\/\/github\.com\/huanglizhuo\/OctoCounts/);
});

test("IndexNow key file is served from the INDEXNOW_KEY env when configured", async () => {
  const key = "test-indexnow-key-0123456789abcdef";
  const context = {
    request: new Request(`https://octocounts.com/${key}.txt`),
    env: {
      INDEXNOW_KEY: key,
      ASSETS: {
        fetch: async (request) => new Response(new URL(request.url).pathname, { status: 200 }),
      },
    },
  };
  const response = await onRequest(context);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/plain/);
  assert.equal(await response.text(), key);

  const withoutKey = await onRequest(requestContext(`/${key}.txt`));
  assert.notEqual(await withoutKey.text(), key);
});

function comparisonReport({ owner, repo, files, lines, code, comments, blanks, languages, generatedAt, commitSha }) {
  const fullName = `${owner}/${repo}`;
  return {
    provider: "github",
    owner,
    repo,
    repoFullName: fullName,
    htmlUrl: `https://github.com/${fullName}`,
    publicPath: `/github/${owner}/${repo}`,
    canonicalUrl: `https://octocounts.com/github/${owner}/${repo}`,
    title: `${fullName}: ${lines} lines of code | OctoCounts`,
    description: `Source line count for ${fullName}.`,
    citation: `Counted at commit ${commitSha.slice(0, 12)}.`,
    generatedAt,
    refName: "main",
    commitSha,
    tokeiVersion: "13.0.0",
    durationMs: 100,
    total: { files, lines, code, comments, blanks },
    topLanguage: { name: languages[0].name, code: languages[0].stats.code, percent: (languages[0].stats.code / code) * 100 },
    languages,
  };
}

function languageRow(name, code) {
  return { name, stats: { files: 10, lines: Math.round(code * 1.3), code, comments: Math.round(code * 0.2), blanks: Math.round(code * 0.1) } };
}

const CURATED_FIXTURES = {
  "react/react": comparisonReport({
    owner: "react",
    repo: "react",
    files: 4821,
    lines: 210301,
    code: 152488,
    comments: 31220,
    blanks: 26593,
    generatedAt: "2026-07-20T00:00:00Z",
    commitSha: "aaaaaa1111112222bbbbbb333333cccccc444444",
    languages: [languageRow("JavaScript", 82600), languageRow("TypeScript", 35200), languageRow("HTML", 12000), languageRow("CSS", 9000), languageRow("Shell", 500)],
  }),
  "vuejs/core": comparisonReport({
    owner: "vuejs",
    repo: "core",
    files: 2311,
    lines: 120114,
    code: 89302,
    comments: 15220,
    blanks: 15592,
    generatedAt: "2026-07-21T00:00:00Z",
    commitSha: "dddddd5555556666eeeeee777777ffffff888888",
    languages: [languageRow("TypeScript", 60100), languageRow("JavaScript", 18000), languageRow("JSON", 4000), languageRow("HTML", 2000), languageRow("CSS", 1500)],
  }),
  "vitejs/vite": comparisonReport({
    owner: "vitejs",
    repo: "vite",
    files: 1500,
    lines: 200000,
    code: 160000,
    comments: 20000,
    blanks: 20000,
    generatedAt: "2026-07-20T00:00:00Z",
    commitSha: "999999000000aaaaaabbbbbbccccccdddddd12",
    languages: [languageRow("TypeScript", 130000), languageRow("JavaScript", 20000), languageRow("JSON", 3000), languageRow("HTML", 1500), languageRow("CSS", 1000)],
  }),
  "webpack/webpack": comparisonReport({
    owner: "webpack",
    repo: "webpack",
    files: 900,
    lines: 150000,
    code: 120000,
    comments: 18000,
    blanks: 12000,
    generatedAt: "2026-07-19T00:00:00Z",
    commitSha: "eeeeeeffffff00000011111122222233333344",
    languages: [languageRow("JavaScript", 100000), languageRow("TypeScript", 12000), languageRow("CSS", 1500), languageRow("HTML", 1000), languageRow("JSON", 800)],
  }),
};

function stubReportFetch(available) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const request = new URL(url);
    if (request.pathname === "/api/seo/related") return Response.json({ reports: [] });
    const fixture = available[`${request.searchParams.get("owner")}/${request.searchParams.get("repo")}`];
    return fixture ? Response.json(fixture) : new Response("report was not found", { status: 404 });
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

test("literal .md repositories and refs keep their own canonical HTML and explicit Markdown", async (t) => {
  t.mock.method(globalThis, "fetch", async raw => {
    const url = new URL(raw);
    if (url.pathname.endsWith("/related")) return Response.json({ reports: [] });
    const repo = url.searchParams.get("repo");
    if (!["design", "design.md"].includes(repo)) return new Response(null, { status: 404 });
    const publicPath = `/github/octo/${repo}`;
    return Response.json({ ...RELATED_REPORT_FIXTURE, owner: "octo", repo, repoFullName: `octo/${repo}`, publicPath, canonicalUrl: `https://octocounts.com${publicPath}` });
  });
  for (const path of ["/github/octo/design", "/github/octo/design.md", "/github/octo/design/tree/release.md"]) {
    const html = await onRequest(await renderedContext(path));
    assert.equal(html.status, 200);
    assert.match(html.headers.get("content-type"), /^text\/html/);
    assert.ok((await html.text()).includes(`rel="canonical" href="https://octocounts.com${path}"`));
    const md = await onRequest(await renderedContext(path + "?format=md"));
    assert.equal(md.status, 200);
    assert.match(md.headers.get("content-type"), /^text\/markdown/);
    assert.ok((await md.text()).startsWith(`# octo/${path.split("/")[3]} SLOC report`));
  }
});

test("report page hydration never adopts an SSR summary for a different repository", async () => {
  const main = await readFile(new URL("src/App.tsx", ROOT), "utf8");
  // The URL is the only authority for which report a page is: the SSR summary
  // is dropped unless its owner/repo matches the /github/:owner/:repo path,
  // so contaminated edge-cached HTML can never render another repo's meta
  // description client-side (the "duplicate meta descriptions" failure).
  assert.match(main, /const parsedRoute = route \? parsePublicRepo\(route\.repoUrl\) : null;/);
  assert.match(main, /if \(summaryOwner !== parsedRoute\.owner\.toLowerCase\(\) \|\| summaryRepo !== parsedRoute\.repo\.toLowerCase\(\)\) return null;/);
  // A report route without a matching seed must not fall back to the bundled
  // demo repository either: that would put one repo's numbers under every
  // unseeded report URL until the auto-run completes. (The prerender-safe
  // typeof-window guard keeps Node — which has no route — on the demo seed,
  // which is the homepage case the prerender itself renders.)
  assert.match(
    main,
    /typeof window === "undefined" \|\| !window\.location\.pathname\.startsWith\("\/github\/"\)\s*\n\s*\? normalizeReport\(initialReportData/
  );
  assert.match(main, /\n\s*: null;/);
});

test("curated comparison SSR renders balanced citable content", async () => {
  const cases = [
    ["react-vs-vue", "React vs Vue", "react/react", "vuejs/core"],
    ["vite-vs-webpack", "Vite vs webpack", "vitejs/vite", "webpack/webpack"],
  ];
  for (const [slug, name, leftName, rightName] of cases) {
    const restore = stubReportFetch(CURATED_FIXTURES);
    let html;
    let response;
    try {
      response = await onRequest(await renderedContext(`/compare/${slug}`));
      html = await response.text();
    } finally {
      restore();
    }

    assert.equal(response.status, 200, slug);
    assert.equal(response.headers.get("cache-control"), "public, s-maxage=3600, stale-while-revalidate=86400", slug);
    const expectedTitle = `${name}: lines of code compared${`${name}: lines of code compared | OctoCounts`.length > 60 ? "" : " | OctoCounts"}`;
    assert.ok(html.includes(`<title>${expectedTitle}</title>`), `${slug} title`);
    assert.ok(expectedTitle.length <= 60 || !expectedTitle.endsWith("| OctoCounts"), `${slug} title fits a SERP`);
    assert.ok(html.includes(`<link rel="canonical" href="https://octocounts.com/compare/${slug}" />`), `${slug} canonical`);
    assert.match(html, /<meta name="robots" content="index,follow,max-image-preview:large,max-snippet:-1" \/>/);
    assert.equal((html.match(/<h1[ >]/g) ?? []).length, 1, `${slug} single h1`);
    assert.equal((html.match(/<noscript>/g) ?? []).length, 0, `${slug} no noscript`);
    assert.match(html, /<div id="root"><main id="main" class="oc-ssr"><section>/, `${slug} SSR content in root`);
    assert.equal((html.match(/type="application\/ld\+json"/g) ?? []).length, 1, `${slug} single JSON-LD block`);

    // Totals comparison table and balanced, disclaimer-first copy.
    assert.match(html, /<table>/, `${slug} totals table`);
    assert.ok(html.includes(`<th><a href="/github/${leftName}">${leftName}</a></th>`), `${slug} left column`);
    assert.ok(html.includes(`<th><a href="/github/${rightName}">${rightName}</a></th>`), `${slug} right column`);
    assert.match(html, /code size is not code quality/i, `${slug} disclaimer`);
    assert.doesNotMatch(html, /is better than/i, `${slug} no subjective verdict`);

    // Methodology with reproducible refs, SHAs, and dates.
    const left = CURATED_FIXTURES[leftName];
    const right = CURATED_FIXTURES[rightName];
    assert.ok(html.includes(left.commitSha.slice(0, 12)), `${slug} left SHA`);
    assert.ok(html.includes(right.commitSha.slice(0, 12)), `${slug} right SHA`);
    assert.ok(html.includes('href="/docs/methodology"'), `${slug} methodology link`);

    // Links to both reports and the prefilled interactive comparison.
    assert.ok(html.includes(`href="/github/${leftName}"`), `${slug} left report link`);
    assert.ok(html.includes(`href="/github/${rightName}"`), `${slug} right report link`);
    assert.ok(
      html.includes(`href="/compare?left=https%3A%2F%2Fgithub.com%2F${left.owner}%2F${left.repo}&amp;right=https%3A%2F%2Fgithub.com%2F${right.owner}%2F${right.repo}"`),
      `${slug} interactive link`
    );

    // Embedded prefill keeps the hydrated client on the same pair.
    const prefill = html.match(/<script type="application\/json" id="octocounts-compare-prefill">([^<]*)<\/script>/);
    assert.ok(prefill, `${slug} prefill script`);
    assert.deepEqual(JSON.parse(prefill[1]), {
      left: `https://github.com/${leftName}`,
      right: `https://github.com/${rightName}`,
    });

    // SG-01: the client page renders from #octocounts-compare-data, so every
    // fact a JS reader sees must equal the SSR body. Assert the view model
    // against the HTML instead of trusting both to stay in sync.
    const dataScript = html.match(/<script type="application\/json" id="octocounts-compare-data">([^<]*)<\/script>/);
    assert.ok(dataScript, `${slug} compare data script`);
    const model = JSON.parse(dataScript[1]);
    assert.equal(model.state, "ready", `${slug} model state`);
    assert.equal(model.slug, slug, `${slug} model slug`);
    assert.equal(model.heading, `${name}: source lines of code compared`, `${slug} model heading`);
    assert.equal(model.canonical, `https://octocounts.com/compare/${slug}`, `${slug} model canonical`);
    assert.deepEqual(model.prefill, JSON.parse(prefill[1]), `${slug} model prefill matches embedded prefill`);
    assert.ok(html.includes(model.summaryText), `${slug} model summary appears in SSR body`);
    assert.ok(html.includes(model.languageMixText), `${slug} model language mix appears in SSR body`);
    assert.ok(html.includes(model.methodologyText.slice(0, 80)), `${slug} model methodology appears in SSR body`);
    assert.ok(html.includes(model.factsText), `${slug} model pair facts appear in SSR body`);
    assert.ok(html.includes(model.policyText), `${slug} model rules appear in SSR body`);
    assert.ok(html.includes(model.disclaimerText), `${slug} model disclaimer appears in SSR body`);
    for (const row of model.rows) {
      assert.ok(html.includes(`<td>${row.label}</td><td>${row.left}</td><td>${row.right}</td>`), `${slug} model row "${row.label}" appears in SSR table`);
    }

    // JSON-LD parses and stays consistent with the page facts.
    const jsonLd = html.match(/<script type="application\/ld\+json">([^<]*)<\/script>/);
    assert.ok(jsonLd, `${slug} JSON-LD script`);
    const graph = JSON.parse(jsonLd[1])["@graph"];
    const dataset = graph.find((node) => node["@type"] === "Dataset");
    assert.ok(dataset, `${slug} Dataset node`);
    assert.deepEqual(dataset.isBasedOn, [left.canonicalUrl, right.canonicalUrl]);
    assert.equal(dataset.url, `https://octocounts.com/compare/${slug}`);
    assert.equal(dataset.dateModified, [left.generatedAt, right.generatedAt, "2026-12-26"].sort().at(-1));
    assert.equal(dataset.dateModified, model.updatedAt, `${slug} model updatedAt matches JSON-LD dateModified`);
    assert.ok(graph.some((node) => node["@type"] === "BreadcrumbList"), `${slug} breadcrumbs`);
    assert.ok(dataset.keywords.length > 0, `${slug} Dataset keywords`);
    const webPage = graph.find((node) => node["@type"] === "WebPage");
    assert.equal(webPage.url, dataset.url, `${slug} WebPage node`);
    assert.equal(webPage.reviewedBy, undefined, `${slug} editorial data names no reviewer`);
    assert.equal(response.headers.get("last-modified"), new Date(model.updatedAt).toUTCString(), `${slug} content date, not render time`);

    // No shared FAQ: its entries were generic or repeated the summary.
    assert.doesNotMatch(html, /Compare FAQ/, `${slug} no FAQ`);
    assert.ok(!graph.some((node) => node["@type"] === "FAQPage"), `${slug} no FAQPage`);
  }
});

test("unknown curated comparison slugs fall through to static asset handling", async () => {
  const context = await renderedContext("/compare/not-a-real-pair");
  // Production static hosting answers 404 for unknown paths; the function must
  // not turn arbitrary /compare/<slug> URLs into indexable comparison pages.
  context.env.ASSETS.fetch = async () => new Response("not found", { status: 404 });
  const response = await onRequest(context);
  assert.equal(response.status, 404);
  assert.equal(await response.text(), "not found");
});

test("report and compare JSON-LD define every referenced node, without undefined values", async () => {
  for (const [path, stub] of [
    ["/compare/react-vs-vue", () => stubReportFetch(CURATED_FIXTURES)],
    ["/github/octo-org/octo-repo", () => stubReportAndRelatedFetch({ reports: [] })],
  ]) {
    const restore = stub();
    try {
      const html = await (await onRequest(await renderedContext(path))).text();
      assertInternalRefsDefined(html);
      assert.doesNotMatch(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1], /undefined/, path);
      // Cloudflare email obfuscation must leave "@scope/pkg@1.2.3" text alone.
      assert.match(html, /<!--email_off--><div id="root">[\s\S]*<\/div><!--\/email_off-->/, path);
    } finally {
      restore();
    }
  }
});

test("curated comparison view model and markdown twin carry identical facts", async () => {
  const restore = stubReportFetch(CURATED_FIXTURES);
  try {
    const [htmlResponse, mdResponse] = await Promise.all([
      onRequest(await renderedContext("/compare/react-vs-vue")),
      onRequest(await renderedContext("/compare/react-vs-vue.md")),
    ]);
    const html = await htmlResponse.text();
    const md = await mdResponse.text();
    const model = JSON.parse(html.match(/<script type="application\/json" id="octocounts-compare-data">([^<]*)<\/script>/)[1]);
    // Every number and sentence the markdown twin states comes from the same
    // view model the HTML page and the JS client render.
    assert.ok(md.includes(model.summaryText), "markdown carries the model summary");
    assert.ok(md.includes(model.languageMixText), "markdown carries the model language mix");
    assert.ok(md.includes(model.disclaimerText), "markdown carries the model disclaimer");
    for (const row of model.rows) {
      assert.ok(md.includes(`| ${row.label} | ${row.left} | ${row.right} |`), `markdown row "${row.label}"`);
    }
    assert.ok(md.includes(model.factsText), "markdown carries the pair facts");
    assert.ok(md.includes(model.left.commitSha.slice(0, 12)), "markdown carries the left commit");
    assert.ok(md.includes(model.right.commitSha.slice(0, 12)), "markdown carries the right commit");
  } finally {
    restore();
  }
});

test("curated comparison serves a noindex fallback when a report is missing", async () => {
  const restore = stubReportFetch({ "react/react": CURATED_FIXTURES["react/react"] });
  let response;
  let html;
  try {
    response = await onRequest(await renderedContext("/compare/react-vs-vue"));
    html = await response.text();
  } finally {
    restore();
  }

  // Missing reports now answer 404 (matching report pages) while still
  // serving the noindex fallback body the client app hydrates.
  assert.equal(response.status, 404);
  assert.match(html, /<meta name="robots" content="noindex,follow/);
  assert.match(html, /not available for both repositories yet/);
  assert.equal((html.match(/<h1[ >]/g) ?? []).length, 1);
  assert.doesNotMatch(html, /type="application\/ld\+json"/);
  // The client page keeps the same identity on the degraded state instead of
  // swapping to the generic tool heading.
  const dataScript = html.match(/<script type="application\/json" id="octocounts-compare-data">([^<]*)<\/script>/);
  assert.ok(dataScript, "missing-state data script");
  const model = JSON.parse(dataScript[1]);
  assert.equal(model.state, "missing");
  assert.equal(model.heading, "React vs Vue: source lines of code compared");
  assert.equal(model.canonical, "https://octocounts.com/compare/react-vs-vue");
});

test("curated comparison answers 503 + no-store when a report fetch fails transiently", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const request = new URL(url);
    const key = `${request.searchParams.get("owner")}/${request.searchParams.get("repo")}`;
    if (key === "react/react") return Response.json(CURATED_FIXTURES["react/react"]);
    return new Response("backend exploded", { status: 503 });
  };
  let response;
  let html;
  try {
    response = await onRequest(await renderedContext("/compare/react-vs-vue"));
    html = await response.text();
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Transient backend failure: ask crawlers to retry later, never serve (or
  // let the CDN cache) a noindex page for an indexable URL.
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(html, /noindex/);
  assert.doesNotMatch(html, /not available for both repositories yet/);
  // Bing Webmaster Tools flagged duplicate titles/descriptions and a
  // missing <h1> across unrelated report/compare URLs — traced to every
  // 503 returning the same generic homepage shell. Each URL must render
  // its own title/description/H1 even while the backend is unavailable.
  assert.match(html, /<title>React vs Vue: lines of code compared \| OctoCounts<\/title>/);
  assert.match(html, /<h1>React vs Vue: source lines of code compared<\/h1>/);
  assert.doesNotMatch(html, /<title>GitHub Lines of Code Counter – Free, No Cloning \| OctoCounts<\/title>/);
  // Degraded-state identity for the JS client matches the 503 body.
  const dataScript = html.match(/<script type="application\/json" id="octocounts-compare-data">([^<]*)<\/script>/);
  assert.ok(dataScript, "unavailable-state data script");
  const model = JSON.parse(dataScript[1]);
  assert.equal(model.state, "unavailable");
  assert.equal(model.heading, "React vs Vue: source lines of code compared");
});

test("curated comparison answers 503 + no-store when a report fetch throws", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const request = new URL(url);
    const key = `${request.searchParams.get("owner")}/${request.searchParams.get("repo")}`;
    if (key === "react/react") return Response.json(CURATED_FIXTURES["react/react"]);
    throw new Error("network unreachable");
  };
  let response;
  try {
    response = await onRequest(await renderedContext("/compare/react-vs-vue"));
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("report page answers 503 + no-store when the report API fails transiently", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("backend exploded", { status: 500 });
  let response;
  let html;
  let otherHtml;
  try {
    response = await onRequest(await renderedContext("/github/octo-org/octo-repo"));
    html = await response.text();
    otherHtml = await (await onRequest(await renderedContext("/github/another-org/another-repo"))).text();
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(html, /noindex/);
  assert.doesNotMatch(html, /No cached report exists yet/);
  // Same regression as the curated-compare 503 above: each repo URL must
  // get its own title/H1, not the generic homepage shell repeated for
  // every URL an outage happens to touch. The H1 is the repository itself
  // (owner/repo), matching the hydrated client hero (T5).
  assert.match(html, /<title>octo-org\/octo-repo SLOC report \| OctoCounts<\/title>/);
  assert.match(html, /<h1>octo-org\/octo-repo lines of code<\/h1>/);
  assert.doesNotMatch(html, /<title>GitHub Lines of Code Counter – Free, No Cloning \| OctoCounts<\/title>/);
  assert.notEqual(html, otherHtml, "different repos must not render byte-identical 503 pages");
});

test("report page answers 503 + no-store when the report API is unreachable", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("network unreachable");
  };
  let response;
  try {
    response = await onRequest(await renderedContext("/github/octo-org/octo-repo"));
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("report validators cover template changes as well as measured data", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(CURATED_FIXTURES["react/react"]);
  try {
    const context = await renderedContext("/github/react/react");
    const assetFetch = context.env.ASSETS.fetch;
    context.env.ASSETS.fetch = async (request) => {
      assert.equal(request.method, "GET");
      assert.equal(request.headers.get("if-none-match"), null);
      assert.equal(request.headers.get("if-modified-since"), null);
      return assetFetch(request);
    };
    const fresh = await onRequest({ ...context, request: new Request(context.request, {
      headers: { "if-modified-since": "Mon, 20 Jul 2026 00:00:00 GMT" },
    }) });
    assert.equal(fresh.status, 200, "data-only dates must not hide template updates");
    assert.equal(fresh.headers.get("last-modified"), null);
    const etag = fresh.headers.get("etag");
    assert.match(etag, /^W\/"[a-f0-9]{64}"$/);
    assert.match(await fresh.text(), /counted on July 20, 2026/);
    const conditional = new Request(context.request, { headers: { "if-none-match": etag } });
    const unchanged = await onRequest({ ...context, request: conditional });
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.headers.get("etag"), etag);
    assert.equal(await unchanged.text(), "");
    const oldFetch = context.env.ASSETS.fetch;
    const changed = await onRequest({ ...context, request: conditional, env: { ...context.env, ASSETS: {
      fetch: async (request) => new Response((await (await oldFetch(request)).text()) + "<!-- template v2 -->", { headers: { "content-type": "text/html" } }),
    } } });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.get("etag"), etag);
  } finally { globalThis.fetch = originalFetch; }
});

test("curated comparison dataset omits inapplicable speakable and keeps a visible summary", async () => {
  const restore = stubReportFetch(CURATED_FIXTURES);
  let html;
  try {
    const response = await onRequest(await renderedContext("/compare/react-vs-vue"));
    html = await response.text();
  } finally {
    restore();
  }
  assert.match(html, /<p id="octocounts-compare-summary">/);
  assert.doesNotMatch(html, /"speakable"/);
  assert.doesNotMatch(html, /rel="modulepreload"/);
  assert.doesNotMatch(html, /rel="preload" as="font"/);
  assert.doesNotMatch(html, /rel="preconnect"/);
  assert.match(html, /<script type="module" crossorigin src="\/assets\/index-[^"]+\.js"><\/script>/);
  const clientSource = await readFile(new URL("src/pages/marketing.tsx", ROOT), "utf8");
  assert.match(clientSource, /<p id="octocounts-compare-summary">\{model\.summaryText\}<\/p>/);
});

test("report page answers 503 + no-store when the payload belongs to a different repository", async () => {
  // The contamination shape search consoles flagged as duplicate meta
  // descriptions: some tier between this function and the store answers
  // repo A's URL with repo B's cached payload. The page must fail closed
  // instead of SSRing (and edge-caching) B's numbers under A's URL.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(CURATED_FIXTURES["react/react"]);
  let response;
  let html;
  let otherHtml;
  try {
    response = await onRequest(await renderedContext("/github/octo-org/octo-repo"));
    html = await response.text();
    otherHtml = await (await onRequest(await renderedContext("/github/another-org/another-repo"))).text();
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(html, /facebook\/react/);
  assert.match(html, /<title>octo-org\/octo-repo SLOC report \| OctoCounts<\/title>/);
  assert.match(html, /<h1>octo-org\/octo-repo lines of code<\/h1>/);
  assert.notEqual(html, otherHtml, "different repos must not render byte-identical guard pages");
});

test("a differently-cased report URL still canonicalizes instead of tripping the integrity guard", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(CURATED_FIXTURES["react/react"]);
  let response;
  try {
    response = await onRequest(await renderedContext("/github/React/React"));
  } finally {
    globalThis.fetch = originalFetch;
  }
  // Same repository, different casing is a canonicalization case, not
  // contamination: the guard must pass and the existing 308 must fire.
  assert.equal(response.status, 308);
  assert.equal(response.headers.get("location"), "https://octocounts.com/github/react/react");
});

test("a renamed repository report 308s to the canonical slug the API returns", async () => {
  // Rename shape: /github/facebook/react is a recorded predecessor of the
  // react/react row, so the report API answers with that row's payload plus
  // canonicalSlug. The edge must follow it with a 308 — ahead of the integrity
  // guard, which would otherwise reject the foreign repoFullName — keeping the
  // .md twin's suffix and the query string intact.
  const canonical = {
    ...CURATED_FIXTURES["react/react"],
    owner: "react",
    repo: "react",
    repoFullName: "react/react",
    publicPath: "/github/react/react",
    canonicalUrl: "https://octocounts.com/github/react/react",
    canonicalSlug: "react/react",
  };
  const restore = stubReportFetch({ "facebook/react": canonical });
  let response;
  let markdown;
  try {
    response = await onRequest(await renderedContext("/github/facebook/react"));
    markdown = await onRequest(await renderedContext("/github/facebook/react.md?ref=main"));
  } finally {
    restore();
  }

  assert.equal(response.status, 308);
  assert.equal(response.headers.get("location"), "https://octocounts.com/github/react/react");
  assert.equal(markdown.status, 308);
  assert.equal(markdown.headers.get("location"), "https://octocounts.com/github/react/react.md?ref=main");
});

test("a report without canonicalSlug renders 200 in place (no redirect regression)", async () => {
  const restore = stubReportFetch({ "react/react": CURATED_FIXTURES["react/react"] });
  let response;
  let html;
  try {
    response = await onRequest(await renderedContext("/github/react/react"));
    html = await response.text();
  } finally {
    restore();
  }

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "public, max-age=60, s-maxage=86400, stale-while-revalidate=3600");
  assert.match(html, /<h1>react\/react lines of code<\/h1>/);
});

test("curated comparison answers 503 + no-store when a payload belongs to a different repository", async () => {
  const restore = stubReportFetch({
    "react/react": CURATED_FIXTURES["react/react"],
    // vuejs/core's slot answered with react/react's payload.
    "vuejs/core": CURATED_FIXTURES["react/react"],
  });
  let response;
  let html;
  try {
    response = await onRequest(await renderedContext("/compare/react-vs-vue"));
    html = await response.text();
  } finally {
    restore();
  }

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(html, /This comparison is temporarily unavailable/);
  assert.doesNotMatch(html, /Counted at commit aaaaaa111111/);
  assert.doesNotMatch(html, /<table>/);
});

test("a renamed compare side renders from the redirect-confirmed canonical name", async () => {
  // GitHub renames outlive any registry snapshot: when the store answers a
  // registry spelling with its canonical successor's payload, the page heals
  // to the canonical names instead of 503ing forever (the live facebook/react
  // → react/react move stranded every compare page whose registry side still
  // spelled the old name).
  __resetCompareExistenceCacheForTests();
  const renamed = {
    ...CURATED_FIXTURES["react/react"],
    owner: "react-labs",
    repo: "react",
    repoFullName: "react-labs/react",
    htmlUrl: "https://github.com/react-labs/react",
    publicPath: "/github/react-labs/react",
    canonicalUrl: "https://octocounts.com/github/react-labs/react",
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const request = new URL(url);
    if (request.pathname === "/api/seo/redirect") {
      return Response.json({ redirectSlug: "react-labs/react" });
    }
    const key = `${request.searchParams.get("owner")}/${request.searchParams.get("repo")}`;
    if (key === "react/react") return Response.json(renamed);
    return Response.json(CURATED_FIXTURES["vuejs/core"]);
  };
  let response;
  let html;
  try {
    response = await onRequest(await renderedContext("/compare/react-vs-vue"));
    html = await response.text();
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "public, s-maxage=3600, stale-while-revalidate=86400");
  assert.ok(html.includes('<th><a href="/github/react-labs/react">react-labs/react</a></th>'), "table header uses the canonical name");
  assert.ok(
    html.includes('href="/compare?left=https%3A%2F%2Fgithub.com%2Freact-labs%2Freact'),
    "interactive comparison link uses the canonical name"
  );
  assert.ok(html.includes("aaaaaa111111"), "the renamed payload's own numbers render");
});

test("a compare payload with a foreign repository name still fails closed without a redirect record", async () => {
  // Contamination and rename look identical to the integrity guard; only the
  // store's redirect endpoint can tell them apart. With no redirect recorded
  // for the requested spelling, the foreign payload must never render.
  __resetCompareExistenceCacheForTests();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const request = new URL(url);
    if (request.pathname === "/api/seo/redirect") {
      return new Response("no redirect is recorded for this repository", { status: 404 });
    }
    const key = `${request.searchParams.get("owner")}/${request.searchParams.get("repo")}`;
    if (key === "react/react") {
      return Response.json({
        ...CURATED_FIXTURES["react/react"],
        owner: "fake-owner",
        repo: "fake",
        repoFullName: "fake-owner/fake",
        htmlUrl: "https://github.com/fake-owner/fake",
        publicPath: "/github/fake-owner/fake",
      });
    }
    return Response.json(CURATED_FIXTURES["vuejs/core"]);
  };
  let response;
  let html;
  try {
    response = await onRequest(await renderedContext("/compare/react-vs-vue"));
    html = await response.text();
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(html, /This comparison is temporarily unavailable/);
  assert.doesNotMatch(html, /fake-owner/);
});

test("a confirmed rename cannot authorize a different repository's comparison data", async (t) => {
  __resetCompareExistenceCacheForTests();
  t.mock.method(globalThis, "fetch", async (url) => {
    const request = new URL(url);
    if (request.pathname === "/api/seo/redirect") return Response.json({ redirectSlug: "react-labs/react" });
    // The recorded successor is react-labs/react, but the report cache returned Vue.
    return Response.json(CURATED_FIXTURES["vuejs/core"]);
  });
  for (const path of ["/compare/react-vs-vue", "/compare/react-vs-vue.md"]) {
    const response = await onRequest(await renderedContext(path));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.doesNotMatch(await response.text(), /<table>|#dataset|Counted at commit/);
  }
  __resetCompareExistenceCacheForTests();
});

test("transient or malformed rename lookups retry without caching a missing redirect", async (t) => {
  const renamed = {
    ...CURATED_FIXTURES["react/react"], owner: "react-labs", repo: "react", repoFullName: "react-labs/react",
    htmlUrl: "https://github.com/react-labs/react", publicPath: "/github/react-labs/react",
    canonicalUrl: "https://octocounts.com/github/react-labs/react",
  };
  let firstResponse;
  let lookupCount;
  t.mock.method(globalThis, "fetch", async (url) => {
    const request = new URL(url);
    if (request.pathname === "/api/seo/redirect") {
      lookupCount += 1;
      return lookupCount === 1 ? firstResponse() : Response.json({ redirectSlug: "react-labs/react" });
    }
    return Response.json(request.searchParams.get("owner") === "react" ? renamed : CURATED_FIXTURES["vuejs/core"]);
  });
  for (firstResponse of [
    () => new Response("temporarily unavailable", { status: 503 }),
    () => new Response("not JSON", { headers: { "content-type": "application/json" } }),
    () => Response.json({ redirectSlug: "not/a/repository" }),
  ]) {
    __resetCompareExistenceCacheForTests();
    lookupCount = 0;
    assert.equal((await onRequest(await renderedContext("/compare/react-vs-vue"))).status, 503);
    const recovered = await onRequest(await renderedContext("/compare/react-vs-vue"));
    assert.equal(recovered.status, 200);
    assert.equal(lookupCount, 2);
    assert.match(await recovered.text(), /<th><a href="\/github\/react-labs\/react">react-labs\/react<\/a><\/th>/);
  }
  __resetCompareExistenceCacheForTests();
});

test("sitemap drops missing comparisons and returns 503 when eligibility cannot be checked", async () => {
  const originalFetch = globalThis.fetch;
  __resetCompareExistenceCacheForTests();
  globalThis.fetch = async (url, init) => {
    const request = new URL(url);
    if (request.pathname === "/api/seo/sitemap") return Response.json([]);
    if (init?.method === "POST" && request.pathname === "/api/seo/repos-indexable") {
      const body = JSON.parse(init.body);
      return Response.json({
        repos: body.repos.filter((repo) => `${repo.owner}/${repo.repo}` !== "vuejs/core"),
      });
    }
    return Response.json({});
  };
  let xml;
  try {
    const response = await onRequest(await renderedContext("/sitemap-compare.xml", {
      source: "https://github.com/trending",
      generatedAt: "2026-07-15T02:17:00Z",
      date: "2026-07-15",
      repositories: [],
    }));
    xml = await response.text();
  } finally {
    globalThis.fetch = originalFetch;
  }

  // react-vs-vue: right side (vuejs/core) definitively missing -> excluded.
  assert.doesNotMatch(xml, /<loc>https:\/\/octocounts\.com\/compare\/react-vs-vue<\/loc>/);
  // svelte-vs-vue / angular-vs-vue share the missing vuejs/core side.
  assert.doesNotMatch(xml, /<loc>https:\/\/octocounts\.com\/compare\/svelte-vs-vue<\/loc>/);
  assert.doesNotMatch(xml, /<loc>https:\/\/octocounts\.com\/compare\/angular-vs-vue<\/loc>/);
  // Everything with both sides cached stays listed.
  assert.match(xml, /<loc>https:\/\/octocounts\.com\/compare\/vite-vs-webpack<\/loc>/);

  // A failed eligibility check must not advertise unverified URLs.
  __resetCompareExistenceCacheForTests();
  globalThis.fetch = async (url, init) => {
    const request = new URL(url);
    if (request.pathname === "/api/seo/sitemap") return Response.json([]);
    if (init?.method === "POST" && request.pathname === "/api/seo/repos-indexable") {
      return new Response("backend exploded", { status: 500 });
    }
    return Response.json({});
  };
  let failedResponse;
  try {
    failedResponse = await onRequest(await renderedContext("/sitemap-compare.xml", {
      source: "https://github.com/trending",
      generatedAt: "2026-07-15T02:17:00Z",
      date: "2026-07-15",
      repositories: [],
    }));
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(failedResponse.status, 503);
  assert.equal(failedResponse.headers.get("cache-control"), "no-store");
  assert.equal(failedResponse.headers.get("retry-after"), "60");
});

test("bare /compare noscript links every curated comparison", async () => {
  const response = await onRequest(await renderedContext("/compare"));
  const html = await response.text();
  assert.match(html, /Curated comparisons/);
  for (const entry of COMPARE_REGISTRY) {
    assert.ok(html.includes(`href="/compare/${entry.slug}"`), entry.slug);
  }
});

test("generated compare sitemap includes every curated comparison", async () => {
  const originalFetch = globalThis.fetch;
  // Every repository answers as indexed, so no curated entry is filtered out.
  __resetCompareExistenceCacheForTests();
  globalThis.fetch = async (url, init) => {
    const request = new URL(url);
    if (init?.method === "POST" && request.pathname === "/api/seo/repos-indexable") {
      const body = JSON.parse(init.body);
      return Response.json({ repos: body.repos });
    }
    return Response.json([]);
  };
  let generatedXml;
  try {
    const generatedSitemap = await onRequest(await renderedContext("/sitemap-compare.xml", {
      source: "https://github.com/trending",
      generatedAt: "2026-07-15T02:17:00Z",
      date: "2026-07-15",
      repositories: [],
    }));
    generatedXml = await generatedSitemap.text();
  } finally {
    globalThis.fetch = originalFetch;
  }

  for (const entry of COMPARE_REGISTRY) {
    const loc = `<loc>https://octocounts.com/compare/${entry.slug}</loc>`;
    assert.ok(generatedXml.includes(loc), `generated ${entry.slug}`);
  }
  const curatedCount = (generatedXml.match(/<loc>https:\/\/octocounts\.com\/compare\//g) ?? []).length;
  assert.equal(curatedCount, COMPARE_REGISTRY.length);
});

const RELATED_REPORT_FIXTURE = {
  provider: "github",
  owner: "octo-org",
  repo: "octo-repo",
  repoFullName: "octo-org/octo-repo",
  htmlUrl: "https://github.com/octo-org/octo-repo",
  publicPath: "/github/octo-org/octo-repo",
  canonicalUrl: "https://octocounts.com/github/octo-org/octo-repo",
  title: "octo-org/octo-repo: 20,000 lines of code | OctoCounts",
  description: "Source line count for octo-org/octo-repo.",
  citation: "Counted at commit abcdef123456.",
  generatedAt: "2026-07-15T00:00:00Z",
  refName: "main",
  commitSha: "abcdef1234567890abcdef1234567890abcdef12",
  tokeiVersion: "13.0.0",
  durationMs: 100,
  stars: 5000,
  total: { files: 100, lines: 20000, code: 15000, comments: 3000, blanks: 2000 },
  topLanguage: { name: "Rust", code: 12000, percent: 80 },
  languages: [{ name: "Rust", stats: { files: 80, lines: 16000, code: 12000, comments: 2500, blanks: 1500 } }],
};

function stubReportAndRelatedFetch(relatedPayload, report = RELATED_REPORT_FIXTURE) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const request = new URL(url);
    if (request.pathname === "/api/seo/related") {
      if (relatedPayload instanceof Response) return relatedPayload;
      return Response.json(relatedPayload);
    }
    if ([request.searchParams.get("repo"), request.searchParams.get("refName")].some(value => value?.endsWith(".md"))) return new Response(null, { status: 404 });
    return Response.json(report);
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

test("report SSR links similar repository reports when the related API answers", async () => {
  const restore = stubReportAndRelatedFetch({
    reports: [
      { provider: "github", owner: "tokio-rs", repo: "axum", repoFullName: "tokio-rs/axum", publicPath: "/github/tokio-rs/axum", topLanguage: "Rust", totalCode: 16000, totalLines: 21000 },
      { provider: "github", owner: "octo-org", repo: "odd & <named>", repoFullName: "octo-org/odd & <named>", publicPath: "/github/octo-org/odd%20%26%20%3Cnamed%3E", topLanguage: null, totalCode: 12000, totalLines: 15000 },
    ],
  });
  let html;
  try {
    const response = await onRequest(await renderedContext("/github/octo-org/octo-repo"));
    assert.match(response.headers.get("cache-control"), /s-maxage=86400/);
    html = await response.text();
  } finally {
    restore();
  }

  assert.match(html, /<h2>Similar repository reports<\/h2>/);
  assert.ok(html.includes('<a href="/github/tokio-rs/axum">tokio-rs/axum</a> — Rust, 16,000 code lines'));
  // Missing top language and HTML-significant characters are handled safely.
  assert.ok(html.includes("octo-org/odd &amp; &lt;named&gt;</a> — mixed, 12,000 code lines"));
  assert.doesNotMatch(html, /odd & <named>/);
  const summary = JSON.parse(html.match(/<script type="application\/json" id="octocounts-report-summary">([\s\S]*?)<\/script>/)[1]);
  assert.equal(summary.relatedReports.length, 2);
  assert.equal(summary.relatedReports[0].publicPath, "/github/tokio-rs/axum");
  assert.ok(html.includes('href="/languages/rust"'));
});

test("report SSR omits the similar section when the related API fails or misbehaves", async () => {
  for (const payload of [new Response("unavailable", { status: 500 }), { unexpected: true }]) {
    const restore = stubReportAndRelatedFetch(payload);
    let html;
    try {
      const response = await onRequest(await renderedContext("/github/octo-org/octo-repo"));
      html = await response.text();
    } finally {
      restore();
    }
    assert.doesNotMatch(html, /Similar repository reports/);
    assert.match(html, /<div id="root"><main id="main" class="oc-ssr"><section>/);
  }
});

test("report HTML and Markdown survive a stalled optional related request", { timeout: 6000 }, async () => {
  const originalFetch = globalThis.fetch;
  let aborted = 0;
  globalThis.fetch = async (url, options) => {
    if (new URL(url).searchParams.get("repo")?.endsWith(".md")) return new Response(null, { status: 404 });
    if (new URL(url).pathname !== "/api/seo/related") return Response.json(RELATED_REPORT_FIXTURE);
    assert.ok(options.signal, "the optional request must have a deadline");
    return new Promise((_resolve, reject) => {
      // Model the socket handle: Node 22's AbortSignal timeout alone is unref'ed.
      const pendingSocket = setTimeout(() => reject(new Error("related deadline was not enforced")), 4000);
      options.signal.addEventListener("abort", () => {
        clearTimeout(pendingSocket);
        aborted += 1;
        reject(options.signal.reason);
      }, { once: true });
    });
  };
  try {
    for (const suffix of ["", ".md"]) {
      const response = await onRequest(await renderedContext(`/github/octo-org/octo-repo${suffix}`));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "public, max-age=60, s-maxage=300");
      const body = await response.text();
      assert.match(body, /octo-org\/octo-repo/);
      assert.match(body, /15,000/);
      assert.doesNotMatch(body, /Similar repository reports/);
      if (!suffix) assert.match(body, /rel="canonical" href="https:\/\/octocounts.com\/github\/octo-org\/octo-repo"/);
      else assert.equal(response.headers.get("x-robots-tag"), "noindex, follow");
    }
    assert.equal(aborted, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("trending.xml serves an RSS 2.0 feed from the daily snapshot", async () => {
  const snapshot = {
    source: "https://github.com/trending",
    period: "daily",
    generatedAt: "2026-07-15T02:17:00Z",
    date: "2026-07-15",
    repositories: [{
      rank: 1,
      owner: "octo-org",
      name: "octo-repo",
      fullName: "octo-org/octo-repo",
      description: "Fish & <chips> counter",
      language: "Rust",
      starsToday: 1234,
      totalStars: 12345,
      htmlUrl: "https://github.com/octo-org/octo-repo",
      publicPath: "/github/octo-org/octo-repo",
    }],
  };
  const response = await onRequest(await renderedContext("/trending.xml", snapshot));
  assert.equal(response.headers.get("content-type"), "application/rss+xml; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "public, s-maxage=3600, stale-while-revalidate=86400");
  const xml = await response.text();
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<rss version="2\.0">/);
  assert.ok(xml.includes("<link>https://octocounts.com/trending</link>"));
  assert.match(xml, /<title>octo-org\/octo-repo<\/title>/);
  assert.ok(xml.includes("<link>https://octocounts.com/github/octo-org/octo-repo</link>"));
  assert.match(xml, /<pubDate>Wed, 15 Jul 2026 02:17:00 GMT<\/pubDate>/);
  assert.match(xml, /<category>Rust<\/category>/);
  assert.ok(xml.includes("Fish &amp; &lt;chips&gt; counter"));
  assert.doesNotMatch(xml, /Fish & </);
});

test("trending.xml stays a valid empty feed for a successful empty snapshot", async () => {
  const response = await onRequest(await renderedContext("/trending.xml", EMPTY_TRENDING));
  assert.equal(response.status, 200);
  const xml = await response.text();
  assert.match(xml, /<rss version="2\.0">/);
  assert.doesNotMatch(xml, /<item>/);
  assert.match(xml, /<lastBuildDate>Wed, 28 Oct 2026 08:25:02 GMT<\/lastBuildDate>/);
});

test("the trending page head advertises the RSS feed", async () => {
  const response = await onRequest(await renderedContext("/trending", {
    source: "https://github.com/trending",
    generatedAt: "2026-07-15T02:17:00Z",
    date: "2026-07-15",
    repositories: [],
  }));
  const html = await response.text();
  assert.ok(html.includes('<link rel="alternate" type="application/rss+xml" title="Trending GitHub Repos with Lines of Code | OctoCounts" href="https://octocounts.com/trending.xml" />'));
});

test("embed routes are frameable by any site, noindexed, and link to the report", async () => {
  const response = await onRequest(await renderedContext("/embed/github/octo-org/octo-repo"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-frame-options"), null);
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors \*/);
  const html = await response.text();
  assert.match(html, /<meta name="robots" content="noindex,nofollow" \/>/);
  assert.ok(html.includes('<link rel="canonical" href="https://octocounts.com/embed/github/octo-org/octo-repo" />'));

  // GitLab support was removed: a /embed/gitlab/ path is no longer a function
  // route and falls through to static asset handling (404 in production).
  const gone = await renderedContext("/embed/gitlab/octo-group/octo-repo");
  gone.env.ASSETS.fetch = async () => new Response("not found", { status: 404 });
  const goneResponse = await onRequest(gone);
  assert.equal(goneResponse.status, 404);
});

test("non-embed pages keep the locked-down frame headers", async () => {
  const response = await onRequest(await renderedContext("/badges"));
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
});

test("the prerendered homepage is the app's real first paint with real FAQ content", async () => {
  // Compile the shared FAQ module so the visible section, the FAQPage JSON-LD,
  // and this assertion share one source (the old test parsed the static
  // index.html block, which the FAQ's move into the React tree retired).
  const faqSource = await readFile(new URL("src/homeFaq.ts", ROOT), "utf8");
  const faqCompiled = await transform(faqSource, { loader: "ts", format: "esm", target: "es2020" });
  const { HOME_FAQ } = await import(`data:text/javascript;base64,${Buffer.from(faqCompiled.code).toString("base64")}`);
  assert.equal(HOME_FAQ.en.length, 7);
  assert.equal(HOME_FAQ.zh.length, 7);

  const html = await readFile(new URL("dist/home.html", ROOT), "utf8");
  // Marker contract: the Pages Function serves this asset for /, and
  // src/main.tsx hydrates (hydrateRoot, forced locale) off these stamped
  // attributes instead of re-mounting over the served markup.
  assert.match(html, /<div id="root" data-oc-prerender="home" data-oc-locale="en">/);
  // The served body IS the final UI, not crawler-only markup: hero title,
  // the form, the example report's numbers and language table, how-it-works
  // steps, and the FAQ all render before any JavaScript runs.
  assert.equal((html.match(/<h1[ >]/g) ?? []).length, 1);
  assert.match(html, /<h1 id="hero-title"/);
  assert.match(html, /<input id="repo-url"/);
  assert.match(html, /<input id="repo-ref"/);
  const seed = JSON.parse(await readFile(new URL("src/initialReport.json", ROOT), "utf8"));
  const javascript = seed.languages.find((language) => language.name === "JavaScript");
  assert.ok(html.includes(new Intl.NumberFormat("en-US").format(javascript.stats.code)));
  assert.ok((html.match(/class="step"/g) ?? []).length >= 4, "how-it-works / use-case steps render");
  for (const item of HOME_FAQ.en) {
    assert.ok(html.includes(`<h3>${item.question}</h3>`), item.question);
    assert.ok(html.includes(item.answer.slice(0, 60)), `${item.question} answer body`);
  }
  // og:image stays head metadata only: the temporary visible OG image that
  // the old request-time injection inserted (and React discarded) is gone.
  assert.match(html, /<meta property="og:image" content="https:\/\/octocounts\.com\/og-image\.jpg" \/>/);
  assert.doesNotMatch(html, /<img[^>]+og-image\.jpg/);
  // One FAQPage JSON-LD, rendered inside the tree from the same module; the
  // rest of the homepage schema set (Organization et al.) stays in the head.
  const ldBlocks = html.match(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g) ?? [];
  const faqBlocks = ldBlocks.filter((block) => block.includes('"@type":"FAQPage"'));
  assert.equal(faqBlocks.length, 1);
  const faqLd = JSON.parse(faqBlocks[0].replace(/<\/?script\b[^>]*>/gi, ""));
  assert.equal(faqLd["@id"], "https://octocounts.com/#faq");
  assert.deepEqual(faqLd.mainEntity.map((item) => item.name), HOME_FAQ.en.map((item) => item.question));
  // (The static head blocks keep their hand-formatted spacing; the React
  // rendered FAQPage above is JSON.stringify output.)
  assert.ok(html.includes('"@type": "Organization"'));
  // The prerendered page needs no noscript fallback: it already works
  // without JavaScript, and a second h1 would duplicate the real one.
  assert.equal((html.match(/<noscript>/g) ?? []).length, 0);
  assert.match(html, /<link rel="canonical" href="https:\/\/octocounts\.com\/" \/>/);
  // The SPA shell the other routes serve keeps its plain empty root.
  const shell = await readFile(new URL("dist/index.html", ROOT), "utf8");
  assert.match(shell, /<div id="root"><\/div>/);
  assert.doesNotMatch(shell, /data-oc-prerender/);
});

test("the Chinese prerendered homepage variant carries the zh tree and zh head", async () => {
  const html = await readFile(new URL("dist/home-zh.html", ROOT), "utf8");
  const zh = JSON.parse(await readFile(new URL("src/locales/zh.json", ROOT), "utf8"));
  const faqSource = await readFile(new URL("src/homeFaq.ts", ROOT), "utf8");
  const faqCompiled = await transform(faqSource, { loader: "ts", format: "esm", target: "es2020" });
  const { HOME_FAQ } = await import(`data:text/javascript;base64,${Buffer.from(faqCompiled.code).toString("base64")}`);

  assert.match(html, /<html lang="zh-Hans">/);
  assert.match(html, /<div id="root" data-oc-prerender="home" data-oc-locale="zh">/);
  assert.ok(html.includes(`<title>${zh.app.title}</title>`));
  assert.match(html, /<meta property="og:locale" content="zh_CN" \/>/);
  assert.ok(html.includes(`<h1 id="hero-title" class="title">${zh.hero.title}</h1>`));
  for (const item of HOME_FAQ.zh.slice(0, 3)) {
    assert.ok(html.includes(`<h3>${item.question}</h3>`), item.question);
  }
  assert.match(html, /<link rel="canonical" href="https:\/\/octocounts\.com\/zh" \/>/);
});

test("the home route serves the prerendered asset with the edge cache policy", async () => {
  const response = await onRequest(await homeAssetContext("/"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "public, s-maxage=3600, stale-while-revalidate=86400");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  const html = await response.text();
  assert.match(html, /data-oc-prerender="home" data-oc-locale="en"/);
  assert.match(html, /<h1 id="hero-title"/);
  // The canonical path determines language regardless of non-language query params;
  // explicit ?lng=en on /zh redirects in one hop to /.
  const plain = await onRequest(await homeAssetContext("/?utm_source=x"));
  assert.ok((await plain.text()).includes('data-oc-locale="en"'));
  const zhRedirect = await onRequest(await homeAssetContext("/zh?lng=en"));
  assert.equal(zhRedirect.status, 308);
  assert.equal(zhRedirect.headers.get("location"), "https://octocounts.com/");
  const zh = await onRequest(await homeAssetContext("/zh?utm_source=x"));
  const zhHtml = await zh.text();
  assert.ok(zhHtml.includes('data-oc-locale="zh"'), "/zh serves the zh prerender");
  assert.ok(zhHtml.includes("<html lang=\"zh-Hans\">"));
  assert.equal(zh.headers.get("cache-control"), "public, s-maxage=3600, stale-while-revalidate=86400");
});

test("a cold Chinese homepage streams its hero and caches only the complete asset", async () => {
  let writer;
  let fill;
  let fetches = 0;
  const context = {
    request: new Request("https://octocounts.com/zh"),
    waitUntil(work) { fill = work; },
    env: { ASSETS: { fetch() {
      fetches++;
      return new Response(new ReadableStream({ start(controller) { writer = controller; } }));
    } } },
  };
  const encoder = new TextEncoder();
  const reader = (await onRequest(context)).body.getReader();
  writer.enqueue(encoder.encode("<h1>代码行数</h1>"));
  assert.equal(new TextDecoder().decode((await reader.read()).value), "<h1>代码行数</h1>");
  writer.enqueue(encoder.encode("<footer>页脚</footer>"));
  writer.close();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "<footer>页脚</footer>");
  assert.equal((await reader.read()).done, true);
  await fill;
  assert.equal(await (await onRequest(context)).text(), "<h1>代码行数</h1><footer>页脚</footer>");
  assert.equal(fetches, 1);
});

test("a deploy missing its prerendered home degrades to the uncached SPA shell", async () => {
  const response = await onRequest(await homeAssetContext("/", { missingHome: true }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const html = await response.text();
  assert.match(html, /<div id="root"><\/div>/);
  assert.doesNotMatch(html, /data-oc-prerender/);
});

test("prerendered home assets are not crawlable at their .html paths", async () => {
  for (const [pathname, expected] of [
    ["/home.html", "https://octocounts.com/"],
    ["/home-zh.html", "https://octocounts.com/zh"],
  ]) {
    const response = await onRequest(requestContext(pathname));
    assert.equal(response.status, 308, pathname);
    assert.equal(response.headers.get("location"), expected, pathname);
  }
});

test("stats SSR renders the full citable aggregates and Dataset datePublished", async () => {
  const stats = {
    totals: { reportsGenerated: 4200, repositoriesAnalyzed: 3100, linesCounted: 123456789, codeLinesCounted: 98765432, languagesDetected: 87 },
    windows: { reportsToday: 5, reports7d: 40, reports30d: 150, repositoriesToday: 4, repositories7d: 33, repositories30d: 120 },
    sources: [
      { source: "web", reports: 2000 },
      { source: "extension", reports: 1500 },
      { source: "github_action", reports: 700 },
    ],
    languages: [{ language: "Rust", code: 5000000, lines: 6500000, reports: 300 }],
    topRepositories: [{
      provider: "github",
      owner: "torvalds",
      repo: "linux",
      publicPath: "/github/torvalds/linux",
      htmlUrl: "https://github.com/torvalds/linux",
      refName: "master",
      generatedAt: "2026-08-01T00:00:00Z",
      total: { files: 80000, lines: 40000000, code: 30000000, comments: 5000000, blanks: 5000000 },
      topLanguage: "C",
    }],
    recentRepositories: [],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(stats);
  let html;
  try {
    const response = await onRequest(await renderedContext("/stats"));
    html = await response.text();
  } finally {
    globalThis.fetch = originalFetch;
  }

  const text = visibleText(html);
  assert.match(html, /<h2>Source breakdown<\/h2>/);
  assert.match(text, /Website 2,000/);
  assert.match(text, /GitHub Action 700/);
  assert.match(html, /<h2>Language SLOC<\/h2>/);
  assert.match(text, /Rust · 300 reports 5M 5,000,000/);
  assert.match(text, /Counted code lines: 98,765,432/);
  assert.match(html, /<h2>Largest public repositories<\/h2>/);
  assert.match(html, /href="\/github\/torvalds\/linux"/);
  assert.match(text, /30,000,000/);
  assert.match(text, /40,000,000 total lines/);
  assert.match(html, /"@type":"Dataset"/);
  assert.match(html, /"datePublished":"2026-07-10"/);
  assert.deepEqual(JSON.parse(html.match(/id="octocounts-explore-bootstrap">([^<]*)<\/script>/)[1]).seeds["octocounts-stats-data"], stats);
  assert.match(html, /<div id="root" data-oc-ssr="explore" data-oc-hydrate="explore"[^>]*>/);
});

test("docs dateModified and sitemap lastmod follow the per-page content manifest", async () => {
  const manifest = JSON.parse(await readFile(new URL("content/content-manifest.json", ROOT), "utf8"));
  const edge = await readFile(new URL("functions/[[path]].js", ROOT), "utf8");

  // The functions file's STATIC_SITEMAP_ENTRIES must mirror the manifest's
  // XML-sitemap pages. llms.txt / llms-full.txt stay in the manifest as a
  // content-change record but are deliberately not sitemap entries.
  const manifestSitemapPages = Object.entries(manifest.pages).filter(([loc]) => !/\/llms(-full)?\.txt$/.test(loc));
  const entryRe = /\{ loc: "(https:\/\/octocounts\.com\/[^"]*)", lastmod: "(\d{4}-\d{2}-\d{2})" \}/g;
  const entries = [...edge.matchAll(entryRe)].map((match) => [match[1], match[2]]);
  assert.equal(entries.length, manifestSitemapPages.length, "STATIC_SITEMAP_ENTRIES count matches manifest");
  for (const [loc, lastmod] of entries) {
    assert.equal(lastmod, manifest.pages[loc], `${loc} functions lastmod matches manifest`);
  }

  // The generated static child must carry the same per-URL dates.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json([]);
  let staticXml;
  try {
    const response = await onRequest(await renderedContext("/sitemap-static.xml", {
      source: "https://github.com/trending",
      generatedAt: "2026-07-15T02:17:00Z",
      date: "2026-07-15",
      repositories: [],
    }));
    staticXml = await response.text();
  } finally {
    globalThis.fetch = originalFetch;
  }
  for (const [loc, lastmod] of manifestSitemapPages) {
    if (/\/(trending|stats|recent|popular|hall-of-monoliths)$/.test(loc)) continue; // dynamic dates are injected or omitted
    const block = staticXml.match(new RegExp(`<url>\\s*<loc>${loc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}<\\/loc>(?:\\s*<xhtml:link[^>]*>)*\\s*<lastmod>([^<]+)<\\/lastmod>`));
    assert.ok(block, `${loc} present in generated static sitemap`);
    assert.equal(block[1], lastmod, `${loc} generated sitemap lastmod matches manifest`);
  }

  // Docs TechArticle dateModified follows the same per-page date.
  for (const [slug] of docs) {
    const html = await readFile(new URL(`public/docs/${slug}.html`, ROOT), "utf8");
    const expected = manifest.pages[`https://octocounts.com/docs/${slug}`];
    assert.ok(html.includes(`"dateModified": "${expected}"`), `${slug} dateModified matches manifest (${expected})`);
  }

  // The refresh workflow no longer rewrites dates on every push (SG-07):
  // strip comment lines, then the remaining code must not touch any date.
  const script = await readFile(new URL("../../scripts/refresh-llms-lastupdated.mjs", import.meta.url), "utf8");
  const code = script.split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n");
  assert.doesNotMatch(code, /STATIC_SITEMAP_LASTMOD|dateModified|siteLastUpdated|Last-Updated/);
});

function withUserAgent(context, userAgent) {
  return { ...context, request: new Request(context.request.url, { headers: { "user-agent": userAgent } }) };
}

/// ASSETS mock backed by the real public/ tree, so docs markdown tests serve
/// the actual pre-generated .md files.
function docsAssetContext(pathname, userAgent) {
  return {
    request: new Request(`https://octocounts.com${pathname}`, userAgent ? { headers: { "user-agent": userAgent } } : undefined),
    env: {
      ASSETS: {
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          const filePath = /^\/(?:zh\/)?docs\/[a-z-]+$/.test(path) ? `${path}.html` : path;
          try {
            const body = await readFile(new URL(`public${filePath}`, ROOT), "utf8");
            return new Response(body, {
              status: 200,
              headers: { "content-type": filePath.endsWith(".md") ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8" },
            });
          } catch {
            return new Response("not found", { status: 404 });
          }
        },
      },
    },
  };
}

test("HTML, conditional responses and query variants share the repository purge tag", async () => {
  const restore = stubReportAndRelatedFetch({ reports: [] });
  const expected = "octo-repo-" + createHash("sha256").update("github:octo-org/octo-repo").digest("hex");
  try {
    for (const path of ["/github/octo-org/octo-repo", "/github/Octo-Org/Octo-Repo?ref=main"]) {
      const context = await renderedContext(path);
      const response = await onRequest(context);
      assert.ok(response.headers.get("cache-tag").split(",").includes(expected));
      if (path.includes("Octo-Org")) {
        assert.equal(response.status, 308);
        continue;
      }
      context.request = new Request(context.request, { headers: { "if-none-match": response.headers.get("etag") } });
      const conditional = await onRequest(context);
      assert.equal(conditional.status, 304);
      assert.equal(conditional.body, null);
      assert.ok(conditional.headers.get("cache-tag").split(",").includes(expected));
    }
  } finally {
    restore();
  }
});

test("report markdown twins mirror the SSR report via ?format=md and the .md suffix", async () => {
  const restore = stubReportAndRelatedFetch({
    reports: [
      { provider: "github", owner: "tokio-rs", repo: "axum", repoFullName: "tokio-rs/axum", publicPath: "/github/tokio-rs/axum", topLanguage: "Rust", totalCode: 16000, totalLines: 21000 },
    ],
  });
  try {
    for (const path of [
      "/github/octo-org/octo-repo?format=md",
      "/github/octo-org/octo-repo.md",
      "/github/octo-org/octo-repo/tree/main.md",
    ]) {
      const response = await onRequest(await renderedContext(path));
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get("content-type") ?? "", /^text\/markdown; charset=utf-8/, path);
      assert.equal(response.headers.get("cache-control"), "public, max-age=60, s-maxage=86400, stale-while-revalidate=3600", path);
      const tags = response.headers.get("cache-tag").split(",");
      assert.ok(tags.includes("octo-html"));
      for (const repository of ["octo-org/octo-repo", "tokio-rs/axum"]) {
        assert.ok(tags.includes("octo-repo-" + createHash("sha256").update(`github:${repository}`).digest("hex")));
      }
      const md = await response.text();
      assert.match(md, /^# octo-org\/octo-repo SLOC report\n/, path);
      assert.match(md, /## Repository size insights/, path);
      assert.match(md, /\| Language \| Files \| Lines \| Code \| Comments \| Blanks \|/, path);
      assert.match(md, /\| Rust \| 80 \| 16,000 \| 12,000 \| 2,500 \| 1,500 \|/, path);
      assert.match(md, /### How can I reproduce the octo-org\/octo-repo line count\?/, path);
      assert.ok(md.includes("- [tokio-rs/axum](https://octocounts.com/github/tokio-rs/axum) — Rust, 16,000 code lines"), path);
      assert.ok(md.includes("[Counting methodology](https://octocounts.com/docs/methodology)"), path);
      // Markdown must not leak HTML markup from the page templates.
      assert.doesNotMatch(md, /<[a-z][^>]*>/i, path);
    }
  } finally {
    restore();
  }
});

const REPRODUCIBLE_OPTIONS = {
  ignoredDirs: [],
  ignoredLanguages: [],
  profile: "default",
  includeDocs: true,
  includeTests: true,
  includeGenerated: true,
};
const REPRODUCIBLE_SNAPSHOT_URL = `https://octocounts.com/github/octo-org/octo-repo/commit/${RELATED_REPORT_FIXTURE.commitSha}?analysis=${encodeURIComponent(JSON.stringify(REPRODUCIBLE_OPTIONS))}`;
const REPRODUCIBLE_REPORT_FIXTURE = {
  ...RELATED_REPORT_FIXTURE,
  analysisKey: "tokei-13.0.0:default",
  analysisOptions: REPRODUCIBLE_OPTIONS,
  snapshotUrl: REPRODUCIBLE_SNAPSHOT_URL,
};

test("curated comparisons expose effective rules and saved citations in every representation", async () => {
  const policy = { version: "directories-v1", includeDocs: false, includeTests: false, includeGenerated: false, ignoredDirs: ["docs", "tests"], ignoredLanguages: [], repositoryAttributes: { status: "off" } };
  for (const status of ["same", "different", "unknown"]) {
    const fixtures = structuredClone(CURATED_FIXTURES);
    for (const name of ["react/react", "vuejs/core"]) {
      const report = fixtures[name];
      report.countingPolicy = structuredClone(policy);
      report.tokeiVersion = "tokei-14.0.0";
      report.snapshotUrl = `${report.canonicalUrl}/commit/${report.commitSha}?reportId=${name.replaceAll("/", "-")}`;
    }
    if (status === "different") fixtures["vuejs/core"].countingPolicy.includeTests = true;
    if (status === "unknown") delete fixtures["vuejs/core"].countingPolicy;
    const restore = stubReportFetch(fixtures);
    try {
      const html = await (await onRequest(await renderedContext("/compare/react-vs-vue"))).text();
      const md = await (await onRequest(await renderedContext("/compare/react-vs-vue.md"))).text();
      const model = JSON.parse(html.match(/id="octocounts-compare-data">([^<]*)<\/script>/)[1]);
      assert.equal(model.compatibility, status);
      if (status !== "same") {
        assert.match(model.summaryText, /No ratio is given because/);
        assert.doesNotMatch(model.summaryText, /\d+(?:\.\d+)?x /);
      }
      assert.ok(html.includes(model.policyText));
      assert.ok(md.includes(model.policyText));
      assert.match(model.methodologyText, /tokei/);
      assert.match(model.policyText, /docs excluded, tests excluded, generated files excluded/);
      assert.match(model.policyText, /\d+ ignored directory names|ignored directory names: docs, tests/);
      for (const side of [model.left, model.right]) {
        assert.ok(html.includes(`href="${side.snapshotUrl}"`));
        assert.ok(md.includes(`](${side.snapshotUrl})`));
      }
      assert.doesNotMatch(html, /meaningful share of each count exists to keep the framework correct/);
    } finally {
      restore();
    }
  }
});

test("shared policy comparison checks engine and effective rules without comparing declaration match counts", () => {
  const left = { tokeiVersion: "tokei-14.0.0", countingPolicy: { version: "attributes-v1", includeDocs: false, includeTests: false, includeGenerated: false, ignoredDirs: ["tests", "docs"], ignoredLanguages: ["JSON"], repositoryAttributes: { status: "applied", excludedFiles: 2 } } };
  const right = structuredClone(left);
  right.countingPolicy.ignoredDirs = ["docs", "tests", "tests"];
  right.countingPolicy.ignoredLanguages = ["json"];
  right.countingPolicy.repositoryAttributes = { status: "none-found", excludedFiles: 0 };
  assert.equal(comparePolicies(left, right).status, "same");
  right.tokeiVersion = "tokei-12.1";
  assert.equal(comparePolicies(left, right).status, "different");
  delete right.countingPolicy;
  assert.equal(comparePolicies(left, right).status, "unknown");
});

test("legacy Dataset downloads retain the measured ref instead of falling back to the default branch", async () => {
  const fixture = { ...RELATED_REPORT_FIXTURE, refName: "release/v1" };
  const restore = stubReportAndRelatedFetch({ reports: [] }, fixture);
  try {
    const html = await (await onRequest(await renderedContext("/github/octo-org/octo-repo/tree/release/v1"))).text();
    const graph = JSON.parse(html.match(/<script type="application\/ld\+json">([^<]*)<\/script>/)[1])["@graph"];
    const download = new URL(graph.find((node) => node["@type"] === "Dataset").distribution.contentUrl);
    assert.equal(download.searchParams.get("refName"), "release/v1");
  } finally {
    restore();
  }
});

test("explicit refs keep their identity in canonical, Markdown and Dataset URLs", async (t) => {
  for (const [kind, reference] of [["tree", "release/v1"], ["tree", "deadbee"], ["tree", "feature.html"], ["commit", RELATED_REPORT_FIXTURE.commitSha.slice(0, 12)]]) {
    const fixture = { ...RELATED_REPORT_FIXTURE, refName: kind === "tree" ? reference : "main" };
    const path = `/github/octo-org/octo-repo/${kind}/${reference}`;
    const calls = [];
    t.mock.method(globalThis, "fetch", async (raw) => {
      const url = new URL(raw);
      if (url.pathname === "/api/seo/report") { calls.push(url); return Response.json(fixture); }
      return Response.json({ reports: [] });
    });
    const response = await onRequest(await renderedContext(path));
    assert.equal(response.status, 200, path);
    const html = await response.text();
    const canonical = `https://octocounts.com${path}`;
    assert.ok(html.includes(`<link rel="canonical" href="${canonical}"`), path);
    assert.ok(html.includes(`type="text/markdown" href="${canonical}?format=md"`), path);
    const dataset = JSON.parse(html.match(/<script type="application\/ld\+json">([^<]*)<\/script>/)[1])["@graph"].find((node) => node["@type"] === "Dataset");
    assert.equal(dataset.url, canonical);
    const download = new URL(dataset.distribution.contentUrl);
    assert.equal(download.searchParams.get("refName"), reference);
    assert.equal(download.searchParams.get("refKind"), kind);
    const markdown = await onRequest(await renderedContext(`${path}?format=md`));
    assert.equal(markdown.status, 200);
    assert.match(await markdown.text(), new RegExp(fixture.commitSha.slice(0, 12)));
    assert.ok(calls.every((url) => url.searchParams.get("refName") === reference && url.searchParams.get("refKind") === kind));
    t.mock.restoreAll();
  }
});

test("tree URLs consolidate only when the root serves the same saved report and ref", async (t) => {
  const branch = { ...RELATED_REPORT_FIXTURE, reportId: "branch-id" };
  const rootUrl = branch.canonicalUrl;
  const tree = `${branch.publicPath}/tree/main`;
  for (const [root, expected] of [
    [branch, rootUrl],
    [{ ...branch, reportId: "other-id" }, `https://octocounts.com${tree}`],
    [{ ...branch, refName: "release" }, `https://octocounts.com${tree}`],
    [null, `https://octocounts.com${tree}`],
  ]) {
    t.mock.method(globalThis, "fetch", async (raw) => {
      const url = new URL(raw);
      if (url.pathname === "/api/seo/related") return Response.json({ reports: [] });
      if (url.searchParams.has("refName")) return Response.json(branch);
      if (!root) throw new DOMException("Timed out", "TimeoutError");
      return Response.json(root);
    });
    const response = await onRequest(await renderedContext(tree));
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes(`rel="canonical" href="${expected}"`));
    assert.ok(html.includes(`type="text/markdown" href="${expected}?format=md"`));
    t.mock.restoreAll();
  }
});

test("commit and tree views carry distinct ref metadata and commits stay noindex", async () => {
  const restore = stubReportAndRelatedFetch({ reports: [] });
  try {
    const commit = await onRequest(await renderedContext("/github/octo-org/octo-repo/commit/abcdef123456"));
    assert.equal(commit.status, 200);
    const commitHtml = await commit.text();
    assert.match(commitHtml, /<meta name="robots" content="noindex,follow"/);
    assert.match(commitHtml, /<title>octo-org\/octo-repo @ abcdef123456: 15,000 lines of code/);
    assert.match(commitHtml, /<meta name="description" content="octo-org\/octo-repo @ abcdef123456 has 15,000 lines of code/);

    const tree = await onRequest(await renderedContext("/github/octo-org/octo-repo/tree/main"));
    const treeHtml = await tree.text();
    assert.match(treeHtml, /<title>octo-org\/octo-repo @ main: 15,000 lines of code/);
    assert.match(treeHtml, /<meta name="description" content="octo-org\/octo-repo @ main has 15,000 lines of code/);
  } finally { restore(); }
});

test("a commit URL never publishes another commit's report", async () => {
  const restore = stubReportAndRelatedFetch({ reports: [] });
  try {
    for (const suffix of ["", ".md"]) {
      const response = await onRequest(await renderedContext(`/github/octo-org/octo-repo/commit/0000000${suffix}`));
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
  } finally { restore(); }
});

test("report SSR, JSON-LD, summary, and markdown expose the reproducible snapshot link when the configuration is known", async () => {
  const restore = stubReportAndRelatedFetch({ reports: [] }, REPRODUCIBLE_REPORT_FIXTURE);
  try {
    const htmlResponse = await onRequest(await renderedContext("/github/octo-org/octo-repo"));
    const html = await htmlResponse.text();
    assert.match(html, /<h2>Reproduce this report<\/h2>/);
    assert.ok(html.includes(`<a href="${REPRODUCIBLE_SNAPSHOT_URL}" rel="nofollow">Reproduce this exact report and configuration</a>`));
    assert.doesNotMatch(html, /Configuration unknown/);
    // The Dataset node carries the stable configuration digest.
    const jsonLd = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(jsonLd);
    assert.match(jsonLd[1], /"identifier":"tokei-13\.0\.0:default"/);
    // The hydration summary passes the new fields through to the client.
    const summary = html.match(/<script type="application\/json" id="octocounts-report-summary">([\s\S]*?)<\/script>/);
    assert.ok(summary);
    assert.match(summary[1], /"analysisKey":"tokei-13\.0\.0:default"/);
    assert.ok(summary[1].includes(`"snapshotUrl":"${REPRODUCIBLE_SNAPSHOT_URL}"`));

    const mdResponse = await onRequest(await renderedContext("/github/octo-org/octo-repo?format=md"));
    const md = await mdResponse.text();
    assert.ok(md.includes(`[Reproduce this exact report and configuration](${REPRODUCIBLE_SNAPSHOT_URL}).`));
    assert.doesNotMatch(md, /Configuration unknown/);
    assert.doesNotMatch(md, /<[a-z][^>]*>/i);
  } finally {
    restore();
  }
});

test("reports without option tracking say the configuration is unknown instead of claiming defaults", async () => {
  // RELATED_REPORT_FIXTURE predates analysisKey/analysisOptions/snapshotUrl.
  const restore = stubReportAndRelatedFetch({ reports: [] });
  try {
    const htmlResponse = await onRequest(await renderedContext("/github/octo-org/octo-repo"));
    const html = await htmlResponse.text();
    assert.match(html, /<h2>Reproduce this report<\/h2>/);
    assert.ok(html.includes("<p>Configuration unknown; this report predates option tracking.</p>"));
    assert.doesNotMatch(html, /Reproduce this exact report/);
    const jsonLd = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(jsonLd);
    assert.doesNotMatch(jsonLd[1], /"identifier"/);
    const summary = html.match(/<script type="application\/json" id="octocounts-report-summary">([\s\S]*?)<\/script>/);
    assert.ok(summary);
    assert.doesNotMatch(summary[1], /"analysisKey"/);
    assert.doesNotMatch(summary[1], /"snapshotUrl"/);
    assert.doesNotMatch(html, /default configuration/i);

    const mdResponse = await onRequest(await renderedContext("/github/octo-org/octo-repo?format=md"));
    const md = await mdResponse.text();
    assert.ok(md.includes("Configuration unknown; this report predates option tracking."));
    assert.doesNotMatch(md, /Reproduce this exact report/);
    assert.doesNotMatch(md, /default configuration/i);
  } finally {
    restore();
  }
});

test("report markdown handles missing reports and transient failures like the HTML page", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("backend exploded", { status: 500 });
  try {
    const response = await onRequest(await renderedContext("/github/octo-org/octo-repo.md"));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
  } finally {
    globalThis.fetch = originalFetch;
  }

  globalThis.fetch = async () => new Response("report was not found", { status: 404 });
  try {
    const response = await onRequest(await renderedContext("/github/octo-org/octo-repo?format=md"));
    // A genuinely missing report answers 404 in both formats — the fallback
    // body still renders (browsers and the JS analysis flow keep working),
    // but crawlers see the real status instead of a soft-404 200.
    assert.equal(response.status, 404);
    assert.match(response.headers.get("content-type") ?? "", /^text\/markdown/);
    assert.equal(response.headers.get("cache-control"), "public, max-age=60, s-maxage=1800, stale-while-revalidate=3600");
    assert.match(await response.text(), /No cached report exists yet for octo-org\/octo-repo/);

    const htmlResponse = await onRequest(await renderedContext("/github/octo-org/octo-repo"));
    assert.equal(htmlResponse.status, 404);
    assert.equal(htmlResponse.headers.get("cache-control"), "public, max-age=60, s-maxage=1800, stale-while-revalidate=3600");
    const html = await htmlResponse.text();
    assert.match(html, /<meta name="robots" content="noindex,follow/);
    assert.match(html, /No cached report exists yet/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("canonical reports serve indexable HTML to AI, search and training crawlers", async () => {
  const restore = stubReportAndRelatedFetch({ reports: [] });
  try {
    for (const ua of [
      "Mozilla/5.0 (compatible; OAI-SearchBot/1.0)",
      "ChatGPT-User/1.0",
      "PerplexityBot/1.0",
      "Perplexity-User/1.0",
      "ClaudeBot/1.0",
      "Claude-User/1.0",
      "Google-Extended",
      "Applebot/0.1",
    ]) {
      const response = await onRequest(withUserAgent(await renderedContext("/github/octo-org/octo-repo"), ua));
      assert.match(response.headers.get("content-type") ?? "", /^text\/html/, ua);
      assert.equal(response.headers.get("x-robots-tag"), null, ua);
      assert.equal(response.headers.get("vary"), "Accept", ua);
      assert.match(await response.text(), /content="index,follow/);
    }
    // Cloaking guard: search engine crawlers and training crawlers must see
    // exactly the HTML a browser gets.
    for (const ua of [
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
      "GPTBot/1.0",
      "CCBot/2.0 (https://commoncrawl.org/faq/)",
      "anthropic-ai",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0",
    ]) {
      const response = await onRequest(withUserAgent(await renderedContext("/github/octo-org/octo-repo"), ua));
      assert.match(response.headers.get("content-type") ?? "", /^text\/html/, ua);
      assert.equal(response.headers.get("cache-control"), "public, max-age=60, s-maxage=86400, stale-while-revalidate=3600", ua);
      assert.equal(response.headers.get("vary"), "Accept", ua);
    }
    // Explicit markdown URLs have their own cache key, so they keep the shared
    // cache headers even when a retrieval bot asks for them.
    const explicit = await onRequest(withUserAgent(await renderedContext("/github/octo-org/octo-repo?format=md"), "PerplexityBot/1.0"));
    assert.match(explicit.headers.get("content-type") ?? "", /^text\/markdown/);
    assert.equal(explicit.headers.get("x-robots-tag"), "noindex, follow");
    assert.equal(explicit.headers.get("cache-control"), "public, max-age=60, s-maxage=86400, stale-while-revalidate=3600");
    assert.equal(explicit.headers.get("vary"), "Accept");
  } finally {
    restore();
  }
});

test("curated comparison markdown mirrors the SSR comparison", async () => {
  const restore = stubReportFetch(CURATED_FIXTURES);
  try {
    for (const path of ["/compare/react-vs-vue?format=md", "/compare/react-vs-vue.md"]) {
      const response = await onRequest(await renderedContext(path));
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get("content-type") ?? "", /^text\/markdown; charset=utf-8/, path);
      assert.equal(response.headers.get("cache-control"), "public, s-maxage=3600, stale-while-revalidate=86400", path);
      const md = await response.text();
      assert.match(md, /^# React vs Vue: source lines of code compared\n/, path);
      assert.ok(md.includes("| Metric | [react/react](https://octocounts.com/github/react/react) | [vuejs/core](https://octocounts.com/github/vuejs/core) |"), path);
      assert.match(md, /\| Code lines \| 152,488 \| 89,302 \|/, path);
      assert.ok(md.includes(CURATED_FIXTURES["react/react"].commitSha.slice(0, 12)), path);
      assert.ok(md.includes(CURATED_FIXTURES["vuejs/core"].commitSha.slice(0, 12)), path);
      assert.match(md, /\[counting methodology\]\(https:\/\/octocounts\.com\/docs\/methodology\)/, path);
      assert.match(md, /code size is not code quality/i, path);
    }
    // Canonical comparison URLs use the browser HTML for AI crawlers too.
    const bot = await onRequest(withUserAgent(await renderedContext("/compare/react-vs-vue"), "PerplexityBot/1.0"));
    assert.match(bot.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(bot.headers.get("x-robots-tag"), null);
    assert.equal(bot.headers.get("vary"), "Accept");
  } finally {
    restore();
  }
});

test("curated comparison markdown keeps the short-cache answer when a report is missing", async () => {
  const restore = stubReportFetch({ "react/react": CURATED_FIXTURES["react/react"] });
  try {
    const response = await onRequest(await renderedContext("/compare/react-vs-vue.md"));
    // Missing reports now answer 404 (matching report pages) while still
    // serving the explanatory markdown body.
    assert.equal(response.status, 404);
    assert.match(response.headers.get("content-type") ?? "", /^text\/markdown/);
    assert.equal(response.headers.get("cache-control"), "public, max-age=60, s-maxage=1800, stale-while-revalidate=3600");
    assert.match(await response.text(), /not available for both repositories yet/);
  } finally {
    restore();
  }
});

test("trending and stats serve markdown twins on request but keep HTML for retrieval bots", async () => {
  const snapshot = {
    source: "https://github.com/trending",
    period: "daily",
    generatedAt: "2026-07-15T02:17:00Z",
    date: "2026-07-15",
    repositories: [{
      rank: 1,
      owner: "octo-org",
      name: "octo-repo",
      fullName: "octo-org/octo-repo",
      description: "A useful repository.",
      language: "Rust",
      starsToday: 1234,
      totalStars: 12345,
      htmlUrl: "https://github.com/octo-org/octo-repo",
      publicPath: "/github/octo-org/octo-repo",
    }],
  };
  for (const path of ["/trending.md", "/trending?format=md"]) {
    const response = await onRequest(await renderedContext(path, snapshot));
    assert.match(response.headers.get("content-type") ?? "", /^text\/markdown/, path);
    assert.equal(response.headers.get("cache-control"), "public, s-maxage=3600, stale-while-revalidate=86400", path);
    const md = await response.text();
    assert.match(md, /^# Trending GitHub repositories\n/, path);
    assert.ok(md.includes("1. [octo-org/octo-repo](https://octocounts.com/github/octo-org/octo-repo) — A useful repository. — SLOC: no count available (1,234 stars today, Rust)"), path);
  }
  // Canonical collection URLs are HTML for every user agent.
  const bot = await onRequest(withUserAgent(await renderedContext("/trending", snapshot), "PerplexityBot/1.0"));
  assert.match(bot.headers.get("content-type") ?? "", /^text\/html/);
  assert.equal(bot.headers.get("x-robots-tag"), null);
  assert.equal(bot.headers.get("vary"), "Accept");

  // Ordinary browsers (and Googlebot, deliberately) keep HTML.
  const browser = await onRequest(await renderedContext("/trending", snapshot));
  assert.match(browser.headers.get("content-type") ?? "", /^text\/html/);

  const stats = {
    ...EMPTY_STATS,
    totals: { reportsGenerated: 4200, repositoriesAnalyzed: 3100, linesCounted: 123456789, codeLinesCounted: 98765432, languagesDetected: 87 },
    sources: [{ source: "web", reports: 2000 }],
    languages: [{ language: "Rust", code: 5000000, lines: 6500000, reports: 300 }],
    topRepositories: [{
      provider: "github",
      owner: "torvalds",
      repo: "linux",
      publicPath: "/github/torvalds/linux",
      generatedAt: "2026-11-03T00:00:00Z",
      total: { files: 80000, lines: 40000000, code: 30000000, comments: 5000000, blanks: 5000000 },
    }],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(stats);
  try {
    const response = await onRequest(await renderedContext("/stats?format=md"));
    assert.match(response.headers.get("content-type") ?? "", /^text\/markdown/);
    assert.equal(response.headers.get("cache-control"), "public, s-maxage=3600, stale-while-revalidate=86400");
    const md = await response.text();
    assert.match(md, /^# GitHub Lines of Code Statistics\n/);
    assert.match(md, /## Where analyses come from\n\n- Web app: 2,000 reports/);
    assert.match(md, /## Language coverage\n\n- Rust: 5,000,000 code lines across 300 reports/);
    assert.ok(md.includes("1. [torvalds/linux](https://octocounts.com/github/torvalds/linux) — 30,000,000 code lines (40,000,000 total lines)"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("docs pages serve their pre-generated markdown twins", async () => {
  // The shared `docs` list pins the legacy-redirect corpus; the glossary has
  // no legacy .html URL but still gets a markdown twin.
  const docsWithGlossary = [...docs, ["glossary", "https://octocounts.com/docs/glossary"]];
  for (const [slug] of docsWithGlossary) {
    const file = await readFile(new URL(`public/docs/${slug}.md`, ROOT), "utf8");
    assert.match(file, /^# /, slug);

    for (const path of [`/docs/${slug}?format=md`, `/docs/${slug}.md`]) {
      const response = await onRequest(docsAssetContext(path));
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get("content-type") ?? "", /^text\/markdown; charset=utf-8/, path);
      assert.equal(response.headers.get("cache-control"), "public, max-age=3600", path);
      assert.equal(await response.text(), file, path);
    }

    const bot = await onRequest(docsAssetContext(`/docs/${slug}`, "ClaudeBot/1.0"));
    assert.match(bot.headers.get("content-type") ?? "", /^text\/html/, `${slug} bot`);
    assert.equal(bot.headers.get("x-robots-tag"), null, `${slug} bot`);

    const browser = await onRequest(docsAssetContext(`/docs/${slug}`));
    assert.match(browser.headers.get("content-type") ?? "", /^text\/html/, `${slug} browser`);
  }
});

test("/research serves its static HTML without a directory-redirect loop and honors markdown twins", async () => {
  const researchAssetContext = (pathname, userAgent) => ({
    request: new Request(`https://octocounts.com${pathname}`, userAgent ? { headers: { "user-agent": userAgent } } : undefined),
    env: {
      ASSETS: {
        // Mirrors Cloudflare Pages asset serving: extensionless URLs resolve
        // to the .html file; requesting an .html path directly would 308.
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          const filePath = path === "/research" ? "/research.html" : path;
          try {
            const body = await readFile(new URL(`public${filePath}`, ROOT), "utf8");
            return new Response(body, {
              status: 200,
              headers: { "content-type": filePath.endsWith(".md") ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8" },
            });
          } catch {
            return new Response("not found", { status: 404 });
          }
        },
      },
    },
  });

  const html = await readFile(new URL("public/research.html", ROOT), "utf8");
  const response = await onRequest(researchAssetContext("/research"));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
  // public/research.html ships its own analytics boot, so the body streams
  // through untouched (no double tag, no rewriting) and the asset layer's
  // validators survive.
  assert.equal(await response.text(), html);
  assert.equal((html.match(/src="\/analytics\.js"/g) ?? []).length, 1);

  // The canonical URL is slash-free: /research/ redirects to it instead of
  // looping (the asset server 308s /research → /research/ for directories;
  // research is a single research.html file, so the slash-strip rule wins).
  const slashed = await onRequest(researchAssetContext("/research/"));
  assert.equal(slashed.status, 308);
  assert.equal(slashed.headers.get("location"), "https://octocounts.com/research");

  const md = await readFile(new URL("public/research.md", ROOT), "utf8");
  for (const path of ["/research?format=md", "/research.md"]) {
    const mdResponse = await onRequest(researchAssetContext(path));
    assert.equal(mdResponse.status, 200, path);
    assert.match(mdResponse.headers.get("content-type") ?? "", /^text\/markdown; charset=utf-8/, path);
    assert.equal(await mdResponse.text(), md, path);
  }

  const bot = await onRequest(researchAssetContext("/research", "ClaudeBot/1.0"));
  assert.match(bot.headers.get("content-type") ?? "", /^text\/html/, "canonical bot response");
  assert.equal(bot.headers.get("x-robots-tag"), null);
});

test("HTML pages advertise their markdown twin with a text/markdown alternate link", async () => {
  const restoreReports = stubReportAndRelatedFetch({ reports: [] });
  try {
    const response = await onRequest(await renderedContext("/github/octo-org/octo-repo"));
    const html = await response.text();
    assert.ok(html.includes('<link rel="alternate" type="text/markdown" href="https://octocounts.com/github/octo-org/octo-repo?format=md" />'));
  } finally {
    restoreReports();
  }

  const restoreCompare = stubReportFetch(CURATED_FIXTURES);
  try {
    const response = await onRequest(await renderedContext("/compare/react-vs-vue"));
    assert.ok((await response.text()).includes('<link rel="alternate" type="text/markdown" href="https://octocounts.com/compare/react-vs-vue.md" />'));
  } finally {
    restoreCompare();
  }

  const trending = await onRequest(await renderedContext("/trending", {
    source: "https://github.com/trending",
    generatedAt: "2026-07-15T02:17:00Z",
    date: "2026-07-15",
    repositories: [],
  }));
  assert.ok((await trending.text()).includes('<link rel="alternate" type="text/markdown" href="https://octocounts.com/trending.md" />'));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(EMPTY_STATS);
  try {
    const stats = await onRequest(await renderedContext("/stats"));
    assert.ok((await stats.text()).includes('<link rel="alternate" type="text/markdown" href="https://octocounts.com/stats.md" />'));
  } finally {
    globalThis.fetch = originalFetch;
  }

  for (const [slug] of [...docs, ["glossary"]]) {
    const html = await readFile(new URL(`public/docs/${slug}.html`, ROOT), "utf8");
    assert.ok(html.includes(`<link rel="alternate" type="text/markdown" href="https://octocounts.com/docs/${slug}.md" />`), slug);
  }
});

test("compare registry targets stay well-formed and yugabyte keeps its real repo name", async () => {
  const slugs = new Set();
  for (const entry of COMPARE_REGISTRY) {
    assert.match(entry.slug, /^[a-z0-9-]+$/, entry.slug);
    assert.ok(!slugs.has(entry.slug), `duplicate slug ${entry.slug}`);
    assert.ok(adjacentComparisons(entry.slug).length >= 4, `${entry.slug} needs topical adjacent comparisons`);
    slugs.add(entry.slug);
    for (const side of [entry.left, entry.right]) {
      assert.match(`${side.owner}/${side.repo}`, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, `${entry.slug} target`);
    }
  }
  const yugabyte = COMPARE_REGISTRY.find((entry) => entry.slug === "cockroachdb-vs-yugabyte");
  assert.ok(yugabyte, "cockroachdb-vs-yugabyte entry exists");
  assert.deepEqual(yugabyte.right, { owner: "yugabyte", repo: "yugabyte-db" });
  const llms = await readFile(new URL("public/llms-full.txt", ROOT), "utf8");
  assert.ok(llms.includes("`cockroachdb-vs-yugabyte`"));
  assert.doesNotMatch(llms, /yugabyte\/yugabyte[)\s]/);
});

test("llms.txt stays an index and llms-full.txt carries the generated comparison list", async () => {
  const llms = await readFile(new URL("public/llms.txt", ROOT), "utf8");
  const full = await readFile(new URL("public/llms-full.txt", ROOT), "utf8");
  assert.match(llms, /^Markdown Versions: .+\.md/m);
  assert.match(llms, /^- \[Glossary\]\(https:\/\/octocounts\.com\/docs\/glossary\): /m);
  assert.match(llms, /^- \[All guides\]\(https:\/\/octocounts\.com\/docs\): /m);
  assert.doesNotMatch(llms, /BEGIN COMPARE PAGES/);
  assert.ok(full.length > llms.length, "the full context is a superset, not a shorter file");
  const generated = full.match(/<!-- BEGIN COMPARE PAGES[\s\S]*?END COMPARE PAGES -->/);
  assert.ok(generated, "generated compare block exists");
  assert.ok(generated[0].includes("https://octocounts.com/compare.md"));
  for (const entry of COMPARE_REGISTRY) assert.ok(generated[0].includes(`\`${entry.slug}\``), entry.slug);
  // Every guide in the sitemap is listed in the full context; the short file
  // stays a curated index and links the complete guide hub.
  const edge = await readFile(new URL("functions/[[path]].js", ROOT), "utf8");
  for (const [, loc] of edge.matchAll(/\{ loc: "(https:\/\/octocounts\.com\/docs(?:\/[^"]*)?)", lastmod/g)) {
    assert.ok(full.includes(`${loc})`), `llms-full.txt lists ${loc}`);
  }
});

test("docs pages serve the GitHub language bar alternative page and its markdown twin", async () => {
  const file = await readFile(new URL("public/docs/github-language-bar-alternative.md", ROOT), "utf8");
  assert.match(file, /^# /);

  for (const path of ["/docs/github-language-bar-alternative?format=md", "/docs/github-language-bar-alternative.md"]) {
    const response = await onRequest(docsAssetContext(path));
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type") ?? "", /^text\/markdown; charset=utf-8/, path);
    assert.equal(await response.text(), file, path);
  }
});

test("docs pages serve the best SLOC counter tools comparison and its markdown twin", async () => {
  const file = await readFile(new URL("public/docs/best-sloc-counter-tools.md", ROOT), "utf8");
  assert.match(file, /^# /);

  for (const path of ["/docs/best-sloc-counter-tools?format=md", "/docs/best-sloc-counter-tools.md"]) {
    const response = await onRequest(docsAssetContext(path));
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type") ?? "", /^text\/markdown; charset=utf-8/, path);
    assert.equal(await response.text(), file, path);
  }
});

test("sitemaps list the docs glossary alongside the other docs", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json([]);
  try {
    const generated = await onRequest(await renderedContext("/sitemap-static.xml", {
      source: "https://github.com/trending",
      generatedAt: "2026-07-15T02:17:00Z",
      date: "2026-07-15",
      repositories: [],
    }));
    const xml = await generated.text();
    assert.match(xml, /<loc>https:\/\/octocounts\.com\/docs\/glossary<\/loc>/);
    assert.match(xml, /<loc>https:\/\/octocounts\.com\/docs\/github-language-bar-alternative<\/loc>/);
    assert.match(xml, /<loc>https:\/\/octocounts\.com\/docs\/best-sloc-counter-tools<\/loc>/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("extension landing page serves complete SSR content with real store links", async () => {
  const response = await onRequest(await renderedContext("/extension"));
  assert.equal(response.status, 200);
  const html = await response.text();
  // Title trimmed to 60 chars including the "| OctoCounts" suffix (H5).
  assert.ok(html.includes("<title>GitHub SLOC extension for Chrome, Edge, Firefox | OctoCounts</title>"));
  assert.ok(html.includes('<link rel="canonical" href="https://octocounts.com/extension" />'));
  assert.ok(html.includes("<h1>See GitHub code statistics in your browser</h1>"));
  assert.equal((html.match(/<h1[ >]/g) ?? []).length, 1);
  for (const store of ["chromewebstore.google.com", "microsoftedge.microsoft.com", "addons.mozilla.org"]) {
    assert.ok(html.includes(store), `store link ${store}`);
  }
  // Visible facts only: no ratings or install counts anywhere in the schema.
  const jsonLd = html.match(/<script type="application\/ld\+json">([^<]*)<\/script>/);
  assert.doesNotMatch(jsonLd[1], /aggregateRating|ratingCount|userCount|installCount/i);
  const graph = JSON.parse(jsonLd[1])["@graph"];
  assert.ok(graph.some((node) => node["@type"] === "SoftwareApplication" && node.offers.price === "0"));
  assert.ok(graph.some((node) => node["@type"] === "FAQPage"));
  // Markdown twin carries the same install links.
  const md = await (await onRequest(await renderedContext("/extension.md"))).text();
  for (const store of ["chromewebstore.google.com", "microsoftedge.microsoft.com", "addons.mozilla.org"]) {
    assert.ok(md.includes(store), `markdown store link ${store}`);
  }
});

test("sitemap includes the extension landing page", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json([]);
  try {
    const generated = await (await onRequest(await renderedContext("/sitemap-static.xml", {
      source: "https://github.com/trending", generatedAt: "2026-07-15T02:17:00Z", date: "2026-07-15", repositories: [],
    }))).text();
    assert.ok(generated.includes("<loc>https://octocounts.com/extension</loc>"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("editorial compare pages carry scoped, sourced explanations in every format", async () => {
  const restore = stubReportFetch(CURATED_FIXTURES);
  try {
    const [htmlResponse, mdResponse] = await Promise.all([
      onRequest(await renderedContext("/compare/react-vs-vue")),
      onRequest(await renderedContext("/compare/react-vs-vue.md")),
    ]);
    const html = await htmlResponse.text();
    const md = await mdResponse.text();
    for (const [source, label] of [[html, "HTML"], [md, "markdown"]]) {
      assert.ok(source.includes("About this comparison"), `${label} editorial heading`);
      assert.ok(source.includes("react/react is a monorepo"), `${label} scope statement`);
      assert.ok(source.includes("historical context"), `${label} distinguishes background from measured language shares`);
      assert.ok(source.includes("Neither number predicts the size, performance, or quality"), `${label} caution`);
      assert.ok(source.includes("https://github.com/react/react"), `${label} source link`);
      assert.ok(source.includes("Statements verified 2026-10-16"), `${label} verification date`);
    }
    // The client view model carries the same editorial (SG-01 parity).
    const model = JSON.parse(html.match(/<script type="application\/json" id="octocounts-compare-data">([^<]*)<\/script>/)[1]);
    assert.equal(model.editorial.scope.includes("monorepo"), true);
    assert.equal(model.editorial.insights.length >= 1, true);
    // Pages without editorial are unchanged.
    const plain = await (await onRequest(await renderedContext("/compare/vite-vs-webpack"))).text();
    assert.ok(plain.includes("About this comparison") === false || plain.includes("vitejs/vite is the Vite core repository"));
  } finally {
    restore();
  }
});

test("legacy AI_MARKDOWN_UA settings cannot change canonical HTML or explicit Markdown", async () => {
  const context = await renderedContext("/github/octo-org/octo-repo");
  context.env.SEO_API_BASE = "https://api.test";
  context.env.AI_MARKDOWN_UA = "1";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    provider: "github", owner: "octo-org", repo: "octo-repo", repoFullName: "octo-org/octo-repo",
    htmlUrl: "https://github.com/octo-org/octo-repo", publicPath: "/github/octo-org/octo-repo",
    canonicalUrl: "https://octocounts.com/github/octo-org/octo-repo", title: "t", description: "d", citation: "c",
    generatedAt: "2026-07-01T00:00:00Z", refName: "main", commitSha: "a".repeat(40), tokeiVersion: "t", durationMs: 1,
    total: { files: 1, lines: 2, code: 3, comments: 0, blanks: 0 }, languages: [], topLanguage: null,
  });
  try {
    const bot = await onRequest(withUserAgent(context, "PerplexityBot/1.0"));
    assert.match(bot.headers.get("content-type") ?? "", /^text\/html/);
    const explicitContext = await renderedContext("/github/octo-org/octo-repo?format=md");
    explicitContext.env.SEO_API_BASE = "https://api.test";
    const explicit = await onRequest(withUserAgent(explicitContext, "PerplexityBot/1.0"));
    assert.match(explicit.headers.get("content-type") ?? "", /^text\/markdown/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fixed report HTML and markdown read the saved ID, including small filtered reports", async (t) => {
  const options = { ignoredDirs: ["examples"], ignoredLanguages: ["JSON"], profile: "default", includeDocs: false, includeTests: false, includeGenerated: false, respectGitattributes: true };
  const report = {
    id: "saved-filtered", repository: { owner: "octo-org", name: "octo-repo", provider: "github", htmlUrl: "https://github.com/octo-org/octo-repo" },
    commitSha: "a".repeat(40), refName: "main", generatedAt: "2026-10-11T01:02:03Z", durationMs: 12, cached: true,
    tokeiVersion: "tokei-14.0.0", analysisKey: "attribute-key", analysisOptions: options,
    countingPolicy: { version: "attributes-v1", includeDocs: false, includeTests: false, includeGenerated: false, ignoredDirs: ["examples"], ignoredLanguages: ["json"], repositoryAttributes: { status: "applied", excludedFiles: 2, generatedFiles: 1, vendoredFiles: 1 } },
    total: { code: 17, lines: 20, comments: 2, blanks: 1, files: 1 }, languages: [{ name: "Rust", stats: { code: 17, lines: 20, comments: 2, blanks: 1, files: 1 }, children: [] }],
  };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(String(url));
    if (String(url).includes("/api/reports/saved-filtered")) return Response.json(report);
    return Response.json([]);
  });
  const path = `/github/octo-org/octo-repo/commit/${report.commitSha}?reportId=saved-filtered`;
  const response = await onRequest(await renderedContext(path));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const expectedMarkdownUrl = `https://octocounts.com${path.split("?")[0]}?reportId=saved-filtered&analysis=${encodeURIComponent(JSON.stringify(options))}&format=md`;
  assert.equal(response.headers.get("link"), `<${expectedMarkdownUrl}>; rel="alternate"; type="text/markdown"`);
  const html = await response.text();
  assert.match(html, /<meta name="robots" content="noindex,follow"/);
  assert.doesNotMatch(html, /api\.test\/og\/github/);
  assert.doesNotMatch(html, /rel="preload" as="image"/);
  const summary = JSON.parse(html.match(/id="octocounts-report-summary">([^<]*)<\/script>/)[1]);
  assert.equal(summary.reportId, report.id);
  const graph = JSON.parse(html.match(/<script type="application\/ld\+json">([^<]*)<\/script>/)[1])["@graph"];
  assert.equal(graph.find((node) => node["@type"] === "Dataset").distribution.contentUrl, "https://api.octocounts.com/api/reports/saved-filtered");
  assert.equal(summary.totals.code, 17);
  assert.deepEqual(summary.countingPolicy, report.countingPolicy);
  const md = await onRequest(await renderedContext(path + "&format=md"));
  assert.equal(md.status, 200);
  const markdown = await md.text();
  assert.match(markdown, /17 code lines/);
  for (const body of [html, markdown]) {
    assert.match(body, /Counting rules and retention/);
    assert.match(body, /policy attributes-v1; docs excluded, tests excluded, generated excluded/);
    assert.match(body, /Repository declarations: applied/);
    assert.match(body, /Saved reports remain subject to cache cleanup and replacement/);
  }
  assert.ok(calls.every((url) => !url.includes("/api/seo/report") && !url.includes("/api/analyze")));
});

test("an expired fixed ID is explicitly unavailable, without analysis or public caching", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => String(url).includes("/api/reports/") ? new Response("missing", { status: 404 }) : Response.json([]));
  for (const suffix of ["", "&format=md"]) {
    const response = await onRequest(await renderedContext("/github/example/repo?reportId=expired" + suffix));
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.match(await response.text(), /saved result is no longer available/);
  }
});

test("custom counting links without saved IDs never render canonical cache counts", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => { calls.push(String(url)); return Response.json(RELATED_REPORT_FIXTURE); });
  const path = `/github/octo-org/octo-repo?analysis=${encodeURIComponent(JSON.stringify(REPRODUCIBLE_OPTIONS))}`;
  for (const suffix of ["", "&format=md"]) {
    const response = await onRequest(await renderedContext(path + suffix));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const body = await response.text();
    assert.match(body, /requested counting options/);
    assert.doesNotMatch(body, /octocounts-report-summary|api\.test\/og\/github/);
  }
  assert.deepEqual(calls, []);
});


test("nginx routes Chinese pages and explicit Markdown without falling back to the SPA", async () => {
  const nginx = await readFile(new URL("nginx.conf", ROOT), "utf8");
  assert.ok(nginx.includes('location = /zh { rewrite ^ /home-zh.html break; }'));
  assert.ok(nginx.includes('add_header X-Robots-Tag "noindex, nofollow" always;'));
  assert.ok(nginx.includes('text/markdown md;'));
  for (const slug of ["github-sloc-counter", "methodology", "faq", "cli", "mcp-server", "github-action", "best-sloc-counter-tools", "glossary"]) {
    assert.ok(nginx.includes(`location = /zh/docs/${slug} {`));
    assert.ok(nginx.includes(`try_files /zh/docs/${slug}.html =404;`));
    assert.ok(nginx.includes(`if ($arg_format = md) { rewrite ^ /zh/docs/${slug}.md last; }`));
    assert.ok(nginx.includes(`location = /zh/docs/${slug}.html { return 308 /zh/docs/${slug}$is_args$args; }`));
  }
});

test("localized pages have self canonicals and reciprocal, complete language alternates", async () => {
  const manifest = JSON.parse(await readFile(new URL("content/content-manifest.json", ROOT), "utf8"));
  for (const slug of ["", "docs/github-sloc-counter", "docs/methodology", "docs/faq", "docs/cli", "docs/mcp-server", "docs/github-action", "docs/best-sloc-counter-tools", "docs/glossary"]) {
    const enUrl = `https://octocounts.com/${slug}`;
    const zhUrl = `https://octocounts.com/zh${slug ? `/${slug}` : ""}`;
    for (const locale of ["en", "zh"]) {
      const url = locale === "en" ? enUrl : zhUrl;
      const file = slug ? `public/${locale === "zh" ? "zh/" : ""}${slug}.html` : `dist/home${locale === "zh" ? "-zh" : ""}.html`;
      const html = await readFile(new URL(file, ROOT), "utf8");
      const head = html.split("</head>")[0];
      assert.ok(head.includes(`<link rel="canonical" href="${url}"`), file);
      const links = [...head.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)"/g)];
      assert.deepEqual(links.map((m) => [m[1], m[2]]), [["en", enUrl], ["zh-Hans", zhUrl], ["x-default", enUrl]], file);
      assert.equal((html.match(/<h1\b/g) || []).length, 1, file);
      assert.ok(manifest.pages[url], `${url} is in the sitemap manifest`);
      if (locale === "zh") {
        assert.match(html, /<html lang="zh(?:-Hans)?">/);
        assert.ok(head.includes(`<meta property="og:url" content="${zhUrl}"`));
        const nodes = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
        const faq = nodes.find((node) => node["@type"] === "FAQPage");
        assert.equal(faq["@id"], `${zhUrl}#faq`);
        const visibleFaqAnswers = new Map(visibleFaqs(html).map((item) => [item.name, item.answer]));
        for (const entry of faq.mainEntity) {
          assert.ok(visibleFaqAnswers.has(entry.name), entry.name);
          assert.equal(entry.acceptedAnswer.text.replace(/\s+/g, " "), visibleFaqAnswers.get(entry.name)?.replace(/\s+/g, " "), entry.name);
        }
        if (slug) {
          const article = nodes.find((node) => node["@type"] === "TechArticle");
          assert.equal(article.inLanguage, "zh-Hans");
          assert.equal(article.dateModified, manifest.pages[url]);
          const md = await readFile(new URL(file.replace(/\.html$/, ".md"), ROOT), "utf8");
          for (const entry of faq.mainEntity) assert.ok(md.includes(entry.name), `${slug}: ${entry.name}`);
        }
      }
    }
  }
  const shell = await readFile(new URL("dist/index.html", ROOT), "utf8");
  assert.doesNotMatch(shell, /hreflang=/, "home alternates must not leak into shared report shell");
});

test("Chinese redirects preserve unrelated queries and missing pages do not serve the English shell", async () => {
  for (const [path, target] of [
    ["/?lng=zh&utm_source=docs", "/zh?utm_source=docs"],
    ["/zh/", "/zh"],
    ["/zh/docs/methodology.html?utm_source=docs", "/zh/docs/methodology?utm_source=docs"],
    ["/zh/docs/methodology/", "/zh/docs/methodology"],
    ["/zh/docs/faq.html?utm_source=docs", "/zh/docs/faq?utm_source=docs"],
    ["/zh/docs/faq/", "/zh/docs/faq"],
  ]) {
    const response = await onRequest(requestContext(path));
    assert.equal(response.status, 308, path);
    assert.equal(response.headers.get("location"), `https://octocounts.com${target}`);
  }
  for (const path of ["/zh/docs/not-a-doc", "/zh/unknown"]) {
    assert.equal((await onRequest(requestContext(path))).status, 404, path);
  }
  // /zh.md is the Chinese homepage's markdown twin (zh/llms.txt) — the .md
  // suffix used to 404; the home route now negotiates it like every other
  // page's twin.
  const zhMd = await onRequest(requestContext("/zh.md"));
  assert.equal(zhMd.status, 200);
  assert.match(zhMd.headers.get("content-type") ?? "", /^text\/markdown/);
  assert.equal(zhMd.headers.get("x-robots-tag"), "noindex, follow");
  const missing = await onRequest(await homeAssetContext("/zh", { missingHome: true }));
  assert.equal(missing.status, 503);
  assert.equal(missing.headers.get("cache-control"), "no-store");
});

test("Chinese guides serve HTML to all bots and explicit Markdown twins with noindex", async () => {
  for (const slug of ["github-sloc-counter", "methodology", "faq", "cli", "mcp-server", "github-action", "best-sloc-counter-tools", "glossary"]) {
    const path = `/zh/docs/${slug}`;
    for (const ua of [undefined, "Googlebot", "OAI-SearchBot", "ClaudeBot"]) {
      const response = await onRequest(docsAssetContext(path, ua));
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /text\/html/);
      assert.ok((await response.text()).includes(`<link rel="canonical" href="https://octocounts.com${path}"`));
    }
    for (const suffix of [".md", "?format=md"]) {
      const response = await onRequest(docsAssetContext(path + suffix));
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /text\/markdown/);
      assert.match(response.headers.get("x-robots-tag"), /noindex/);
      const md = await response.text();
      assert.ok(md.includes(`规范页面：https://octocounts.com${path}`));
      if (["github-sloc-counter", "methodology", "faq"].includes(slug)) {
        assert.match(md, /countingPolicy/);
        assert.match(md, /reportId/);
      }
    }
  }
});

test("invalid GitHub report paths never fetch or render another report", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("invalid routes must not fetch"); };
  try {
    for (const path of ["/github/o/r/nonsense", "/github/o/r/tree", "/github/o/r/commit/not-a-sha", "/github/o/r/commit/abcdef1/extra", "/github/o%2Fr/repo", "/github/o/%E0%A4%A", "/github/o"]) {
      assert.equal((await onRequest(requestContext(path))).status, 404, path);
    }
    const normalized = await onRequest(requestContext("/github//o/r?format=md"));
    assert.equal(normalized.status, 308);
    assert.equal(normalized.headers.get("location"), "https://octocounts.com/github/o/r?format=md");
  } finally { globalThis.fetch = originalFetch; }
});

test("static Markdown twins fetch the actual Markdown asset and reject HTML fallbacks", async () => {
  for (const path of ["/about.md", "/about?format=md", "/docs/methodology.md", "/docs/methodology?format=md", "/zh/docs/methodology.md", "/research.md", "/research?format=md"]) {
    const context = requestContext(path);
    context.env.ASSETS.fetch = async (request) => {
      assert.equal(new URL(request.url).pathname, path.split("?")[0].replace(/\.md$/, "") + ".md");
      assert.equal(new URL(request.url).search, "");
      return new Response("# About OctoCounts", { headers: { "content-type": "text/markdown" } });
    };
    const response = await onRequest(context);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/markdown/);
    assert.equal(await response.text(), "# About OctoCounts");
    context.env.ASSETS.fetch = async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
    assert.equal((await onRequest(context)).status, 404);
  }
});

test("sitemap and list outages are retryable rather than empty indexed content", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const failure of [async () => new Response("outage", { status: 503 }), async () => { throw new Error("offline"); }, async () => Response.json({ wrong: "shape" }), async () => Response.json({ reports: [null], repos: [null] })]) {
      globalThis.fetch = failure;
      for (const path of ["/sitemap.xml", "/sitemap-reports-1.xml", "/sitemap-compare.xml", "/recent", "/popular", "/hall-of-monoliths"]) {
        __resetCompareExistenceCacheForTests();
        const response = await onRequest(await renderedContext(path));
        assert.equal(response.status, 503, path);
        assert.equal(response.headers.get("cache-control"), "no-store", path);
      }
    }
    globalThis.fetch = async () => Response.json([]);
    const index = await (await onRequest(await renderedContext("/sitemap.xml"))).text();
    assert.doesNotMatch(index, /sitemap-reports-/, "successful empty inventories do not advertise nonexistent chunks");
    assert.equal((await onRequest(await renderedContext("/sitemap-reports-1.xml"))).status, 404);
  } finally { globalThis.fetch = originalFetch; }
});

test("invalid upstream report bodies return retryable 503 in both formats", async (t) => {
  for (const body of ["<html>upstream error</html>", "null", JSON.stringify({ repoFullName: "react/react" }), JSON.stringify({ ...CURATED_FIXTURES["react/react"], total: { code: -1 } }), JSON.stringify({ ...CURATED_FIXTURES["react/react"], countingPolicy: { version: "broken" } })]) {
    t.mock.method(globalThis, "fetch", async () => new Response(body));
    for (const path of ["/github/react/react", "/github/react/react.md", "/compare/react-vs-vue", "/compare/react-vs-vue.md"]) {
      const response = await onRequest(await renderedContext(path));
      assert.equal(response.status, 503, path);
      assert.equal(response.headers.get("cache-control"), "no-store", path);
    }
    t.mock.restoreAll();
  }
});

test("SSR list pagination uses the client's page size and exposes crawlable navigation", async () => {
  const originalFetch = globalThis.fetch;
  let requested;
  globalThis.fetch = async (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/api/seo/recent") {
      requested = url;
      return Response.json({ reports: Array.from({ length: 36 }, (_, i) => ({ ...RELATED_REPORT_FIXTURE, owner: "org", repo: `repo-${i + 37}`, repoFullName: `org/repo-${i + 37}`, publicPath: `/github/org/repo-${i + 37}` })) });
    }
    return Response.json([]);
  };
  try {
    const response = await onRequest(await renderedContext("/recent?page=2"));
    assert.equal(response.status, 200);
    assert.equal(requested.searchParams.get("limit"), "36");
    assert.equal(requested.searchParams.get("page"), "2");
    const html = await response.text();
    assert.match(html, /href="\/recent">Previous/);
    assert.match(html, /href="\/recent\?page=3">Next/);
    assert.match(html, /org\/repo-72/);
    assert.equal((await onRequest(await renderedContext("/recent?page=NaN"))).status, 404);
  } finally { globalThis.fetch = originalFetch; }
});

test("SSR list snapshots preserve final-page boundaries, global ranks and safe JSON", async () => {
  const originalFetch = globalThis.fetch;
  const reports = Array.from({ length: 36 }, (_, i) => ({
    ...RELATED_REPORT_FIXTURE,
    owner: "org", repo: `repo-${i + 37}`,
    repoFullName: `org/repo-${i + 37}`, publicPath: `/github/org/repo-${i + 37}`,
    languages: [{ name: "</script><script>alert(1)</script>", stats: { code: 100 } }],
  }));
  globalThis.fetch = async (raw) => new URL(raw).pathname === "/api/seo/recent"
    ? Response.json({ page: 2, limit: 36, hasNext: false, reports }) : Response.json([]);
  try {
    const html = await (await onRequest(await renderedContext("/recent?page=2"))).text();
    const seed = JSON.parse(html.match(/id="octocounts-explore-bootstrap">([^<]*)<\/script>/)[1]).seeds["octocounts-list-data"];
    assert.equal(seed.kind, "recent");
    assert.equal(seed.payload.page, 2);
    assert.equal(seed.payload.hasNext, false);
    assert.equal(seed.payload.reports.length, 36);
    assert.match(html, /<div id="root" data-oc-ssr="explore" data-oc-hydrate="explore"[^>]*>/);
    assert.deepEqual(seed.payload.reports[0].languages, reports[0].languages);
    assert.equal(seed.payload.reports[0].citationText, undefined);
    assert.doesNotMatch(html, />Next<|<script>alert\(1\)/);
    assert.match(html, /"position":37/);
    assert.match(html, />Previous</);
    for (const invalid of [
      { hasNext: "false", reports },
      { reports: [{ ...reports[0], languages: {} }] },
      { reports: [{ ...reports[0], languages: [{ name: "Rust" }] }] },
    ]) {
      globalThis.fetch = async (raw) => new URL(raw).pathname === "/api/seo/recent" ? Response.json(invalid) : Response.json([]);
      const response = await onRequest(await renderedContext("/recent"));
      assert.equal(response.status, 503);
      assert.doesNotMatch(await response.text(), /data-oc-ssr="explore"/);
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("zero-code comparisons never invent a size ratio in summaries or FAQ schema", async () => {
  const fixtures = structuredClone(CURATED_FIXTURES);
  for (const name of ["react/react", "vuejs/core"]) {
    fixtures[name].countingPolicy = { version: "v1", includeDocs: true, includeTests: true, includeGenerated: true, ignoredDirs: [], ignoredLanguages: [], repositoryAttributes: { status: "off" } };
    fixtures[name].tokeiVersion = "tokei-14.0.0";
  }
  fixtures["react/react"].total.code = 0;
  const restore = stubReportFetch(fixtures);
  try {
    const html = await (await onRequest(await renderedContext("/compare/react-vs-vue"))).text();
    const model = JSON.parse(html.match(/id="octocounts-compare-data">([^<]*)<\/script>/)[1]);
    assert.match(model.summaryText, /no counted code lines/);
    assert.doesNotMatch(model.summaryText, /\d+(?:\.\d+)?x /);
  } finally { restore(); }
});

test("indexable file threshold stays consistent between the frontend and backend", async () => {
  const edge = await readFile(new URL("functions/report-copy.js", ROOT), "utf8");
  const backend = await readFile(new URL("../backend/src/seo.rs", ROOT), "utf8");
  assert.equal(edge.match(/MIN_INDEXABLE_REPORT_FILES = (\d+)/)[1], backend.match(/MIN_INDEXABLE_REPORT_FILES: \w+ = (\d+)/)[1]);
});

test("static asset 304 responses keep a null body", async () => {
  const context = requestContext("/about");
  context.env.ASSETS.fetch = async () => new Response(null, { status: 304, headers: { "content-type": "text/html" } });
  const response = await onRequest(context);
  assert.equal(response.status, 304);
  assert.equal(await response.text(), "");
});

test("homepage asset aliases and comparison spellings redirect to a single canonical URL", async () => {
  for (const [path, expected] of [
    ["/home", "/"], ["/home-zh", "/zh"], ["/index", "/"],
    ["/home?lng=zh&utm_source=chatgpt.com", "/zh?utm_source=chatgpt.com"],
    ["/home-zh?lng=en&utm_source=chatgpt.com", "/zh?utm_source=chatgpt.com"],
    ["/compare/React-Vs-Vue", "/compare/react-vs-vue"],
    ["/compare/%72eact-vs-vue?utm_source=chatgpt.com", "/compare/react-vs-vue?utm_source=chatgpt.com"],
    ["/compare/React-Vs-Vue.md?utm_source=chatgpt.com", "/compare/react-vs-vue.md?utm_source=chatgpt.com"],
    ["/compare/React-Vs-Vue?format=md", "/compare/react-vs-vue?format=md"],
  ]) {
    const response = await onRequest(requestContext(path));
    assert.equal(response.status, 308, path);
    assert.equal(response.headers.get("location"), `https://octocounts.com${expected}`, path);
  }
});

test("stats failures are retryable in HTML and Markdown, including invalid rows and timeouts", async (t) => {
  const failures = [
    async () => new Response("unavailable", { status: 503 }),
    async () => { throw new Error("network failure"); },
    async () => { throw new DOMException("timed out", "TimeoutError"); },
    async () => new Response("<html>upstream error</html>"),
    ...[null, {}, { ...EMPTY_STATS, totals: { ...EMPTY_STATS.totals, linesCounted: -1 } },
      { ...EMPTY_STATS, sources: [null] }, { ...EMPTY_STATS, languages: [{ language: "Rust" }] },
      { ...EMPTY_STATS, topRepositories: [{ owner: "org", repo: "repo", publicPath: "javascript:alert(1)", total: { lines: 1, code: 1 } }] },
    ].map((body) => async () => Response.json(body)),
  ];
  for (const fail of failures) {
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      assert.ok(init.signal instanceof AbortSignal, "stats requests must be bounded");
      return fail();
    });
    for (const path of ["/stats", "/stats.md", "/stats?format=md"]) {
      const response = await onRequest(await renderedContext(path));
      assert.equal(response.status, 503, path);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("retry-after"), "60");
      assert.equal(response.headers.get("x-robots-tag"), null, "transient errors must not deindex the canonical page");
      const body = await response.text();
      assert.match(body, /temporarily unavailable/);
      assert.doesNotMatch(body, /noindex|undefined|"@type":"Dataset"/);
      assert.match(response.headers.get("content-type"), path === "/stats" ? /text\/html/ : /text\/markdown/);
    }
    t.mock.restoreAll();
  }
  t.mock.method(globalThis, "fetch", async () => Response.json(EMPTY_STATS));
  for (const path of ["/stats", "/stats.md"]) {
    const response = await onRequest(await renderedContext(path));
    assert.equal(response.status, 200);
    assert.match(visibleText(await response.text()), path === "/stats" ? /reports generated 0/ : /0 reports generated/);
  }
});

test("missing or corrupt Trending data cannot become a fresh empty page, feed, or sitemap date", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json([]));
  const failures = [
    async () => new Response("Not found", { status: 404 }),
    async () => { throw new Error("asset unavailable"); },
    async () => new Response("<html>fallback</html>"),
    ...[null, {}, { ...EMPTY_TRENDING, date: "not-a-date" }, { ...EMPTY_TRENDING, generatedAt: "bad" },
      { ...EMPTY_TRENDING, date: "2026-02-30", generatedAt: "2026-02-30T00:00:00Z" },
      { ...EMPTY_TRENDING, repositories: [null] },
      { ...EMPTY_TRENDING, repositories: [{ rank: 1, fullName: "org/repo", description: "Repo", language: null, starsToday: 0, publicPath: "https://other.example" }] },
    ].map((body) => async () => Response.json(body)),
  ];
  for (const fail of failures) {
    for (const path of ["/trending", "/trending.md", "/trending?format=md", "/trending.xml", "/sitemap-static.xml", "/sitemap.xml"]) {
      const context = await renderedContext(path);
      const assets = context.env.ASSETS.fetch;
      context.env.ASSETS.fetch = async (request) => new URL(request.url).pathname === "/github-trending.json" ? fail() : assets(request);
      const response = await onRequest(context);
      const body = await response.text();
      if (path.startsWith("/sitemap")) {
        assert.equal(response.status, 200, "independent sitemap inventory remains available");
        const block = body.match(/<(?:url|sitemap)>\s*<loc>https:\/\/octocounts.com\/(?:trending|sitemap-static.xml)<\/loc>[\s\S]*?<\/(?:url|sitemap)>/)[0];
        assert.doesNotMatch(block, /<lastmod>/, "unknown freshness must not be invented");
      } else {
        assert.equal(response.status, 503, path);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(response.headers.get("retry-after"), "60");
        assert.match(body, /temporarily unavailable/);
        assert.doesNotMatch(body, /<lastBuildDate>|noindex|undefined|"@type":"CollectionPage"/);
      }
    }
  }
});

test("Trending reads an unconditional snapshot even for HEAD and conditional page requests", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json([]));
  const context = await renderedContext("/trending", EMPTY_TRENDING);
  context.request = new Request(context.request.url, { method: "HEAD", headers: { "if-none-match": "page-etag", "if-modified-since": "Wed, 28 Oct 2026 00:00:00 GMT" } });
  const assets = context.env.ASSETS.fetch;
  context.env.ASSETS.fetch = async (request) => {
    if (new URL(request.url).pathname === "/github-trending.json") {
      assert.equal(request.method, "GET");
      assert.equal(request.headers.get("if-none-match"), null);
      assert.equal(request.headers.get("if-modified-since"), null);
    }
    return assets(request);
  };
  assert.equal((await onRequest(context)).status, 200);
});

test("canonical report metadata stays short, names its rules once, and skips data formats for the top language", async () => {
  const canonicalOptions = { ignoredDirs: [], ignoredLanguages: [], profile: "default", includeDocs: false, includeTests: false, includeGenerated: false };
  const report = {
    provider: "github", owner: "octo-org", repo: "octo-repo", repoFullName: "octo-org/octo-repo",
    htmlUrl: "https://github.com/octo-org/octo-repo", publicPath: "/github/octo-org/octo-repo",
    canonicalUrl: "https://octocounts.com/github/octo-org/octo-repo",
    title: "octo-org/octo-repo: 93,452 lines of code | OctoCounts", description: "backend description",
    citation: "Counted at commit abcdef123456.", generatedAt: "2026-10-23T03:09:39.242465275+00:00",
    refName: "main", commitSha: "abcdef1234567890abcdef1234567890abcdef12", tokeiVersion: "tokei-14.0.0", durationMs: 5,
    analysisOptions: canonicalOptions,
    total: { files: 120, lines: 110000, code: 93452, comments: 9000, blanks: 7548 },
    topLanguage: { name: "JSON", code: 50778, percent: 54.3 },
    languages: [
      { name: "JSON", stats: { files: 25, lines: 50778, code: 50778, comments: 0, blanks: 0 } },
      { name: "TypeScript", stats: { files: 90, lines: 50000, code: 30179, comments: 9000, blanks: 7548 } },
      { name: "YAML", stats: { files: 5, lines: 12495, code: 12495, comments: 0, blanks: 0 } },
    ],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(report);
  try {
    const html = await (await onRequest(await renderedContext("/github/octo-org/octo-repo"))).text();
    const body = html.split('<div id="root">')[1];
    assert.match(html, /<title>octo-org\/octo-repo: 93,452 lines of code \| OctoCounts<\/title>/);
    assert.doesNotMatch(html, /\(tests excluded/);
    // 163 characters with the file count: the snippet limit drops that
    // detail first and keeps the counting scope.
    assert.match(html, /<meta name="description" content="octo-org\/octo-repo has 93,452 lines of code across 3 languages; top programming language: TypeScript 32\.3%\. Tests, docs and generated files excluded\." \/>/);
    assert.match(body, /counted on October 23, 2026\.[^<]*<\/p>/);
    assert.match(body, /canonical public options/);
    assert.doesNotMatch(body, /242465275|reproduction requires|Unknown rules in older reports/, "no raw timestamps or repeated hedges in the visible body");
    const markdown = await (await onRequest(await renderedContext("/github/octo-org/octo-repo?format=md"))).text();
    assert.match(markdown, /counted on October 23, 2026\./);
    assert.match(markdown, /Source: \[octo-org\/octo-repo on GitHub\]\(https:\/\/github\.com\/octo-org\/octo-repo\) · counted commit \[[a-f0-9]+\]\(https:\/\/github\.com\/octo-org\/octo-repo\/tree\/[a-f0-9]+\)/);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const copy = await import("../functions/report-copy.js");
  const narrowed = { ...canonicalOptions, includeDocs: true, includeGenerated: true };
  assert.equal(copy.reportPageTitle({ repoFullName: "a/b", total: { code: 1234 }, analysisOptions: narrowed }), "a/b: 1,234 code lines (tests excluded) | OctoCounts");

  // A long repository name must not push the line count out of the snippet.
  const long = {
    repoFullName: "PrimeIntellect-ai/prime-agent",
    total: { files: 1203, code: 459981 },
    languages: [{ name: "Rust", stats: { code: 422832 } }],
    languageCount: 13,
    analysisOptions: canonicalOptions,
  };
  assert.equal(copy.reportPageTitle(long), "PrimeIntellect-ai/prime-agent: 459,981 lines of code");
  // Exactly 160 characters: everything fits.
  assert.equal(
    copy.reportPageDescription(long),
    "PrimeIntellect-ai/prime-agent has 459,981 lines of code across 1,203 files and 13 languages; top language: Rust 91.9%. Tests, docs and generated files excluded.",
  );
  // Over the limit: the file count goes first, the top language next, and
  // the counting scope last; a name that leaves no room gets the figure alone.
  const dataHeavy = { total: { files: 67, code: 19257 }, languages: [{ name: "JSON", stats: { code: 12000 } }, { name: "TSX", stats: { code: 6178 } }], languageCount: 13, analysisOptions: canonicalOptions };
  const longer = { ...dataHeavy, repoFullName: "christianrowlands/wavedigger" };
  assert.equal(
    copy.reportPageDescription(longer),
    "christianrowlands/wavedigger has 19,257 lines of code across 13 languages; top programming language: TSX 32.1%. Tests, docs and generated files excluded.",
  );
  const noRoomForTopLanguage = { ...longer, languages: [{ name: "JSON", stats: { code: 12000 } }, { name: "Visual Basic .NET", stats: { code: 6178 } }], languageCount: 140 };
  assert.equal(
    copy.reportPageDescription(noRoomForTopLanguage),
    "christianrowlands/wavedigger has 19,257 lines of code across 140 languages. Tests, docs and generated files excluded.",
  );
  const name80 = `${"a".repeat(39)}/${"b".repeat(40)}`;
  assert.equal(copy.reportPageDescription({ ...long, repoFullName: name80 }), `${name80} has 459,981 lines of code. Tests, docs and generated files excluded.`);
  const name95 = `${"a".repeat(39)}/${"b".repeat(55)}`;
  assert.equal(copy.reportPageDescription({ ...long, repoFullName: name95 }), `${name95} has 459,981 lines of code.`);
  assert.equal(copy.reportPageTitle({ ...long, repoFullName: name95 }), `${name95}: 459,981 lines of code`);
  // Source links come from the report identity, never from a payload URL.
  assert.deepEqual(copy.reportSourceLinks({ provider: "github", owner: "o", repo: "r", commitSha: "abcdef1234567890" }), {
    repositoryUrl: "https://github.com/o/r",
    commitUrl: "https://github.com/o/r/tree/abcdef1234567890",
    shortSha: "abcdef123456",
  });
  assert.equal(copy.reportSourceLinks({ provider: "github", owner: "o", repo: "r" }), null);
  assert.equal(copy.reportSourceLinks({ provider: "gitlab", owner: "o", repo: "r", commitSha: "abc" }), null);
  assert.equal(copy.analysisOptionsLabel(undefined), null, "unrecorded options claim nothing");
  assert.equal(copy.primaryLanguagePhrase([{ name: "Markdown", stats: { code: 9 } }], 9), "top language: Markdown 100.0%", "prose-only repositories keep their real top language");
});

test("comparison sitemap dates follow the newer of the two compared reports", async (t) => {
  __resetCompareExistenceCacheForTests();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const request = new URL(url);
    if (init?.method === "POST" && request.pathname === "/api/seo/repos-indexable") {
      return Response.json({ repos: [{ owner: "react", repo: "react" }, { owner: "vuejs", repo: "core" }] });
    }
    return Response.json([
      { loc: "https://octocounts.com/github/react/react", lastmod: "2026-10-27" },
      { loc: "https://octocounts.com/github/vuejs/core", lastmod: "2026-11-02" },
    ]);
  });
  const xml = await (await onRequest(await renderedContext("/sitemap-compare.xml"))).text();
  assert.match(xml, /<loc>https:\/\/octocounts\.com\/compare\/react-vs-vue<\/loc>\s*<lastmod>2026-12-26<\/lastmod>/);
  assert.doesNotMatch(xml, /angular-vs-react/, "pairs without both reports stay out");
  const index = await (await onRequest(await renderedContext("/sitemap.xml"))).text();
  assert.match(index, /<loc>https:\/\/octocounts\.com\/sitemap-compare\.xml<\/loc>\s*<lastmod>2026-12-26<\/lastmod>/);
  __resetCompareExistenceCacheForTests();
});

test("stats keep serving the last validated totals briefly when the upstream fails", async (t) => {
  const first = await renderedContext("/stats");
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...EMPTY_STATS, totals: { ...EMPTY_STATS.totals, reportsGenerated: 7 } }));
  const fresh = await onRequest(first);
  assert.equal(fresh.status, 200);
  const html = await fresh.text();
  const doc = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  const jsonLd = doc["@graph"]?.[0] ?? doc;
  assert.equal(jsonLd["@type"], "WebPage");
  assert.equal(jsonLd.mainEntity["@type"], "Dataset");
  assert.equal(jsonLd.mainEntity.breadcrumb, undefined, "breadcrumb belongs to the page, not the Dataset");
  t.mock.method(globalThis, "fetch", async () => { throw new DOMException("timed out", "TimeoutError"); });
  for (const path of ["/stats", "/stats.md"]) {
    const stale = await onRequest({ ...first, request: new Request(`https://octocounts.com${path}`) });
    assert.equal(stale.status, 200, path);
    assert.equal(stale.headers.get("cache-control"), "public, max-age=60, stale-while-revalidate=600", path);
    assert.match(visibleText(await stale.text()), path === "/stats" ? /reports generated 7/ : /7 reports generated/, path);
  }
});

test("data and prose formats stay consistent between the edge and backend", async () => {
  const { DATA_AND_PROSE_LANGUAGES } = await import("../functions/report-copy.js");
  const backend = await readFile(new URL("../backend/src/seo.rs", ROOT), "utf8");
  const list = backend.match(/DATA_AND_PROSE_LANGUAGES: &\[&str\] = &\[([\s\S]*?)\];/)[1];
  assert.deepEqual([...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort(), [...DATA_AND_PROSE_LANGUAGES].sort());
});

test("the docs hub is a real page that every guide breadcrumb resolves to", async () => {
  const hub = await readFile(new URL("public/docs.html", ROOT), "utf8");
  const manifest = JSON.parse(await readFile(new URL("content/content-manifest.json", ROOT), "utf8"));
  assert.equal(manifest.pages["https://octocounts.com/docs"], "2026-12-26");
  assert.match(hub, /<link rel="canonical" href="https:\/\/octocounts\.com\/docs" \/>/);
  const { readdir } = await import("node:fs/promises");
  const slugs = (await readdir(new URL("public/docs/", ROOT))).filter((name) => name.endsWith(".html")).map((name) => name.slice(0, -5));
  assert.ok(slugs.length >= 17);
  for (const slug of slugs) {
    const html = await readFile(new URL(`public/docs/${slug}.html`, ROOT), "utf8");
    assert.ok(hub.includes(`href="/docs/${slug}"`), `hub links ${slug}`);
    const crumbs = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((match) => JSON.parse(match[1])).find((node) => node["@type"] === "BreadcrumbList");
    assert.equal(crumbs?.itemListElement[1]?.item, "https://octocounts.com/docs", `${slug} structured breadcrumb`);
    if (html.includes('<nav><a href="/">OctoCounts</a> / ')) assert.match(html, /<nav><a href="\/">OctoCounts<\/a> \/ <a href="\/docs">Docs<\/a> \/ /, `${slug} visible breadcrumb`);
  }
});

test("every functions/ module compiles the way Pages Functions builds it", async () => {
  // Pages treats each file under functions/ as a route module and compiles it
  // with esbuild, .d.ts files included; a declaration that is only valid in a
  // .d.ts (an uninitialized `export const`) fails the whole deployment.
  const { readdir } = await import("node:fs/promises");
  for (const name of await readdir(new URL("functions/", ROOT))) {
    const source = await readFile(new URL(`functions/${name}`, ROOT), "utf8");
    await assert.doesNotReject(transform(source, { loader: name.endsWith(".ts") ? "ts" : "js", format: "esm" }), name);
  }
});

test("compare summary words a near-equal pair without a ratio and keeps one decimal under 3x", async () => {
  const summaryFor = async (leftCode, rightCode) => {
    const fixtures = structuredClone(CURATED_FIXTURES);
    for (const name of ["react/react", "vuejs/core"]) {
      fixtures[name].countingPolicy = { version: "v1", includeDocs: false, includeTests: false, includeGenerated: false, ignoredDirs: [], ignoredLanguages: [], repositoryAttributes: { status: "off" } };
      fixtures[name].tokeiVersion = "tokei-14.0.0";
    }
    fixtures["react/react"].total.code = leftCode;
    fixtures["vuejs/core"].total.code = rightCode;
    const restore = stubReportFetch(fixtures);
    try {
      const html = await (await onRequest(await renderedContext("/compare/react-vs-vue"))).text();
      return JSON.parse(html.match(/id="octocounts-compare-data">([^<]*)<\/script>/)[1]).summaryText;
    } finally { restore(); }
  };
  assert.match(await summaryFor(103_000, 100_000), /about the same amount of code \(103,000 and 100,000 lines\)/);
  assert.match(await summaryFor(250_000, 100_000), /React has about 2\.5x the code of Vue/);
  assert.match(await summaryFor(100_000, 618_000), /Vue has about 6x the code of React/);
});

test("report route skips /api/seo/related on 404, thin, and redirect responses and caches related per isolate", async () => {
  const originalFetch = globalThis.fetch;
  let relatedCalls = 0;
  try {
    // 404 missing report must not hit /api/seo/related.
    globalThis.fetch = async (url) => {
      if (new URL(url).pathname === "/api/seo/related") {
        relatedCalls += 1;
        return Response.json({ reports: [] });
      }
      return new Response("not found", { status: 404 });
    };
    const missing = await onRequest(await renderedContext("/github/missing-org/missing-repo"));
    assert.equal(missing.status, 404);
    assert.equal(relatedCalls, 0);

    // Thin report (< 5 files) and casing redirect (308) must not hit /api/seo/related.
    const thinReport = { ...RELATED_REPORT_FIXTURE, total: { ...RELATED_REPORT_FIXTURE.total, files: 2 } };
    globalThis.fetch = async (url) => {
      if (new URL(url).pathname === "/api/seo/related") {
        relatedCalls += 1;
        return Response.json({ reports: [] });
      }
      return Response.json(thinReport);
    };
    const thin = await onRequest(await renderedContext("/github/octo-org/octo-repo"));
    assert.equal(thin.status, 404);
    assert.equal(relatedCalls, 0);

    globalThis.fetch = async (url) => {
      if (new URL(url).pathname === "/api/seo/related") {
        relatedCalls += 1;
        return Response.json({
          reports: [
            { provider: "github", owner: "tokio-rs", repo: "axum", repoFullName: "tokio-rs/axum", publicPath: "/github/tokio-rs/axum", topLanguage: "Rust", totalCode: 16000, totalLines: 21000 },
          ],
        });
      }
      return Response.json(RELATED_REPORT_FIXTURE);
    };
    const redirect = await onRequest(await renderedContext("/github/OCTO-ORG/OCTO-REPO"));
    assert.equal(redirect.status, 308);
    assert.equal(relatedCalls, 0);

    // Repeated hits sharing one isolate env (HTML + ?format=md) only call /api/seo/related once.
    const sharedCtx = await renderedContext("/github/octo-org/octo-repo");
    const first = await onRequest(sharedCtx);
    assert.equal(first.status, 200);
    assert.equal(relatedCalls, 1);

    const second = await onRequest({ ...sharedCtx, request: new Request("https://octocounts.com/github/octo-org/octo-repo?format=md") });
    assert.equal(second.status, 200);
    assert.equal(relatedCalls, 1);
    assert.match(await second.text(), /tokio-rs\/axum/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
