import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { plainText, visibleFaqs } from "../scripts/sync-static-faq.mjs";

const publicRoot = new URL("../public/", import.meta.url);
const schemas = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((match) => JSON.parse(match[1]));

test("guide modification dates agree across visible HTML, Markdown, and article schema", async () => {
  for (const directory of ["docs/", "zh/docs/"]) {
    for (const name of await readdir(new URL(directory, publicRoot))) {
      if (!name.endsWith(".html")) continue;
      const html = await readFile(new URL(`${directory}${name}`, publicRoot), "utf8");
      const article = schemas(html).find((node) => node["@type"] === "TechArticle");
      const date = article.dateModified;
      const visibleDate = directory.startsWith("zh/") ? `更新于 ${date}` : `Updated ${new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" })}`;
      const markdown = await readFile(new URL(`${directory}${name.replace(/\.html$/, ".md")}`, publicRoot), "utf8");
      assert.ok(html.includes(visibleDate), `${directory}${name}: HTML date matches schema`);
      assert.ok(markdown.includes(visibleDate), `${directory}${name}: Markdown date matches schema`);
    }
  }
});

test("citation and reproduction answers keep the same qualifications in all published formats", async () => {
  for (const [slug, question, required] of [
    ["faq", "How do I cite an OctoCounts report?", ["reportId", "full commit SHA", "engine version", "effective counting rules", "cache cleanup and replacement"]],
    ["tokei-online", "Is OctoCounts really running tokei?", ["same source tree", "engine version", "effective counting rules", "countingPolicy"]],
  ]) {
    const html = await readFile(new URL(`docs/${slug}.html`, publicRoot), "utf8");
    const markdown = await readFile(new URL(`docs/${slug}.md`, publicRoot), "utf8");
    const answer = schemas(html).find((node) => node["@type"] === "FAQPage").mainEntity.find((node) => node.name === question).acceptedAnswer.text;
    const body = html.split("<body>")[1];
    for (const phrase of required) {
      for (const [format, content] of [["schema", answer], ["HTML", body], ["Markdown", markdown]]) {
        assert.ok(content.includes(phrase), `${slug} ${format}: ${phrase}`);
      }
    }
  }
});


test("every static FAQPage exactly mirrors its visible questions and answers in HTML and Markdown", async () => {
  const files = (await readdir(publicRoot, { recursive: true })).filter((file) => file.endsWith(".html"));
  let checked = 0;
  for (const file of files) {
    const html = await readFile(new URL(file, publicRoot), "utf8");
    const faqPages = schemas(html).filter((node) => node["@type"] === "FAQPage");
    if (!faqPages.length) continue;
    const visible = visibleFaqs(html);
    const visibleByName = new Map(visible.map((faq) => [faq.name, faq.answer]));
    const markdown = await readFile(new URL(file.replace(/\.html$/, ".md"), publicRoot), "utf8");
    const normalizeMarkdown = (content) => {
      const codeBlocks = [];
      const protectedContent = content.replace(/```[^\n]*\n([\s\S]*?)```/g, (match, code) => {
        codeBlocks.push(code);
        return `\nOCTOCODEBLOCK${codeBlocks.length - 1}TOKEN\n`;
      });
      const normalized = plainText(protectedContent.replace(/^\s*\|.*$/gm, (line) => line.replace(/\|/g, " ")).replace(/^\s*[:\-\s]+$/gm, "").replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/^\s*[-+]\s+/gm, "").replace(/^\s*\d+\.\s+/gm, "").replace(/`/g, "").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\s\*([^*\n]+)\*(?=\s|[.,;:!?])/g, " $1").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/(\d+)\s*[x×]\s*(\d+)/g, "$1x$2"));
      return normalized.replace(/OCTOCODEBLOCK(\d+)TOKEN/g, (match, index) => plainText(codeBlocks[Number(index)]));
    };
    const markdownText = normalizeMarkdown(markdown);
    for (const page of faqPages) {
      assert.deepEqual(page.mainEntity.map((question) => question.name).sort(), visible.map((faq) => faq.name).sort(), `${file}: visible and schema question sets`);
      for (const question of page.mainEntity) {
        const answer = visibleByName.get(question.name);
        assert.equal(question.acceptedAnswer.text, answer, `${file}: ${question.name}`);
        const normalizedAnswer = plainText(answer).replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/(\d+)\s*[x×]\s*(\d+)/g, "$1x$2");
        assert.ok(markdownText.includes(normalizedAnswer), `${file} Markdown: ${question.name}`);
      }
    }
    checked += 1;
  }
  assert.equal(checked, 36);
});

test("Chinese FAQ does not infer human authorship from directory filters", async () => {
  for (const file of ["zh/docs/faq.html", "zh/docs/faq.md"]) {
    const content = await readFile(new URL(file, publicRoot), "utf8");
    assert.doesNotMatch(content, /统计反映的是人工编写的源码/);
    assert.match(content, /这些是基于规则的排除，不能证明剩余内容全部由人编写/);
  }
});

test("llms indexes use real report links and separate code and data licenses", async () => {
  for (const file of ["llms.txt", "zh/llms.txt"]) {
    const content = await readFile(new URL(file, publicRoot), "utf8");
    assert.doesNotMatch(content, /\]\(https:\/\/octocounts\.com\/[^)]*\/:(?:owner|repo|ref|sha)(?:\/|\))/);
    assert.match(content, /\[.*React.*\]\(https:\/\/octocounts\.com\/github\/react\/react\)/);
    assert.match(content, /Source Code License: MIT/);
    assert.match(content, /Public Data License: CC BY 4\.0/);
  }
});
