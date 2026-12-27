# OctoCounts FAQ

Updated December 26, 2026 · Maintained by [huanglizhuo](https://github.com/huanglizhuo)

OctoCounts is a free source lines of code (SLOC) counter for public GitHub repositories. It shows files, total lines, code lines, comments, blanks, and per-language totals without cloning: the requested branch, tag, or commit SHA is resolved to an exact commit and counted with [blood-tokei](https://github.com/huanglizhuo/blood-tokei), an open-source Rust line counter. No account is required, private repositories are not supported, and results can be exported as plain text, JSON, or a PNG card.

Frequently asked questions about OctoCounts, source lines of code counting, GitHub support, browser extensions, badges, and the API.

## Getting started

### What is OctoCounts?

OctoCounts is a free, open-source source lines of code (SLOC) counter for public GitHub repositories. It shows file counts, total lines, code lines, comment lines, blank lines, and per-language totals without cloning: counts are pinned to an exact commit and computed with blood-tokei, an open-source Rust line counter. It runs in the browser with no account, ships Chrome, Edge, and Firefox extensions, and exports results as plain text, JSON, or a shareable PNG card.

### What is SLOC?

SLOC stands for Source Lines of Code. It is a software metric used to measure the size of a program by counting the lines in its source code. Unlike raw line count, SLOC distinguishes between code lines (actual instructions the compiler or interpreter processes), comment lines (documentation and explanations), and blank lines (whitespace). This breakdown matters because a 10,000-line file that is 40% comments tells a different story than one that is 95% code.

Developers use SLOC to describe source-tree size, compare dependency footprints under matching rules, and track changes between revisions. It does not measure complexity, code quality, productivity, or developer effort. OctoCounts reports SLOC at two levels: per programming language and as aggregate totals across the entire repository. The underlying counter is blood-tokei, an open-source line counter written in Rust that follows tokei 15.0.0's rules and adds languages. See the [methodology](https://octocounts.com/docs/methodology) for details.

### How do I count lines of code in a GitHub repository?

Open octocounts.com, paste a public GitHub repository URL (for example `github.com/torvalds/linux`), optionally pick a branch, tag, or commit SHA, and click Analyze. OctoCounts resolves the ref to one pinned commit, downloads the source archive, runs blood-tokei, and returns a sortable per-language breakdown with aggregate totals without a git clone. Analysis time depends on repository size, upstream access, and queue load. Every analysis gets a shareable report URL that can be shared, cited, or revisited later.

### Is OctoCounts free?

Yes. OctoCounts is completely free to use for public GitHub repositories. There is no account required, no API key, no sign-up, and default analyze limits of 30 requests/minute per IP (burst 20). Both the web app and the browser extensions are free with no premium tier. The backend is open source, written in Rust using the Axum framework, and the frontend is written in React with TypeScript. If you prefer, you can self-host the entire stack; the source code is available on [GitHub](https://github.com/huanglizhuo/OctoCounts).

OctoCounts intentionally analyzes public repositories only and has no advertising. The website uses aggregate analytics, and the Chrome extension offers optional GitHub login; see the privacy policy for data handling.

## Features and integrations

### Does OctoCounts have a browser extension?

Yes. OctoCounts has browser extensions for Chrome, Edge, and Firefox, all named OctoCounts – GitHub SLOC & Code Statistics. They add a compact SLOC card directly to GitHub repository sidebars, appearing automatically on any public repository page and showing the total line count and analysis status. Clicking the card opens the full panel with files, total lines, code lines, comment lines, and blank lines per language — the same breakdown as the web app.

A local cache lets repeat visits to the same repository and ref reuse saved counts, the auto-analyze setting controls whether counts fetch on page load or on demand, and a placement setting controls where the card appears in the sidebar. No GitHub account or API token is required, and the extension source code is publicly available on GitHub.

### What programming languages does OctoCounts support?

OctoCounts uses blood-tokei for language detection, which supports over 200 programming languages and file types, including Rust, Python, JavaScript, TypeScript, Go, Java, C, C++, C#, Ruby, Swift, Kotlin, PHP, Scala, Haskell, Elixir, Erlang, Clojure, F#, Lua, R, Julia, Dart, Perl, Shell, Bash, PowerShell, HTML, CSS, SCSS, SQL, GraphQL, Dockerfile, YAML, JSON, TOML, XML, Markdown, and many more.

Language detection is extension-based, with fallback to shebang lines and content-based detection for ambiguous files. OctoCounts excludes dependency, build, documentation, test and generated directories by default. These rule-based exclusions limit vendored and generated content; files outside those directories still count, so the result is not a claim that every remaining line is human-written.

### Can I export SLOC results?

Yes. OctoCounts supports three export formats, available from the action buttons below the analysis results. Plain text copies a formatted table to your clipboard, showing language name, file count, total lines, code lines, comment lines, and blank lines in a column-aligned layout suitable for pasting into README files, GitHub issues, or documentation. JSON downloads the full structured report, including per-language stats and aggregate totals, formatted for scripts, CI pipelines, or other tools that consume JSON.

PNG downloads a 1200x630 image card showing the language breakdown, suitable for sharing on social media, GitHub READMEs, or portfolio pages. All three formats are generated client-side from the analysis data already loaded in your browser, so no additional server request is needed.

### How do I add a SLOC badge to my README?

Use the [badge builder](https://octocounts.com/badges) to pick a badge type, copy the generated Markdown snippet, and paste it into your README.md. Badges are available for total SLOC, code lines, file count, comment lines, language count, top language, code share, and single-language counts. Each badge renders from the latest cached report for that repository and links back to the live OctoCounts report page, so readers can click through and verify the underlying numbers themselves.

### Can I compare two repositories?

Yes. The /compare page compares any two public GitHub repositories, branches, tags, or commits side by side, showing files, total lines, code lines, comments, blanks, and per-language totals for both sides. The /diff page compares two refs of the same repository, which is useful for seeing how a refactor or dependency bump changed code size. OctoCounts also publishes curated comparison pages such as React vs Vue and Rust vs Go with editorial context.

## Methodology and accuracy

### How does OctoCounts count lines of code?

OctoCounts resolves the requested branch, tag, or commit SHA to one pinned commit, downloads that exact ref's GitHub source archive (a compressed tarball, not a full git clone), extracts it, and counts the source files with blood-tokei. Dependency, build, documentation, test and generated directories such as `.git`, `node_modules`, `target`, `docs`, `tests`, and `generated` are excluded by default so vendored code, tests and docs do not inflate the count; files outside those directories still count. The full counting rules are documented in the [methodology](https://octocounts.com/docs/methodology).

### How is OctoCounts different from GitHub's language bar?

OctoCounts differs from GitHub's language bar by reporting absolute counts instead of percentages. GitHub's language bar shows each language's share of counted bytes, not file counts or lines. Linguist excludes files it identifies as generated, vendored, or documentation by default, subject to repository overrides. See [GitHub Linguist’s counting rules](https://github.com/github-linguist/linguist/blob/main/docs/how-linguist-works.md). OctoCounts reports actual numbers — files, total lines, code lines, comments, blanks, and per-language totals — pinned to a specific commit, with dependency, build, documentation, test and generated directories excluded by default. The result is a count a reviewer can reproduce: same commit, same engine version, same effective counting rules. OctoCounts also gives every analysis a shareable URL with a citation block, while GitHub's bar has no permalink. See the full [GitHub language bar alternative](https://octocounts.com/docs/github-language-bar-alternative) comparison for a worked example (statements verified 2026).

### How is OctoCounts different from running blood-tokei or cloc locally?

OctoCounts downloads a compressed archive instead of doing a full git clone, requires no local installation, caches reports by commit SHA, and provides shareable report URLs, README badges, an API, a CLI, an MCP server, and a GitHub Action. For private repositories or custom analysis, running blood-tokei or cloc locally is still the best option. See [OctoCounts vs cloc and tokei](https://octocounts.com/docs/octocounts-vs-cloc).

### What is a cached report?

A cached report is a stored SLOC result keyed by repository provider, owner, name, commit SHA, engine version, and analysis options. A matching commit, engine version, and effective rules can reuse a saved result without re-downloading or recounting while that result remains cached.

### How much does excluding test directories change a line count?

In a study of 10 repositories dated October 27, 2026, excluding test directories lowered code lines by 0% to 84.3% at the same commit: 0% on Alamofire and gin, 84.3% on express. The baseline had documentation, test and generated directories included, which is not the default scope, and the engine was tokei 14.0.0. [Study and raw reports](https://octocounts.com/research#cross-language-2026-10-27).

### How accurate are OctoCounts reports?

Reports are exact for the downloaded source archive and selected analysis options. They reflect the public archive at one commit, not the full git history or excluded files. Dependency, build, documentation, test and generated directories are excluded by default; a caller can opt a category back in.

## Privacy, API, and project

### Does OctoCounts support private repositories?

No. OctoCounts analyzes public GitHub repositories only. Analysis does not require GitHub account access, does not support private repositories, and does not accept source-code uploads. If you need to count lines of code in a private repository, run blood-tokei locally: install it from github.com/huanglizhuo/blood-tokei, clone your repository, and run bokei in the repository root. blood-tokei is free, open source, and reports code, comment, and blank lines; OctoCounts adds its own report fields and exports.

### Does OctoCounts store my source code?

No. OctoCounts analyzes public repositories and stores only aggregated statistics — file counts and line counts split into code, comment, and blank lines, plus per-language totals — keyed by commit SHA and analysis options. Source files from the downloaded archive are not persisted, no account is required, and there is nothing to upload. See the [privacy policy](https://octocounts.com/privacy) for the full data-handling details.

### Is there an API or CLI?

The OctoCounts API is a public HTTP interface for counting source lines of code in public GitHub repositories without cloning them. Endpoints cover starting a SLOC analysis, fetching cached reports, checking individual analysis jobs, and generating README badges. The web compare and diff URL formats are also documented in the [API docs](https://octocounts.com/docs/api). Beyond the API, OctoCounts ships a [CLI](https://octocounts.com/docs/cli) that runs through Node.js and npm via `npx octocounts`, an [MCP server](https://octocounts.com/docs/mcp-server) so AI assistants can pull SLOC data during conversations, and a [GitHub Action](https://octocounts.com/docs/github-action) that comments size deltas on pull requests. All of it requires no account or sign-up.

### Can I use OctoCounts in CI or GitHub Actions?

Yes. The [OctoCounts GitHub Action](https://octocounts.com/docs/github-action) runs on pull requests and comments how the change affects source lines of code, so reviewers see size deltas next to the diff. The [CLI](https://octocounts.com/docs/cli) (`npx octocounts`) works in any terminal or CI script and outputs JSON that pipelines can consume for reporting or custom checks.

### What happens if a repository is too large?

Very large repositories may exceed the analyzer's archive-size or time limits, in which case the analysis fails with a clear error instead of returning partial numbers. Workarounds: retry later, analyze a smaller branch or tag of the same repository, or run blood-tokei locally where no download limits apply. Earlier successful reports can remain available while cached, but are subject to retention and size limits.

### How do I cite an OctoCounts report?

For a fixed count, cite the saved-report URL containing reportId together with the full commit SHA, measurement date, engine version, and effective counting rules. Export the report JSON or text for durable retention: saved reports remain subject to cache cleanup and replacement. Canonical repository and ref URLs follow live cached reports and can change. Every report page includes a recommended citation block; use ?format=md on a canonical report URL or &format=md on a saved-report URL that already has reportId to retrieve Markdown for the same result.

### Who maintains OctoCounts?

OctoCounts is built and maintained by [huanglizhuo](https://github.com/huanglizhuo), who also wrote the browser extensions and the Rust backend. The project is [open source on GitHub](https://github.com/huanglizhuo/OctoCounts) under the MIT license, accepts issues and pull requests, and documents its counting methodology publicly. For background and contact details see the [About OctoCounts](https://octocounts.com/about) page.
