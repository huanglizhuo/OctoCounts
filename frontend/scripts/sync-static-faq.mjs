#!/usr/bin/env node
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checkOnly = process.argv.includes("--check");
const entities = {
  amp: "&", apos: "'", gt: ">", hellip: "…", ldquo: "“", lsquo: "‘", lt: "<",
  mdash: "—", middot: "·", nbsp: " ", ndash: "–", quot: '"', rdquo: "”",
  rsquo: "’", times: "×",
};

export function plainText(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/?(?:a|b|code|em|i|span|strong)\b[^>]*>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&([a-z]+);/gi, (match, name) => entities[name.toLowerCase()] ?? match)
    .replace(/&#(\d+);/g, (match, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (match, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/\s+/g, " ")
    .trim();
}

export function visibleFaqs(html) {
  const body = html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;
  const headings = [...body.matchAll(/<h[1-4]\b[^>]*>[\s\S]*?<\/h[1-4]>/gi)];
  const faqs = headings.flatMap((heading) => {
    const name = plainText(heading[0]);
    if (!/[?？]$/.test(name)) return [];
    const end = body.slice(heading.index + heading[0].length).search(/<h[1-4]\b/i);
    const answerStart = heading.index + heading[0].length;
    const answerHtml = body.slice(answerStart, end < 0 ? undefined : answerStart + end)
      .split(/<nav\b|<footer\b|<\/main>|<p><a href="\/">Back to OctoCounts/i)[0];
    const answer = plainText(answerHtml);
    return answer ? [{ name, answer }] : [];
  });
  return [...new Map(faqs.map((faq) => [faq.name, faq])).values()];
}

function synchronizedHtml(html) {
  const faqs = visibleFaqs(html);
  let changed = false;
  const output = html.replace(/(<script\b[^>]*type=["']application\/ld\+json["'][^>]*>)([\s\S]*?)(<\/script>)/gi, (match, open, source, close) => {
    let schema;
    try { schema = JSON.parse(source); } catch { return match; }
    if (schema["@type"] !== "FAQPage") return match;
    const byName = new Map(faqs.map((faq) => [faq.name, faq.answer]));
    for (const question of schema.mainEntity ?? []) {
      const answer = byName.get(question.name);
      if (!answer) throw new Error(`FAQPage question is not visible: ${question.name}`);
      question.acceptedAnswer.text = answer;
    }
    const known = new Set((schema.mainEntity ?? []).map((question) => question.name));
    for (const faq of faqs) {
      if (known.has(faq.name)) continue;
      schema.mainEntity.push({ "@type": "Question", name: faq.name, acceptedAnswer: { "@type": "Answer", text: faq.answer } });
    }
    const serialized = JSON.stringify(schema, null, 2).replace(/\n/g, "\n    ");
    const replacement = `${open}\n    ${serialized}\n    ${close}`;
    if (replacement !== match) changed = true;
    return replacement;
  });
  return { output, changed };
}

async function htmlFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map(async (entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return htmlFiles(file);
    return entry.isFile() && entry.name.endsWith(".html") ? [file] : [];
  }))).flat();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = await htmlFiles(path.join(root, "public"));
  const stale = [];
  for (const file of files) {
    const html = await readFile(file, "utf8");
    if (!html.includes('"FAQPage"')) continue;
    const { output, changed } = synchronizedHtml(html);
    if (!changed) continue;
    stale.push(path.relative(root, file));
    if (!checkOnly) await writeFile(file, output);
  }
  if (stale.length) {
    console.error(`${checkOnly ? "Stale" : "Synchronized"} static FAQPage schema:\n${stale.map((file) => `  ${file}`).join("\n")}`);
    if (checkOnly) process.exit(1);
  } else {
    console.log("Static FAQPage schema matches visible questions and answers");
  }
}
