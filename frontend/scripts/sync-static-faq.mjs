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
  const sectionMatch = body.match(/<section\b[^>]*\bdata-faq\b[^>]*>([\s\S]*?)<\/section>/i);
  let scope = body;
  let headingTagPattern = /<h[2-4]\b[^>]*>[\s\S]*?<\/h[2-4]>/gi;

  if (sectionMatch) {
    scope = sectionMatch[1];
  } else {
    const h2s = [...body.matchAll(/<h2\b[^>]*>[\s\S]*?<\/h2>/gi)];
    const faqHeading = h2s.find((h) => /Frequently Asked Questions|\bFAQ\b|常见问题/i.test(plainText(h[0])));
    if (faqHeading) {
      const start = faqHeading.index + faqHeading[0].length;
      const nextH2 = h2s.find((h) => h.index > faqHeading.index);
      scope = body.slice(start, nextH2 ? nextH2.index : undefined);
      headingTagPattern = /<h[34]\b[^>]*>[\s\S]*?<\/h[34]>/gi;
    }
  }

  const headings = [...scope.matchAll(headingTagPattern)];
  const faqs = headings.flatMap((heading) => {
    const name = plainText(heading[0]);
    if (!/[?？]$/.test(name)) return [];
    const answerStart = heading.index + heading[0].length;
    const end = scope.slice(answerStart).search(/<h[1-4]\b|<nav\b|<footer\b|<\/main>|<\/section>|<p><a href="\/">Back to OctoCounts/i);
    let answerHtml = scope.slice(answerStart, end < 0 ? undefined : answerStart + end);
    const hasHeavyBlock = /<(?:table|pre)\b/i.test(answerHtml);
    if (hasHeavyBlock) {
      const proseOnly = plainText(
        answerHtml
          .replace(/<table\b[\s\S]*?<\/table>/gi, " ")
          .replace(/<pre\b[\s\S]*?<\/pre>/gi, " "),
      );
      const rawText = plainText(answerHtml);
      if (!proseOnly || proseOnly.length < rawText.length * 0.5) return [];
      answerHtml = answerHtml
        .replace(/^\s*(?:<(?:table|pre)\b[\s\S]*?<\/(?:table|pre)>\s*)+/i, "")
        .replace(/(?:\s*<(?:table|pre)\b[\s\S]*?<\/(?:table|pre)>)\s*$/i, "");
    }
    const answer = plainText(answerHtml);
    return answer ? [{ name, answer }] : [];
  });
  return [...new Map(faqs.map((faq) => [faq.name, faq])).values()];
}

function synchronizedHtml(html) {
  const faqs = visibleFaqs(html);
  const byName = new Map(faqs.map((faq) => [faq.name, faq.answer]));
  let changed = false;
  const output = html.replace(/(<script\b[^>]*type=["']application\/ld\+json["'][^>]*>)([\s\S]*?)(<\/script>)/gi, (match, open, source, close) => {
    let schema;
    try { schema = JSON.parse(source); } catch { return match; }
    const syncFaqNode = (node) => {
      const next = [];
      const seen = new Set();
      for (const question of node.mainEntity ?? []) {
        const answer = byName.get(question.name);
        if (!answer) continue;
        next.push({
          ...question,
          acceptedAnswer: { ...(question.acceptedAnswer ?? { "@type": "Answer" }), "@type": "Answer", text: answer },
        });
        seen.add(question.name);
      }
      for (const faq of faqs) {
        if (seen.has(faq.name)) continue;
        next.push({ "@type": "Question", name: faq.name, acceptedAnswer: { "@type": "Answer", text: faq.answer } });
      }
      node.mainEntity = next;
    };
    if (schema["@type"] === "FAQPage") {
      syncFaqNode(schema);
    } else if (Array.isArray(schema["@graph"])) {
      const faqNodes = schema["@graph"].filter((node) => node && node["@type"] === "FAQPage");
      if (!faqNodes.length) return match;
      faqNodes.forEach(syncFaqNode);
    } else {
      return match;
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
