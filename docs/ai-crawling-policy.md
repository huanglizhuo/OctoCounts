# OctoCounts crawler & AI-access policy (SG-08)

- Updated: 2026-12-09. Opened `ai-train=yes` across all major AI crawlers (ClaudeBot, Google-Extended, Applebot-Extended, Bytespider, default `*`) to maximize GEO parametric brand visibility alongside RAG search retrieval.
- Created: 2026-09-08. Verified against provider documentation listed below on
  the same date; re-verify before changing any rule.
- This document describes repository configuration. Production behavior also
  depends on the Cloudflare zone in front of octocounts.com (WAF, cache rules,
  managed robots transforms) — see §5.

## 1. Crawler matrix

| Crawler (UA token) | Operator | Purpose per provider docs | robots.txt rule | What we actually serve |
|---|---|---|---|---|
| Googlebot, Bingbot, and other search engine crawlers | Search engines | Search indexing | `User-agent: *` Allow | HTML, identical to browser responses. |
| OAI-SearchBot | OpenAI | Search/indexing for ChatGPT search results | Allow | HTML |
| ChatGPT-User | OpenAI | Fetches pages a user asks ChatGPT about | Allow | HTML |
| GPTBot | OpenAI | **Training** corpus crawl | Allow (`ai-train=yes` signal) | HTML. Training permission is a separate decision from search visibility — governed by this row, not by OAI-SearchBot's. |
| PerplexityBot / Perplexity-User | Perplexity | Search indexing / user-initiated fetch | Allow | HTML |
| ClaudeBot | Anthropic | Collects content that may contribute to model training | Allow (`ai-train=yes` signal) | HTML |
| Claude-SearchBot | Anthropic | Search indexing | Allow | HTML |
| Claude-User | Anthropic | User-initiated fetch | Allow | HTML |
| Google-Extended | Google | Gemini grounding & training (does not control Google Search indexing) | Allow | HTML |
| CCBot | Common Crawl | Open corpus building (training pipelines downstream) | Allow | HTML |
| Bytespider | ByteDance | Training corpus crawl (TikTok/Douyin AI) | Allow | HTML |
| Applebot | Apple | Apple Intelligence / Siri grounding | Allow | HTML |
| Applebot-Extended | Apple | Content-use control, not a separate search crawler | Allow (`ai-train=yes` signal) | HTML |
| Meta-ExternalAgent | Meta | Meta AI surfaces & assistants | Allow (`ai-train=yes` signal) | HTML |
| Amazonbot | Amazon | Alexa and Amazon AI surfaces | Allow (`ai-train=yes` signal) | HTML |
| DuckAssistBot | DuckDuckGo | DuckDuckGo AI Assist answers | Allow (`ai-train=yes` signal) | HTML |

Key distinction this matrix exists to keep straight (SG-08 finding): **GPTBot
is a training crawler. Allowing or blocking it does not change ChatGPT's
ability to see or cite OctoCounts in search — that is OAI-SearchBot and
ChatGPT-User.** The earlier robots.txt comment conflated the two.

Crawl permission (`Allow`) and permitted content uses (`Content-Signal`) are
separate. As of 2026-12-09, the default signal is `search=yes,ai-input=yes,ai-train=yes`
across all major AI crawlers (OpenAI, Anthropic, Google, Apple, ByteDance) so
public CC BY 4.0-licensed SLOC data (source code MIT) is eligible for both live RAG search citation and
parametric model memory. Content Signals are not standard robots exclusion rules;
provider enforcement and Cloudflare-managed rules must be checked separately.
The legacy `anthropic-ai` token is retained for compatibility; the three
current documented Anthropic tokens are listed individually above.

## 2. Format negotiation

- Canonical format is standard HTML; the complete answer on every report,
  comparison, docs, stats, and trending page is readable without JavaScript
  (server-rendered bodies), so HTML alone is sufficient for any client.
- Explicit markdown twins exist for every SSR page: append `.md` or add
  `?format=md`. These are cacheable, distinct URLs.
- Canonical URLs return HTML to clients that accept HTML. As of 2026-10-18, the
  UA-derived switch and `AI_MARKDOWN_UA` setting have been removed: search
  crawlers must not receive the explicit Markdown twins' `noindex` header
  on the canonical URL. Explicit `.md` / `?format=md` responses retain
  `X-Robots-Tag: noindex, follow` to avoid duplicate indexed URLs.
- Clients that explicitly send `Accept: text/markdown` receive the same
  Markdown twin on its corresponding route. HTML responses carrying a Markdown
  alternate advertise it in an HTTP `Link` header, and both representations
  send `Vary: Accept` so caches cannot mix negotiated variants.

## 3. What we do not claim

- A simulated UA request here proves what our function returns, not that a
  real provider crawler was allowed through the CDN/WAF (see §5).
- llms.txt/llms-full.txt are courtesy summaries, not prerequisites for being
  cited; robots.txt/llms "Last-Updated" dates reflect real content changes
  (see `frontend/content/content-manifest.json`).

## 4. Format equivalence (tested)

`frontend/tests/seo.test.mjs` asserts the HTML body, the client view model,
and the markdown twin of report and comparison pages carry identical repo
names, numbers, dates, commits, and FAQ answers, and that interleaved
requests return HTML on canonical URLs for every user agent, while explicit
Markdown URLs remain available with the same facts and fixed citations.

## 5. Production verification still required (cannot be done from the repo)

- [ ] From a clean connection (no cookies), fetch `https://octocounts.com/`
      with each crawler UA above and confirm the zone does not answer 403, a
      challenge page, or a cached wrong-format variant.
- [ ] Cross-check at least one provider's crawl logs or debug endpoint
      (e.g. Bing URL Inspection, OpenAI's docs on verifying OAI-SearchBot
      IPs) to confirm real crawler reachability.
- [ ] Inspect the Cloudflare zone cache rules to confirm the documented
      URL-only cache key assumption still holds before changing format logic.

References (checked 2026-09-08): OpenAI crawler documentation
(openai.com/bots: GPTBot training-only, OAI-SearchBot search,
ChatGPT-User user-initiated), Google "AI features and your website",
Cloudflare cache-key documentation.


## API host index boundary (2026-11-24)

`api.octocounts.com` serves JSON, SVG badges and PNG share images. None of
those URLs is a landing page, so the boundary is stated on every response
(`backend/src/index_policy.rs`):

- `/api/*` reads, `/badge/*`, `/og/*` and `/internal/*` answer
  `X-Robots-Tag: noindex` on success. Failure responses carry no directive,
  so an outage cannot deindex anything.
- `/api/seo/report` names its HTML page through a canonical `Link` header.
  A report below the indexable file floor has no HTML page and a ref-scoped
  lookup has no single canonical page; both answer `noindex` instead.
- A saved report's JSON (`/api/reports/:id`) is left index-neutral: Dataset
  markup names it as its download.
- `https://api.octocounts.com/robots.txt` allows crawling and excludes only
  writes and per-request job state (`/api/analyze`, `/api/jobs/`,
  `/api/auth/`, `/internal/`). Crawling stays open because robots.txt can
  never see a `noindex` on a URL it blocks.

The Cloudflare cache rule (`sloc-infra`) already caches these routes by
path prefix; after deploying the backend, purge the `octo-api` cache tag so
cached responses pick up the new headers.

## Independent Chinese pages

The Chinese homepage is `/zh`; `/?lng=zh` permanently redirects there. The
12 Chinese guides are `/zh/docs/github-sloc-counter`, `/zh/docs/methodology`,
`/zh/docs/faq`, `/zh/docs/cli`, `/zh/docs/mcp-server`, `/zh/docs/github-action`,
`/zh/docs/best-sloc-counter-tools`, `/zh/docs/github-token-counter`,
`/zh/docs/codebase-cost-estimator`, `/zh/docs/largest-codebases`, `/zh/docs/api`,
and `/zh/docs/tokei-vs-cloc-vs-scc`. These 13 Chinese pages have
self-referencing canonicals and reciprocal `en`, `zh-Hans`, and `x-default` HTML
links to their English counterparts. Browser language preferences do not change
the homepage language selected by its URL. The sitemap lists both languages.
Chinese guide Markdown twins are explicit `.md` / `?format=md` representations
with `noindex, follow`, just like English. Only translated pages are listed as
language alternates; there is no fallback from a missing Chinese page to an
indexable English shell.


## Provider role verification (2026-10-25)

Anthropic's [crawler documentation](https://support.anthropic.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler)
separates ClaudeBot (potential training data), Claude-SearchBot (search), and
Claude-User (user-requested retrieval). These are separate access controls.
Cloudflare's [managed robots documentation](https://developers.cloudflare.com/bots/additional-configurations/managed-robots-txt/)
explains that managed rules can be prepended to repository robots content.
This source check verifies role descriptions, not production crawler access.
