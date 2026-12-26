// Shared by the edge response and the hydrated report page (like
// report-schema.js): one source for a report's <title>, meta description and
// top-language wording, so server- and client-rendered metadata cannot drift.

export const MIN_INDEXABLE_REPORT_FILES = 5;

// The report corpus's two-tier indexing rule, mirrored by backend/src/seo.rs
// (CORE_REPORT_INDEX_MIN_STARS): a report page is core (indexable) at 1,000+
// GitHub stars, and anything under 500 counted code lines is long-tail thin
// content even at high star counts. The edge's isLowStarTail and the hydrated
// page's noindex guard both read these so SSR and CSR can never disagree.
export const CORE_REPORT_INDEX_MIN_STARS = 1000;
export const MIN_INDEXABLE_TAIL_CODE_LINES = 500;

// Peers below this many code lines are the junk tail of the similarity
// ranking (placeholder and toy repositories surfaced as size-peers of large
// ones). RelatedReport carries only totals — no stars — so an absolute code
// floor is the simplest honest filter; when fewer peers qualify the section
// renders fewer links, and at zero it omits (both renderers already do).
export const MIN_RELATED_PEER_CODE_LINES = 10000;

// Data and prose formats by line-counter display name (GitHub Linguist's "data" and
// "prose" types). They stay in every count and table; they are only skipped
// when naming a report's top programming language, so a lockfile-heavy
// TypeScript library is not summarized as "top language: JSON". Mirrored by
// DATA_AND_PROSE_LANGUAGES in backend/src/seo.rs (seo.test.mjs asserts it).
export const DATA_AND_PROSE_LANGUAGES = new Set([
  "AsciiDoc", "Diff", "Generic config", "INI", "JSON", "Markdown", "Org", "PO File", "Plain Text",
  "ReStructuredText", "SVG", "TOML", "Unreal Markdown", "XML", "YAML",
]);

function formatCount(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/// The canonical public options every public report page uses: tests, docs
/// and generated files excluded, default profile, no ignores or repository
/// declarations (backend AnalysisOptions::canonical()).
export function isCanonicalAnalysisOptions(options) {
  return Boolean(options) && typeof options === "object"
    && options.includeTests === false && options.includeDocs === false && options.includeGenerated === false
    && (options.profile ?? "default") === "default"
    && !(Array.isArray(options.ignoredDirs) && options.ignoredDirs.length)
    && !(Array.isArray(options.ignoredLanguages) && options.ignoredLanguages.length)
    && !options.respectGitattributes;
}

/// Short label for options that narrow a count beyond the canonical public
/// options. Null for the canonical set, for options that exclude nothing, and
/// for older reports whose options were never recorded (nothing may be claimed).
export function analysisOptionsLabel(options) {
  if (!options || typeof options !== "object" || isCanonicalAnalysisOptions(options)) return null;
  const parts = [];
  if (options.includeTests === false) parts.push("tests excluded");
  if (options.includeDocs === false) parts.push("docs excluded");
  if (options.includeGenerated === false) parts.push("generated excluded");
  if (options.profile === "source-only") parts.push("source-only profile");
  const ignored = [
    ...(Array.isArray(options.ignoredDirs) ? options.ignoredDirs : []),
    ...(Array.isArray(options.ignoredLanguages) ? options.ignoredLanguages : []),
  ];
  if (ignored.length) parts.push(`${ignored.length} custom ${ignored.length === 1 ? "ignore" : "ignores"}`);
  if (options.respectGitattributes) parts.push("repository declarations applied");
  return parts.length ? parts.join(", ") : null;
}

/// The language a summary should name: the largest programming language by
/// code lines, or the largest language overall when the repository has only
/// data and prose formats. `programming` is false only in that fallback.
export function primaryLanguage(languages, totalCode) {
  const list = Array.isArray(languages) ? languages : [];
  const byCode = (best, language) => ((Number(language?.stats?.code) || 0) > (Number(best?.stats?.code) || 0) ? language : best);
  const programming = list.filter((language) => !DATA_AND_PROSE_LANGUAGES.has(language?.name) && (Number(language?.stats?.code) || 0) > 0);
  const pick = programming.reduce(byCode, programming[0]) ?? list.reduce(byCode, list[0]);
  if (!pick) return null;
  const code = Number(pick.stats?.code) || 0;
  const total = Number(totalCode) || 0;
  return { name: pick.name, code, percent: total ? (code / total) * 100 : 0, programming: programming.includes(pick) };
}

/// "top language: Go 98.5%" when the largest language is a programming
/// language; "top programming language: TypeScript 25.3%" when data or prose
/// formats outweigh it; "" when nothing was counted.
export function primaryLanguagePhrase(languages, totalCode) {
  const primary = primaryLanguage(languages, totalCode);
  if (!primary) return "";
  const list = Array.isArray(languages) ? languages : [];
  const outweighed = primary.programming && list.some((language) => (Number(language?.stats?.code) || 0) > primary.code);
  return `${outweighed ? "top programming language" : "top language"}: ${primary.name} ${primary.percent.toFixed(1)}%`;
}

const BRAND_SUFFIX = " | OctoCounts";
/// What a SERP shows of a title before truncating it.
const TITLE_LIMIT = 60;
/// What a SERP shows of a description before truncating it.
const DESCRIPTION_LIMIT = 160;

export function reportPageTitle({ repoFullName, total, analysisOptions, refKind, requestedRef, refName }) {
  const label = analysisOptionsLabel(analysisOptions);
  const viewRef = refKind === "commit" ? String(requestedRef || refName || "").slice(0, 12) : refKind === "tree" ? String(requestedRef || refName || "") : "";
  const subject = `${repoFullName}${viewRef ? ` @ ${viewRef}` : ""}`;
  const title = label
    ? `${subject}: ${formatCount(total.code)} code lines (${label})`
    : `${subject}: ${formatCount(total.code)} lines of code`;
  // The brand suffix goes first when a long owner/repo would otherwise push
  // the line count past the truncation point.
  return title.length + BRAND_SUFFIX.length > TITLE_LIMIT ? title : `${title}${BRAND_SUFFIX}`;
}

/// languageCount is the report's full language count; SEO payloads carry
/// only their first twelve languages, so languages.length can undercount.
export function reportPageDescription({ repoFullName, total, languages, languageCount, analysisOptions, refKind, requestedRef, refName }) {
  const label = analysisOptionsLabel(analysisOptions);
  const count = label ? `${formatCount(total.code)} code lines (${label})` : `${formatCount(total.code)} lines of code`;
  const languagesCounted = Number.isSafeInteger(languageCount) ? languageCount : Array.isArray(languages) ? languages.length : 0;
  const phrase = primaryLanguagePhrase(languages, total.code);
  const rules = isCanonicalAnalysisOptions(analysisOptions) ? " Tests, docs and generated files excluded." : "";
  const viewRef = refKind === "commit" ? String(requestedRef || refName || "").slice(0, 12) : refKind === "tree" ? String(requestedRef || refName || "") : "";
  const subject = `${repoFullName}${viewRef ? ` @ ${viewRef}` : ""} has ${count}`;
  // Long repository names need the snippet's room. Detail is dropped in
  // order of how little a search snippet needs it: the file count, then the
  // top language. The counting-scope sentence goes last, because it is what
  // keeps the figure from being read as a whole-repository count.
  for (const description of [
    `${subject} across ${formatCount(total.files)} files and ${formatCount(languagesCounted)} languages${phrase ? `; ${phrase}` : ""}.${rules}`,
    `${subject} across ${formatCount(languagesCounted)} languages${phrase ? `; ${phrase}` : ""}.${rules}`,
    `${subject} across ${formatCount(languagesCounted)} languages.${rules}`,
    `${subject}.${rules}`,
  ]) {
    if (description.length <= DESCRIPTION_LIMIT) return description;
  }
  return `${subject}.`;
}

/// Links to the counted source: the repository and the exact commit. Derived
/// from the report's own identity, never from a URL a payload carries, so the
/// page's outbound links cannot name a different repository than the page.
export function reportSourceLinks({ provider, owner, repo, commitSha }) {
  if (provider !== "github" || !owner || !repo || !commitSha) return null;
  const repositoryUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  return { repositoryUrl, commitUrl: `${repositoryUrl}/tree/${encodeURIComponent(commitSha)}`, shortSha: commitSha.slice(0, 12) };
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/// "October 23, 2026" for an RFC 3339 instant: the UTC calendar date its
/// prefix names, the same day the docs pages' "Updated" lines use.
export function readableDate(value) {
  const [year, month, day] = String(value).slice(0, 10).split("-").map(Number);
  return MONTH_NAMES[month - 1] && day ? `${MONTH_NAMES[month - 1]} ${day}, ${year}` : String(value).slice(0, 10);
}

// The report prose below is rendered twice: by the edge into the pre-render
// HTML (what non-JS AI fetchers read) and by the client report page, because
// createRoot() discards the server markup and Google indexes the rendered DOM.
// One builder per sentence keeps the two renderings word-for-word identical.

/// One sentence naming the counting rules behind the capsule's figures, so
/// the quotable opening never implies a whole-repository count.
// Stored reports keep the engine that counted them; rows before 2026-12 are tokei's.
export function engineName(...reports) {
  return [...new Set(reports.map((report) => report.tokeiVersion?.startsWith("bokei") ? "blood-tokei" : "tokei"))].join(" and ");
}

function reportRulesSentence(report) {
  if (!report.analysisOptions) return " The counting rules of this older report were not recorded.";
  if (isCanonicalAnalysisOptions(report.analysisOptions)) return " Tests, docs and generated files are excluded under OctoCounts' canonical public options.";
  const label = analysisOptionsLabel(report.analysisOptions);
  return label ? ` Counting options: ${label}.` : " Tests, docs and generated files are included.";
}

/// Declarative answer capsule for report pages, rendered right after the h1
/// in the SSR body and as the first body paragraph of the markdown twin.
/// Every figure comes straight from the report payload so the capsule cannot
/// disagree with the table, FAQ, or client summary it sits next to.
export function reportCapsuleText(report) {
  return `${report.repoFullName} has ${formatCount(report.total.code)} lines of code in ${formatCount(report.total.files)} files at commit ${report.commitSha.slice(0, 12)}, counted on ${readableDate(report.generatedAt)}.${reportRulesSentence(report)}`;
}

export function reportInsightsText(report) {
  const lines = Math.max(Number(report.total.lines) || 0, 1);
  const files = Math.max(Number(report.total.files) || 0, 1);
  const code = Number(report.total.code) || 0;
  const share = (value, total) => `${((Number(value) / total) * 100).toFixed(1)}%`;
  const top = [...report.languages]
    .filter((language) => language.stats.code > 0)
    .sort((a, b) => b.stats.code - a.stats.code)
    .slice(0, 3)
    .map((language) => `${language.name} ${share(language.stats.code, code)}`);
  const main = top.length ? `Main languages by share of code lines: ${top.join(", ")}. ` : "";
  return `${main}Of ${formatCount(report.total.lines)} total lines, ${share(code, lines)} are code, ${share(report.total.comments, lines)} comments and ${share(report.total.blanks, lines)} blank. A file holds ${formatCount(Math.round(code / files))} code lines on average.`;
}

export function reportHistorySummaryText(report) {
  const history = report.historySummary;
  if (!history || Number(history.sampleCount) < 3 || !(Number(history.firstLines) > 0)) return "";
  return `Between ${history.firstDate} and ${history.latestDate} (${formatCount(history.sampleCount)} sampled commits), code lines changed from ${formatCount(history.firstLines)} to ${formatCount(history.latestLines)}.`;
}

/// Deterministic rough LLM token estimate (~10 tokens per counted line of code)
/// and context-window fit summary, rendered identically in SSR HTML and Markdown.
export function reportTokenEstimateText(report) {
  const codeLines = Math.max(Number(report.total.code) || 0, 0);
  const estimatedTokens = codeLines * 10;
  const formattedTokens = estimatedTokens >= 1_000_000
    ? `${(estimatedTokens / 1_000_000).toFixed(2)}M`
    : estimatedTokens >= 1_000
      ? `${(estimatedTokens / 1_000).toFixed(1)}K`
      : String(estimatedTokens);
  const fit = estimatedTokens <= 128_000
    ? "fits within a 128K-token context window, and so within 200K and 1M windows"
    : estimatedTokens <= 200_000
      ? "fits within a 200K-token context window, but exceeds a 128K window"
      : estimatedTokens <= 1_000_000
        ? "fits within a 1M-token context window, but is too large for a 128K or 200K window"
        : "exceeds a 1M-token context window, so it needs chunking or selective file retrieval";
  return `At roughly 10 tokens per line of code, the counted source in ${report.repoFullName} is approximately ${formattedTokens} LLM tokens (estimate based on ${formatCount(codeLines)} code lines; actual tokenizer counts vary by language and formatting). That ${fit}.`;
}

/// Questions whose answers the paragraphs above do not already give: no
/// totals, token estimate or history repeated.
export function reportFaq(report) {
  const shortSha = report.commitSha.slice(0, 12);
  const primary = primaryLanguage(report.languages, report.total.code);
  const stats = primary && report.languages.find((language) => language.name === primary.name)?.stats;
  const languages = Number.isSafeInteger(report.languageCount) ? report.languageCount : report.languages.length;
  return [
    ...(stats ? [{
      question: `What is the main programming language of ${report.repoFullName}?`,
      answer: `${primary.name}, with ${formatCount(stats.code)} code lines and ${formatCount(stats.comments)} comment lines in ${formatCount(stats.files)} files. The count found ${formatCount(languages)} ${languages === 1 ? "language" : "languages"} in all.`,
    }] : []),
    {
      question: `How can I reproduce the ${report.repoFullName} line count?`,
      answer: report.analysisOptions
        ? `Count the ${report.refName} source at commit ${shortSha} with ${engineName(report)} under the same counting rules. OctoCounts downloads the public GitHub archive and caches the result by commit, engine version and analysis options.`
        : `The counting rules of this older report were not recorded, so it cannot be reproduced exactly. It counted commit ${shortSha} with ${engineName(report)}.`,
    },
  ];
}

export const REPORT_RETENTION_TEXT = "Saved reports remain subject to cache cleanup and replacement. Export the JSON or text for durable citation; live repository URLs can change.";

export function reportPolicyText(report) {
  const policy = report.countingPolicy;
  if (!policy) return `${report.repoFullName}: counting rules unknown; engine ${report.tokeiVersion || "unknown"}.`;
  const toggles = [["docs", policy.includeDocs], ["tests", policy.includeTests], ["generated", policy.includeGenerated]]
    .map(([name, included]) => `${name} ${included ? "included" : "excluded"}`).join(", ");
  return `${report.repoFullName}: ${report.tokeiVersion || "unknown engine"}, policy ${policy.version}; ${toggles}. Excluded directory names: ${policy.ignoredDirs.join(", ") || "none"}. Ignored languages: ${policy.ignoredLanguages.join(", ") || "none"}. Repository declarations: ${policy.repositoryAttributes.status}. Exclusions are rule-based; they do not prove that every test, document or generated file was removed.`;
}
