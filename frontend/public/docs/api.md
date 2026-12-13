# OctoCounts API Docs

OctoCounts is a free API for counting source lines of code in public GitHub repositories. A client posts a repository URL and an optional branch, tag, or commit SHA to the analyze endpoint, polls the returned job, and fetches a report with files, total lines, code lines, comments, blanks, and per-language totals. No account or API token is required, and reports are cached by commit SHA, tokei version, and analysis options.

Updated December 8, 2026 · Maintained by [huanglizhuo](https://github.com/huanglizhuo)

> OctoCounts analyzes public GitHub repositories only. Analysis does not require GitHub account access, does not support private repositories, and does not accept source-code uploads.

Canonical page: https://octocounts.com/docs/api

## How do I analyze a public GitHub repository?

```
POST https://api.octocounts.com/api/analyze
Content-Type: application/json

{
  "repoUrl": "https://github.com/owner/repo",
  "refName": "main",
  "forceRefresh": false,
  "source": "api"
}
```

`repoUrl` supports public `github.com` repositories. `refName` may be a branch, tag, or commit SHA. If omitted, OctoCounts uses the repository default branch. `source` is optional and may be `web`, `extension`, `github_action`, `cli`, `mcp`, `api`, `seed`, `github_trending`, `sloc_backfill`, or `unknown`; it is used only for aggregate source breakdowns.

With no `options` object, the analysis counts under the canonical public options: documentation, test and generated directories are excluded, the same scope the website's report pages, badges and embeds use.

## How do I include tests, docs, or generated files?

Pass an `options` object and turn a category on explicitly. This request counts the whole repository:

```
POST https://api.octocounts.com/api/analyze
Content-Type: application/json

{
  "repoUrl": "https://github.com/owner/repo",
  "refName": "main",
  "options": {
    "profile": "default",
    "ignoredDirs": [],
    "ignoredLanguages": [],
    "includeDocs": true,
    "includeTests": true,
    "includeGenerated": true
  }
}
```

Omitting options or sending an empty options object uses the canonical exclusions for docs, tests and generated directories. A partial object overrides only the supplied flags. For example, `{"includeTests": true}` inside options includes test directories and keeps docs and generated directories excluded. Such a run is a different measurement of the same repository: it is stored and shared as its own saved result and never replaces the canonical public report. Every report's `countingPolicy` records the toggles and directory exclusions that produced it.

## How do I check the status of an analysis job?

```
GET https://api.octocounts.com/api/jobs/:jobId
```

Jobs return `queued`, `running`, `completed`, or `failed`. Completed jobs include `reportId`.

## What does an OctoCounts report contain?

```
GET https://api.octocounts.com/api/reports/:reportId
```

Reports include repository metadata, pinned commit SHA, tokei version, analysis key, active analysis options, language rows, and totals for files, lines, code, comments, and blanks.

## How should API and CI clients handle failures?

Use GET /api/jobs/:jobId?wait=20 to long-poll. The server caps wait at 25 seconds and responds on a status change; terminal jobs return immediately. Allow at least 30 seconds per request and a bounded total deadline. OctoCounts CLI, Action and MCP clients use a five-minute total deadline, including retries and polling.

Add `includeReport=true` to receive the full `report` in the completed job response. If that field is absent, fetch the report using `reportId`.

Inspect both the HTTP status and JSON code. 429 and upstream 503 responses include Retry-After, in seconds or HTTP-date format. Read-only GET requests may retry 429, 500, 502, 503 and 504 with a bounded backoff; permanent 4xx errors should fail immediately. The bundled clients allow three retries. A POST may be retried only when the response explicitly contains requestAccepted: false. Never replay an analyze POST after an ambiguous network failure, or automatically replay a GitHub comment write.

When the analysis queue is full, new work receives HTTP 503 with code queue_full, Retry-After: 30 and requestAccepted: false. Cached reports and existing jobs remain available. Each backend instance admits at most ANALYSIS_CONCURRENCY running jobs plus 8 waiting jobs.

Keep jobId after submission. If polling fails or times out, resume with GET /api/jobs/:jobId rather than submitting again; a completed job supplies reportId. A 404 means that saved record is unavailable. Default analyze limits are 5 requests/minute per IP with burst 10; forceRefresh has an additional 2/minute limit with burst 2. Limits are configurable and apply per backend instance, not globally across instances.


## How do I keep shared counts consistent?

Fixed report links add ?reportId=:reportId to a commit URL. GET /api/reports/:reportId and GET /api/reports/:reportId/badge.svg read that saved result; the badge also accepts type and lang. An iframe at /embed/github/:owner/:repo?reportId=:reportId reads the same result. Compare links use leftReportId and rightReportId; diff links use baseReportId and headReportId. Both include analysis options and resolved commit SHAs.

Saved IDs bind measured counts and counting policy. Storage is a cache with retention and size limits: a saved record can expire or be replaced, so fixed links are not a permanent archive. Missing fixed links, badges and embeds show unavailable instead of starting a new analysis. Save the JSON or exported text if long-term archival matters.

Live ref links, live badges and live embeds use the canonical public options: default profile, docs/tests/generated directory exclusions, empty custom ignores and repository declarations off. They follow the selected ref and may update at different times because of caching. Share uses fixed results by default; choose live mode explicitly. A comparison is marked unknown if either report lacks countingPolicy; matching options alone do not prove that an old report used the same rules.


## How do I opt into repository-declared filtering?

Set options.respectGitattributes to true and options.includeGenerated to false to exclude files declared linguist-generated in .gitattributes. Files declared linguist-vendored are excluded whenever this mode is enabled. IncludeGenerated: true keeps generated declarations; source-only still excludes them. Off is the default and keeps existing cache keys and counting behavior.

Git evaluates nested declarations, macros, quoted paths, unset and unspecified overrides. Only set or true activates exclusion. Directory exclusions run first and cannot be restored by declarations. This mode reads repository declarations only and does not implement the full GitHub Linguist classifier.

New reports include countingPolicy with effective rules and repositoryAttributes.status (off, not_found or applied), plus generatedFiles, vendoredFiles and excludedFiles. These are files removed by declaration filtering after extraction, not source-line totals; overlapping generated/vendored exclusions count once in excludedFiles. Old reports may omit countingPolicy and must be displayed as unknown. Filtering failures fail the analysis rather than silently using other rules.

## What public stats are available?

```
GET https://api.octocounts.com/api/stats
```

Returns aggregate operational stats: total reports generated, unique public repositories analyzed, total lines counted, source breakdown, language totals, recent reports, and largest public repositories. This endpoint does not expose user-level analytics.

## Which endpoints power indexable pages and OG images?

```
GET https://api.octocounts.com/api/seo/report?provider=github&owner=owner&repo=repo
GET https://api.octocounts.com/api/seo/recent
GET https://api.octocounts.com/api/seo/popular
GET https://api.octocounts.com/api/seo/monoliths
GET https://api.octocounts.com/api/seo/sitemap
GET https://api.octocounts.com/api/seo/languages
GET https://api.octocounts.com/api/seo/language/:slug
GET https://api.octocounts.com/og/github/:owner/:repo
GET https://api.octocounts.com/og/compare?left=owner/repo&right=owner/repo
GET https://api.octocounts.com/og/language/:slug
GET https://api.octocounts.com/og/trending?date=YYYY-MM-DD&count=N&top=owner/repo,owner/repo
```

These endpoints power indexable pages on `octocounts.com`. They use cached report metadata or the supplied Trending snapshot summary; they do not start new analyses. Language cards show the repository count and Top 3 leaderboard rows, with the default OctoCounts card as a fallback. Trending parameters are optional: `date` is a calendar date, `count` is a non-negative integer, and `top` accepts at most three comma-separated or repeated `owner/repo` names. Without parameters, the Trending endpoint renders its default daily-snapshot card.

## How do I generate a SLOC badge for a repository?

```
GET https://api.octocounts.com/badge/:owner/:repo
GET https://api.octocounts.com/badge/:owner/:repo/branch/:branch
GET https://api.octocounts.com/badge/:owner/:repo/tag/:tag
GET https://api.octocounts.com/badge/:owner/:repo/commit/:sha
```

Badge query parameters:

- `type=code`, `lines`, `files`, `comments`, `languages`, `top-language`, or `ratio`
- `lang=Rust` for a single-language code-line badge

## How do I embed a SLOC history chart?

```
GET https://api.octocounts.com/chart/:owner/:repo.svg?theme=light|dark&metric=lines|code
```

Returns an SVG chart of a repository's sampled SLOC history. Query parameters are optional: `theme` is `light` (default) or `dark`, and `metric` is `lines` (default, total lines) or `code` (code lines). The `.svg` suffix is optional but recommended so the URL reads as an image. While the history is sparse, the chart falls back to the latest cached report summary, so it renders for any analyzed repository and fills in as more reports are collected. The response is cached for 5 minutes in the browser and 24 hours at the edge, with stale-while-revalidate.

Embed it in a README like a badge, linking the image back to the live report:

```
[![SLOC History](https://api.octocounts.com/chart/huanglizhuo/OctoCounts.svg)](https://octocounts.com/github/huanglizhuo/OctoCounts)
```

## What shareable web URLs does OctoCounts provide?

```
https://octocounts.com/github/:owner/:repo
https://octocounts.com/github/:owner/:repo/tree/:ref
https://octocounts.com/github/:owner/:repo/commit/:sha
https://octocounts.com/compare?left=...&right=...&leftRef=...&rightRef=...
https://octocounts.com/diff?repo=...&base=...&head=...
```

For repositories whose names end in `.md`, keep the full name in the report URL. For example, the [google-labs-code/design.md report](https://octocounts.com/github/google-labs-code/design.md) serves HTML. Append `?format=md` for its Markdown representation.

## Where are the methodology and AI-readable context documented?

For citation details, cache keys, ignored folders, and counting limitations, see the [OctoCounts methodology](https://octocounts.com/docs/methodology). Agent-readable context is available at [/llms.txt](https://octocounts.com/llms.txt) and [/llms-full.txt](https://octocounts.com/llms-full.txt).

## Frequently Asked Questions

### Do I need an API key or account to use the OctoCounts API?

No. The OctoCounts API requires no GitHub account access, no API token, and no sign-up. It analyzes public github.com repositories only, does not support private repositories, and does not accept source-code uploads.

### How do I analyze a public GitHub repository?

POST `https://api.octocounts.com/api/analyze` with a JSON body containing `repoUrl` and optionally `refName`, `forceRefresh`, `source`, and analysis options. `refName` may be a branch, tag, or commit SHA; if omitted, OctoCounts uses the repository default branch. Without `options`, docs, tests and generated directories are excluded.

### How do I include tests, docs, or generated files in a count?

Send an `options` object with `includeDocs`, `includeTests`, or `includeGenerated` set to `true`; each flag turned on counts that category for the whole repository. Flags you leave out keep the canonical exclusion, and the result is stored as its own saved report, separate from the canonical public report.

### How do I check the status of an analysis job?

Poll `GET https://api.octocounts.com/api/jobs/:jobId`. Jobs return `queued`, `running`, `completed`, or `failed`, and completed jobs include a `reportId` that you pass to the report endpoint.

### What does an OctoCounts report contain?

`GET https://api.octocounts.com/api/reports/:reportId` returns repository metadata, the pinned commit SHA, the tokei version used, the analysis key, the active analysis options, per-language rows, and totals for files, lines, code, comments, and blanks.

### How do I add a SLOC badge to my README?

Request `https://api.octocounts.com/badge/:owner/:repo` with optional `type` parameters (`code`, `lines`, `files`, `comments`, `languages`, `top-language`, or `ratio`) and optional branch, tag, or commit path segments. Wrap the badge URL in a Markdown image that links to the live OctoCounts report page.

### What shareable URLs does OctoCounts provide?

Every analyzed repository gets live web URLs such as `https://octocounts.com/github/:owner/:repo`, plus ref, compare, and diff URLs, so a report can be cited and shared without re-running the analysis.

[Back to OctoCounts](https://octocounts.com/)

## Related OctoCounts pages

- [OctoCounts CLI: count SLOC from a terminal](https://octocounts.com/docs/cli)
- [MCP server for AI coding assistants](https://octocounts.com/docs/mcp-server)
- [GitHub Action: SLOC diff on pull requests](https://octocounts.com/docs/github-action)
- [OctoCounts Methodology](https://octocounts.com/docs/methodology)
- [README badge builder](https://octocounts.com/badges)
- [OctoCounts FAQ](https://octocounts.com/docs/faq)
