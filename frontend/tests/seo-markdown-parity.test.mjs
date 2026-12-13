// Parity tests for the static page corpus: every checked-in .html page under
// public/ that ships a .md twin (about, contact, docs, privacy, research, the
// docs/*.html guides and the zh/docs/*.html guides) must keep its twin's
// section headings and updated dates in sync, so the two representations of
// one page cannot drift apart. The same file guards the edge schema
// enrichment: the /extension softwareVersion, the Organization.logo
// ImageObject, and the author Person's sameAs profiles.
import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import test from "node:test";

import { onRequest } from "../functions/[[path]].js";
import { ORGANIZATION_LOGO, reportJsonLd } from "../functions/report-schema.js";

const ROOT = new URL("../", import.meta.url);
// The SPA shell the edge injects into: prefer the built copy, fall back to
// the source template so this file still runs before `npm run build`.
const shell = await readFile(new URL("dist/index.html", ROOT), "utf8")
  .catch(() => readFile(new URL("index.html", ROOT), "utf8"));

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

/// Top-level @graph entries only — the canonical entity definitions, not the
/// bare @id reference stubs nested inside other nodes.
function schemaGraph(html) {
  return [...html.matchAll(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)]
    .flatMap((match) => {
      const parsed = JSON.parse(match[1]);
      return Array.isArray(parsed["@graph"]) ? parsed["@graph"] : [parsed];
    });
}

/// --- .html <-> .md twin parity ------------------------------------------

// Markdown-only navigation sections the HTML pages intentionally omit: the
// related-pages footer, the translation index, and its Chinese counterpart.
// Anything else appearing on only one side is section drift and fails below.
const MARKDOWN_ONLY_HEADINGS = new Set(["related octocounts pages", "other languages", "相关页面"]);

const ENTITY_NAMES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", times: "×", mdash: "—", ndash: "–", hellip: "…", copy: "©" };

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal) => String.fromCodePoint(Number(decimal)))
    .replace(/&([a-z]+);/gi, (match, name) => ENTITY_NAMES[name.toLowerCase()] ?? match);
}

/// One comparable form for an <h2> title and its "## " twin: tags stripped,
/// HTML entities decoded, markdown link text kept, "ampersand" spellings
/// unified, and punctuation/whitespace collapsed — so only real wording
/// changes can make the pair disagree.
function normalizeHeading(raw) {
  return decodeEntities(String(raw).replace(/<[^>]+>/g, " "))
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function htmlH2Headings(html) {
  const visible = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ");
  return [...visible.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2\s*>/gi)].map((match) => normalizeHeading(match[1]));
}

function stripCodeFences(markdown) {
  const kept = [];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) kept.push(line);
  }
  return kept.join("\n");
}

function markdownH2Headings(markdown) {
  return [...stripCodeFences(markdown).matchAll(/^##[ \t]+(.+?)\s*$/gm)].map((match) => normalizeHeading(match[1]));
}

const MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };

function englishUpdatedDate(text) {
  const match = text.match(/\b(?:last updated|article updated|updated)\s+([a-z]+)\s+(\d{1,2}),?\s+(\d{4})\b/i);
  if (!match) return null;
  const month = MONTHS[match[1].toLowerCase()];
  return month ? `${match[3]}-${String(month).padStart(2, "0")}-${match[2].padStart(2, "0")}` : null;
}

function zhUpdatedDate(text) {
  const match = text.match(/更新于\s*(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

function firstDateModified(html) {
  const match = html.match(/"dateModified"\s*:\s*"(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

async function staticPagePairs() {
  const pairs = [];
  for (const dir of ["public", "public/docs", "public/zh/docs"]) {
    const entries = await readdir(new URL(dir, ROOT), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".html")) continue;
      const slug = entry.name.slice(0, -5);
      const markdownUrl = new URL(`${dir}/${slug}.md`, ROOT);
      try {
        await access(markdownUrl);
        pairs.push({ dir, slug, htmlUrl: new URL(`${dir}/${slug}.html`, ROOT), markdownUrl });
      } catch {
        // No twin: 404.html and friends are HTML-only.
      }
    }
  }
  return pairs;
}

test("every static page with a .md twin keeps section headings and dates in sync", async () => {
  const pairs = await staticPagePairs();
  // The canonical top-level articles must stay covered — deleting a twin
  // would otherwise silently shrink this test instead of failing it.
  for (const slug of ["about", "contact", "docs", "privacy", "research"]) {
    assert.ok(pairs.some((pair) => pair.dir === "public" && pair.slug === slug), `public/${slug}.md twin must exist`);
  }
  assert.ok(pairs.length >= 30, `expected the full docs corpus, found ${pairs.length} pairs`);

  for (const { dir, slug, htmlUrl, markdownUrl } of pairs) {
    const label = `${dir}/${slug}`;
    const html = await readFile(htmlUrl, "utf8");
    const markdown = await readFile(markdownUrl, "utf8");
    assert.ok(html.trim().length > 0, `${label}: .html is empty`);
    assert.ok(markdown.trim().length > 0, `${label}: .md is empty`);

    const htmlHeadings = htmlH2Headings(html);
    assert.ok(htmlHeadings.length > 0, `${label}: no <h2> sections found`);
    const markdownHeadings = markdownH2Headings(markdown);
    const markdownKnown = new Set(markdownHeadings);
    for (const heading of htmlHeadings) {
      assert.ok(markdownKnown.has(heading), `${label}: <h2> "${heading}" has no matching "## " heading in ${slug}.md`);
    }
    const htmlKnown = new Set(htmlHeadings);
    for (const heading of markdownHeadings) {
      assert.ok(htmlKnown.has(heading) || MARKDOWN_ONLY_HEADINGS.has(heading), `${label}: "## ${heading}" has no matching <h2> in ${slug}.html`);
    }

    const dateModified = firstDateModified(html);
    const markdownDate = englishUpdatedDate(markdown) ?? zhUpdatedDate(markdown);
    if (dateModified && markdownDate) {
      assert.equal(markdownDate, dateModified, `${label}: .md updated date disagrees with .html dateModified`);
    }
    const visibleDate = englishUpdatedDate(html);
    if (visibleDate && markdownDate) {
      assert.equal(visibleDate, markdownDate, `${label}: visible updated date disagrees with the .md twin`);
    }
  }
});

/// --- Edge schema enrichment ----------------------------------------------

const EXTENSION_LOGO = {
  "@type": "ImageObject",
  url: "https://octocounts.com/favicons/web-app-manifest-512x512.png",
  width: 512,
  height: 512,
};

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
  citation: `As of 2026-11-01, ${owner}/${repo} contains 18,000 total lines.`,
  generatedAt: "2026-11-01T00:00:00Z",
  refName: "main",
  commitSha: "abcdef1234567890abcdef1234567890abcdef12",
  tokeiVersion: "tokei 14.0.0",
  durationMs: 100,
  total: { files: 40, lines: 18000, code: 15000, comments: 1500, blanks: 1500 },
  topLanguage: { name: "Rust", code: 14000, percent: 93 },
  languages: [{ name: "Rust", stats: { files: 35, lines: 16000, code: 14000, comments: 1000, blanks: 1000 } }],
  ...overrides,
});

test("/extension SSR states the extension's real version, synced with extension/package.json", async () => {
  const extensionPackage = JSON.parse(await readFile(new URL("../extension/package.json", ROOT), "utf8"));
  assert.match(extensionPackage.version, /^\d+\.\d+\.\d+$/, "extension/package.json version must be a plain semver");
  // The checked-in extension manifests are build-time placeholders ("0.0.0",
  // stamped from package.json by extension/vite.config.js); if one ever
  // carries a real version instead, it must agree with package.json.
  for (const name of ["manifest.chrome.json", "manifest.edge.json", "manifest.firefox.json"]) {
    const manifest = JSON.parse(await readFile(new URL(`../extension/manifests/${name}`, ROOT), "utf8"));
    if (manifest.version !== "0.0.0") assert.equal(manifest.version, extensionPackage.version, name);
  }
  // The edge's EXTENSION_VERSION constant cannot read the repo at runtime;
  // this is the drift guard that keeps it equal to the shipped version.
  const html = await (await onRequest(context("/extension"))).text();
  const application = schemaNodes(html).find((node) => node["@id"] === "https://octocounts.com/#extension");
  assert.equal(application.softwareVersion, extensionPackage.version, "edge EXTENSION_VERSION drifted from extension/package.json");
});

test("Organization.logo is a 512x512 ImageObject on the homepage and every edge copy", async (t) => {
  // The homepage graph (frontend/index.html; vite copies it into dist).
  const organization = schemaGraph(await readFile(new URL("index.html", ROOT), "utf8"))
    .find((node) => node["@id"] === "https://octocounts.com/#organization" && node["@type"] === "Organization");
  assert.deepEqual(organization.logo, EXTENSION_LOGO, "index.html");

  // The shared constant every edge function inlines.
  assert.deepEqual(ORGANIZATION_LOGO, EXTENSION_LOGO);

  // Report Datasets inline the same Organization node (report-schema.js).
  const dataset = reportJsonLd(makeReport("octo-org", "octo-repo"))["@graph"].find((node) => node["@type"] === "Dataset");
  assert.deepEqual(dataset.creator.logo, EXTENSION_LOGO, "report Dataset creator");

  // Curated compare Datasets (compareJsonLd in functions/[[path]].js).
  const fixtures = new Map([
    ["react/react", makeReport("react", "react")],
    ["vuejs/core", makeReport("vuejs", "core")],
  ]);
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === "/api/seo/related") return Response.json({ reports: [] });
    const fixture = fixtures.get(`${url.searchParams.get("owner")}/${url.searchParams.get("repo")}`);
    return fixture ? Response.json(fixture) : new Response(null, { status: 404 });
  });
  const compare = schemaNodes(await (await onRequest(context("/compare/react-vs-vue"))).text());
  const compareDataset = compare.find((node) => node["@type"] === "Dataset");
  assert.deepEqual(compareDataset.creator.logo, EXTENSION_LOGO, "compare Dataset creator");
  t.mock.restoreAll();

  // The stats Dataset creator (statsPageResponse in functions/[[path]].js).
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === "/api/stats") {
      return Response.json({
        totals: { reportsGenerated: 10, repositoriesAnalyzed: 9, linesCounted: 1000, codeLinesCounted: 800, languagesDetected: 5 },
        windows: { reportsToday: 1, reports7d: 2, reports30d: 3, repositoriesToday: 1, repositories7d: 2, repositories30d: 3 },
        sources: [{ source: "web", reports: 10 }],
        languages: [{ language: "Rust", code: 800, reports: 9 }],
        topRepositories: [],
        recentRepositories: [],
      });
    }
    return Response.json({});
  });
  const stats = schemaNodes(await (await onRequest(context("/stats"))).text());
  const statsDataset = stats.find((node) => node["@type"] === "Dataset");
  assert.deepEqual(statsDataset.creator.logo, EXTENSION_LOGO, "stats Dataset creator");
  t.mock.restoreAll();
});

test("the author Person carries both personal profiles everywhere the edge states them", async () => {
  const expectedSameAs = ["https://github.com/huanglizhuo", "https://x.com/huang4fun"];

  // The homepage graph defines the Person once; the edge copies must carry
  // the same sameAs set so consumers merge them with the homepage node.
  const person = schemaGraph(await readFile(new URL("index.html", ROOT), "utf8"))
    .find((node) => node["@type"] === "Person" && node["@id"] === "https://github.com/huanglizhuo");
  assert.deepEqual(person.sameAs, expectedSameAs, "index.html");

  const extension = schemaNodes(await (await onRequest(context("/extension"))).text());
  const extensionAuthor = extension.find((node) => node["@id"] === "https://octocounts.com/#extension").author;
  assert.deepEqual(extensionAuthor.sameAs, expectedSameAs, "/extension SoftwareApplication author");

  const compare = schemaNodes(await (await onRequest(context("/compare"))).text());
  const compareAuthor = compare.find((node) => node["@type"] === "WebApplication").author;
  assert.deepEqual(compareAuthor.sameAs, expectedSameAs, "/compare WebApplication author");
});

test("the /zh prerender preserves the Organization logo and Person sameAs when localizing the graph", async () => {
  const script = await readFile(new URL("scripts/prerender-home.mjs", ROOT), "utf8");
  // zhHead localizes the JSON-LD graph by dropping only `description` keys;
  // every other property — the ImageObject logo, both sameAs lists — is
  // parsed and re-serialized as-is, so the homepage assertions above also
  // describe what dist/home-zh.html will carry after a build.
  assert.match(script, /\.filter\(\(\[key\]\) => key !== "description"\)/);
  assert.match(script, /JSON\.stringify\(localizeGraph\(JSON\.parse\(source\)\)\)/);
});
