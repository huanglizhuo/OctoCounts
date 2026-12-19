<p align="center">
  <img src="images/favicon.png" alt="OctoCounts logo" width="64">
</p>

# OctoCounts – GitHub SLOC Counter

> GitHub shows language bars. OctoCounts shows the actual line counts.

[![Available in the Chrome Web Store](https://img.shields.io/chrome-web-store/v/gkgjpjdnaklagijmekoolhcpebmoldbj?label=Chrome%20Web%20Store&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/octocounts-%E2%80%94-github-sloc/gkgjpjdnaklagijmekoolhcpebmoldbj)
[![Available in Microsoft Edge Add-ons](https://img.shields.io/badge/Microsoft%20Edge-Add--ons-0C59A4?logo=microsoftedge&logoColor=white)](https://microsoftedge.microsoft.com/addons/detail/octocounts-%E2%80%93-github-sloc-/ehifednhpbpekkadndaipnngopbhpoim)
[![Available in Firefox Add-ons](https://img.shields.io/amo/v/octocounts-github-sloc?label=Firefox%20Add-ons&logo=firefox&logoColor=white)](https://addons.mozilla.org/en-US/firefox/addon/octocounts-github-sloc/)

[![OctoCounts](https://api.octocounts.com/badge/huanglizhuo/OctoCounts)](https://octocounts.com/github/huanglizhuo/OctoCounts)

GitHub's sidebar shows language percentages, but misses actual file and line counts. OctoCounts adds this missing SLOC (Source Lines of Code) view to public repos without cloning.

Install the extension for stats directly on GitHub, or use the web app for public GitHub repositories. It downloads the repo archive, runs [tokei](https://github.com/XAMPPRocky/tokei), and caches the results without downloading Git history.

## Use OctoCounts

| Surface | Use it for |
|---|---|
| [Web app](https://octocounts.com/) | Analyze public GitHub repositories and share a live report or a fixed saved result. |
| [Browser extension](extension/README.md) | Show SLOC directly inside GitHub's repository sidebar in Chrome, Edge, or Firefox. |
| [Public stats](https://octocounts.com/stats) | See aggregate report totals, largest repos, language coverage, and source breakdown. |
| [Language leaderboards](https://octocounts.com/languages) | See the largest public GitHub repositories grouped by primary programming language. |
| [GitHub Action](action/README.md) | Comment SLOC changes on pull requests. Guide: [octocounts.com/docs/github-action](https://octocounts.com/docs/github-action). |
| [CLI](cli/README.md) | Run `npx octocounts https://github.com/owner/repo --json`. Guide: [octocounts.com/docs/cli](https://octocounts.com/docs/cli). |
| [MCP server](mcp/README.md) | Give agents and developer assistants access to SLOC reports. Guide: [octocounts.com/docs/mcp-server](https://octocounts.com/docs/mcp-server). |
| [README badges](#badges) | Add a live SLOC badge that links to the repository report page. |
| [Research](https://octocounts.com/research) | Original research: a 10-repository study of how test/doc/generated-file filtering affects SLOC counts. |

## Preview

<p align="center">
  <img src="images/preview.png" alt="OctoCounts extension preview">
</p>

## Why?

Sometimes you just want to know whether a repo is 2k lines, 200k lines, or a weekend-devouring monolith. GitHub already has the repo, the language stats, and the sidebar. OctoCounts fills in the missing numbers.

## What it does

- Adds a browser extension card to GitHub repo pages with files, total lines, code, comments, blanks, and language count
- Provides a web app where you can paste any public GitHub repo URL
- Resolves any branch, tag, or commit SHA — pins results to an exact commit so the cache is actually meaningful
- Downloads the GitHub archive tarball instead of cloning, without Git history
- Counts files, lines, code, comments, and blanks per language via tokei
- Caches reports by repository, commit, tokei version, and analysis options — matching runs can reuse saved results
- Queues analysis jobs so concurrent requests don't bring the server to its knees
- Exports reports as plain text, JSON, or a shareable PNG card

Live repository links follow the latest cached public report. Fixed result links bind a saved report and commit, but saved records are subject to cache retention and may expire or be replaced; export JSON or text for long-term archival.

## Counting scope

Every OctoCounts surface — the web app, badges, the browser extension, the CLI, the MCP server, the GitHub Action, and the indexed public report pages — counts under one **default scope**: documentation, test, and generated files are **excluded** from the code count.

The exclusion is directory-based. Alongside the always-ignored build/VCS directories (`node_modules`, `target`, `dist`, `build`, `vendor`, …), the default scope drops these directories wherever they appear in the tree:

| Excluded | Directories |
|---|---|
| Docs | `doc`, `docs`, `documentation` |
| Tests | `test`, `tests`, `__tests__`, `fixtures` |
| Generated | `gen`, `generated`, `.generated` |

Know the boundaries of the rule:

- **It is a scope, not a purity claim.** Files that happen to live outside those directories still count — a root `README.md`, JSON lockfiles, and Rust `#[cfg(test)]` modules inline in source files are all included.
- **Opt back in explicitly.** The web app's analysis options (and the API's `includeDocs` / `includeTests` / `includeGenerated` toggles) count the whole repository when enabled; such runs produce a different measurement of the same repo and are pinned as their own saved results.
- **Reports state their scope.** Every report page names its counting scope next to the headline numbers, and the counting-policy section spells out the full effective rules for that specific run.

A 10-repository study of how this filtering moves SLOC counts is on the [research page](https://octocounts.com/research).

## Stack

| Layer | Tech |
|---|---|
| Backend | Rust · Axum · Tokio · SQLx · Postgres · tokei |
| Frontend | React · TypeScript · Vite · TanStack Query |
| Infra | Cloudflare Pages (Pages Functions SSR) · GHCR image + sloc-infra dual VPS (VPS-A/VPS-B) + Cloudflare Tunnel · Postgres on VPS-B (nightly backups to VPS-A) · Docker Compose (local dev only) |

## Badges

Drop a live SLOC badge into any README:

```markdown
<!-- Default branch — full SLOC summary -->
[![SLOC](https://api.octocounts.com/badge/:owner/:repo)](https://octocounts.com/github/:owner/:repo)

<!-- Specific branch -->
[![SLOC](https://api.octocounts.com/badge/:owner/:repo/branch/:branch)](https://octocounts.com/github/:owner/:repo/tree/:branch)

<!-- Specific tag (pinned to that tag) -->
[![SLOC](https://api.octocounts.com/badge/:owner/:repo/tag/:tag)](https://octocounts.com/github/:owner/:repo/tree/:tag)

<!-- Specific commit SHA (pinned to that commit) -->
[![SLOC](https://api.octocounts.com/badge/:owner/:repo/commit/:sha)](https://octocounts.com/github/:owner/:repo/commit/:sha)
```

Add `?lang=<language>` to any of the above to get a per-language badge instead:

```markdown
<!-- Lines of code for a single language -->
[![Rust](https://api.octocounts.com/badge/:owner/:repo?lang=rust)](https://octocounts.com/github/:owner/:repo)
[![Rust](https://api.octocounts.com/badge/:owner/:repo/branch/:branch?lang=rust)](https://octocounts.com/github/:owner/:repo/tree/:branch)
```

Language names are case-insensitive (`rust`, `Rust`, and `RUST` all work). Add `?type=<metric>` to switch the badge metric (`code`, `lines`, `files`, `comments`, `languages`, `top-language`, or `ratio`). If a language is not found in the report the badge shows `—`. While a fresh analysis is running the badge shows `···` — most badge CDNs will retry automatically.

You can also embed a SLOC History SVG chart directly in a README:

```markdown
[![SLOC History](https://api.octocounts.com/chart/:owner/:repo.svg)](https://octocounts.com/github/:owner/:repo)
[![SLOC History (dark, code lines)](https://api.octocounts.com/chart/:owner/:repo.svg?theme=dark&metric=code)](https://octocounts.com/github/:owner/:repo)
```

| Cache behaviour | Header |
|---|---|
| Default branch / branch | `max-age=300, s-maxage=86400, stale-while-revalidate=3600` |
| Tag / commit | `max-age=300, s-maxage=604800` |

## API

```
POST /api/analyze          { "repoUrl": "...", "refName": "main" }
GET  /api/jobs/:id
GET  /api/reports/:id
GET  /api/stats

GET  /badge/:owner/:repo
GET  /badge/:owner/:repo/branch/:branch
GET  /badge/:owner/:repo/tag/:tag
GET  /badge/:owner/:repo/commit/:sha
GET  /chart/:owner/:repo.svg?theme=light|dark&metric=lines|code
```

All badge routes accept an optional `?lang=<language>` query parameter (per-language shields.io-style badge) or `?type=<metric>` (`code`, `lines`, `files`, `comments`, `languages`, `top-language`, `ratio`). `/chart/:owner/:repo.svg` returns an embeddable SLOC history SVG (`theme` defaults to `light`, `metric` to `lines`).


## Running it

See **[how-to-run-and-deploy.md](docs/how-to-run-and-deploy.md)** for local development setup, host-native instructions, GitHub token configuration, and production deployment.

## Growth report inventory

Popular public repositories are listed in [`data/popular-repos.txt`](data/popular-repos.txt). The scheduled workflow [`seed-popular-repos.yml`](.github/workflows/seed-popular-repos.yml) refreshes that curated inventory weekly.

[`refresh-github-trending.yml`](.github/workflows/refresh-github-trending.yml) discovers GitHub's daily Trending repositories, validates and publishes the current snapshot to `/trending`, and pre-generates their stable `/github/:owner/:repo` SLOC reports. Trending provenance stays separate from `/popular`, which ranks repositories by GitHub stars at each repository's last analysis; no date-stamped archive pages are generated.

## License

Source code is licensed under [MIT](LICENSE). Public statistics and research datasets — including `/research`, `/stats`, `/docs/largest-codebases`, and public report summaries — are released under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
