// Shared by the edge response and the hydrated report; use only displayed report facts.
import { DATA_AND_PROSE_LANGUAGES, primaryLanguage } from "./report-copy.js";
import { languageLeaderboardPath } from "./language-path.js";

/// The Organization's logo, as the homepage graph defines it (frontend/
/// index.html): an ImageObject with real dimensions, not a bare URL, so
/// consumers can size it without fetching it. Every edge copy that inlines
/// the Organization (the report and compare Dataset creators, the stats
/// Dataset creator) reuses this exact node, keyed to the homepage's
/// "https://octocounts.com/#organization" @id for entity merging.
export const ORGANIZATION_LOGO = {
  "@type": "ImageObject",
  url: "https://octocounts.com/favicons/web-app-manifest-512x512.png",
  width: 512,
  height: 512,
};

/// Official package and third-party profiles that describe this same product;
/// mirrored by the Organization node in index.html and reused across edge schemas.
export const ORGANIZATION_SAME_AS = [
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

export function reportJsonLd(report, knownLanguageSlugs) {
  const programmingLanguages = report.languages.map((language) => language.name).filter((name) => !DATA_AND_PROSE_LANGUAGES.has(name));
  const primary = primaryLanguage(report.languages, report.total?.code);
  const languagePath = primary?.programming ? languageLeaderboardPath(primary.name, knownLanguageSlugs) : null;
  const parentBreadcrumb = languagePath
    ? { "@type": "ListItem", position: 2, name: `${primary.name} repositories`, item: `https://octocounts.com${languagePath}` }
    : { "@type": "ListItem", position: 2, name: "GitHub reports", item: "https://octocounts.com/recent" };
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Dataset",
        "@id": `${report.canonicalUrl}#dataset`,
        name: `${report.repoFullName} source line count`,
        description: report.description,
        url: report.canonicalUrl,
        license: "https://creativecommons.org/licenses/by/4.0/",
        // The report's own generation time: the analysis was both produced
        // and last revised then, so datePublished and dateModified agree.
        datePublished: typeof report.generatedAt === "string" ? report.generatedAt.replace(/(\.\d{3})\d+/, "$1") : report.generatedAt,
        dateModified: typeof report.generatedAt === "string" ? report.generatedAt.replace(/(\.\d{3})\d+/, "$1") : report.generatedAt,
        isAccessibleForFree: true,
        ...(report.analysisKey ? { identifier: report.analysisKey } : {}),
        measurementTechnique: `Counted with ${report.tokeiVersion || "unknown engine version"} via OctoCounts; effective policy ${report.countingPolicy?.version || "unknown"}. See the report's counting rules for exclusions.`,
        variableMeasured: ["files", "lines", "code", "comments", "blanks"].map((name) => ({
          "@type": "PropertyValue", name, value: report.total[name],
        })).concat({ "@type": "PropertyValue", name: "languages", value: Number.isSafeInteger(report.languageCount) ? report.languageCount : report.languages.length }),
        creator: {
          "@type": "Organization",
          "@id": "https://octocounts.com/#organization",
          name: "OctoCounts",
          url: "https://octocounts.com/",
          logo: ORGANIZATION_LOGO,
          sameAs: ORGANIZATION_SAME_AS,
        },
        isBasedOn: { "@id": `${report.canonicalUrl}#source` },
        distribution: {
          "@type": "DataDownload",
          encodingFormat: "application/json",
          contentUrl: report.reportId
            ? `https://api.octocounts.com/api/reports/${encodeURIComponent(report.reportId)}`
            : `https://api.octocounts.com/api/seo/report?${new URLSearchParams({ provider: report.provider, owner: report.owner, repo: report.repo, ...(report.requestedRef || report.refName ? { refName: report.requestedRef || report.refName } : {}), ...(report.refKind ? { refKind: report.refKind } : {}) })}`,
        },
      },
      {
        "@type": "WebPage",
        "@id": `${report.canonicalUrl}#webpage`,
        url: report.canonicalUrl,
        name: `${report.repoFullName} source line count`,
        ...(report.description ? { description: report.description } : {}),
        inLanguage: "en",
        publisher: { "@id": "https://octocounts.com/#organization" },
        ...(typeof report.generatedAt === "string" ? { dateModified: report.generatedAt.replace(/(\.\d{3})\d+/, "$1") } : {}),
        isPartOf: { "@id": "https://octocounts.com/#website" },
        breadcrumb: { "@id": `${report.canonicalUrl}#breadcrumbs` },
        mainEntity: { "@id": `${report.canonicalUrl}#dataset` },
      },
      {
        "@type": "SoftwareSourceCode",
        "@id": `${report.canonicalUrl}#source`,
        name: report.repoFullName,
        codeRepository: report.htmlUrl,
        url: report.commitSha ? `${report.htmlUrl}/tree/${encodeURIComponent(report.commitSha)}` : report.htmlUrl,
        ...(programmingLanguages.length ? { programmingLanguage: programmingLanguages } : {}),
        version: report.commitSha,
      },
      {
        "@type": "BreadcrumbList",
        "@id": `${report.canonicalUrl}#breadcrumbs`,
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "OctoCounts", item: "https://octocounts.com/" },
          parentBreadcrumb,
          { "@type": "ListItem", position: 3, name: report.repoFullName, item: report.canonicalUrl },
        ],
      },
    ],
  };
}

const ORGANIZATION_REF = "https://octocounts.com/#organization";
const WEBSITE_REF = "https://octocounts.com/#website";

/// The injected graph replaces index.html's, so a page that points at the
/// site's Organization or WebSite has to carry that node itself. Returns the
/// input unchanged when nothing is dangling. Values mirror index.html; founder
/// is left out so no further reference needs defining.
export function withReferencedEntities(jsonLd) {
  const referenced = new Set();
  const defined = new Set();
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (typeof node["@id"] === "string") (node["@type"] ? defined : referenced).add(node["@id"]);
    Object.values(node).forEach(visit);
  };
  visit(jsonLd);
  const extras = [];
  if (referenced.has(WEBSITE_REF) && !defined.has(WEBSITE_REF)) {
    const website = { "@type": "WebSite", "@id": WEBSITE_REF, name: "OctoCounts", url: "https://octocounts.com/", publisher: { "@id": ORGANIZATION_REF } };
    visit(website);
    extras.push(website);
  }
  if (referenced.has(ORGANIZATION_REF) && !defined.has(ORGANIZATION_REF)) {
    extras.push({ "@type": "Organization", "@id": ORGANIZATION_REF, name: "OctoCounts", url: "https://octocounts.com/", logo: ORGANIZATION_LOGO, sameAs: ORGANIZATION_SAME_AS });
  }
  if (!extras.length) return jsonLd;
  const { "@context": context = "https://schema.org", ...node } = jsonLd;
  return { "@context": context, "@graph": [...(node["@graph"] ?? [node]), ...extras] };
}
