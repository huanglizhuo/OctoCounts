# About OctoCounts

Updated December 26, 2026 · Maintained by [huanglizhuo](https://github.com/huanglizhuo)

OctoCounts is a free source lines of code (SLOC) counter for public GitHub repositories. It shows files, total lines, code, comments, blanks, and per-language totals without cloning.

## Why I built this

I kept wanting to know how big a repository actually was before depending on it, forking it, or spending an afternoon reading it — and GitHub's language bar never answered that; it shows percentages, not files or lines. Cloning a repo just to run tokei locally worked, but I was doing it often enough, especially for repos with a long git history, that it got old.

So I built OctoCounts to skip the clone: paste a GitHub URL, get the real numbers. I still use it myself, mostly to size up a dependency before adopting it, or to settle "how big is this thing, really" with an actual count instead of a guess.

## What OctoCounts does

GitHub shows language percentages in the repository sidebar, but it does not show actual file counts or line counts. OctoCounts fills that gap by:

- Downloading a source archive for a pinned commit instead of cloning full git history.
- Counting every source file with [blood-tokei](https://github.com/huanglizhuo/blood-tokei).
- Reporting files, total lines, code lines, comment lines, blank lines, and per-language totals.
- Caching reports by commit SHA, engine version, and options so matching requests can reuse a saved result while it remains cached.
- Offering shareable report URLs, README badges, PNG cards, JSON export, an API, a CLI, a GitHub Action, an MCP server, and browser extensions.

## Open source

OctoCounts is open source under the MIT license. The source code, issue tracker, and contribution guidelines live on GitHub:

[github.com/huanglizhuo/OctoCounts](https://github.com/huanglizhuo/OctoCounts)

## Data licensing

OctoCounts public statistics and research datasets—including data from [/research](https://octocounts.com/research), [/stats](https://octocounts.com/stats), [/docs/largest-codebases](https://octocounts.com/docs/largest-codebases), and public report summaries—are released under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Source code remains licensed under MIT.

## Editorial & Correction Policy

OctoCounts publishes counting rules, tool comparisons, and dated research datasets with an explicit audit trail:

- **Counting rules and engine versions.** Documentation states the pinned engine version and the effective directory-exclusion policy. When an engine upgrade or rule change alters counts, the [methodology page](https://octocounts.com/docs/methodology) records the change and its date.
- **Research datasets.** Archived studies on [/research](https://octocounts.com/research) and [/docs/largest-codebases](https://octocounts.com/docs/largest-codebases) remain pinned to their recorded commit SHAs, engine versions, and collection dates. New measurements are added as separate dated archives rather than silently overwriting historical rows.
- **Tool comparisons.** Descriptions of third-party tools (such as `tokei`, `cloc`, and `scc`) rely on upstream documentation and verifiable technical traits rather than unmeasured speed rankings or subjective claims.
- **Corrections.** To report a factual error, outdated command, or counting discrepancy, open an issue on [GitHub Issues](https://github.com/huanglizhuo/OctoCounts/issues) with the page URL, repository commit SHA, and reproduction details. Confirmed fixes update both the HTML page and its Markdown twin alongside the page's visible update date and JSON-LD `dateModified`.

## Maintainer

I'm [huanglizhuo](https://github.com/huanglizhuo), the independent software developer who built and maintains OctoCounts—covering the Rust counting backend, Cloudflare Workers edge rendering, TypeScript frontend, browser extensions, CLI, GitHub Action, MCP server, documentation, and archived measurement datasets. I also built [EchoPod](https://echopod.clothpath.com/), an app for learning languages with podcasts. All product source code, issue triage, and documentation edits are tracked publicly in the [OctoCounts repository](https://github.com/huanglizhuo/OctoCounts). You can also find me on [X (Twitter)](https://x.com/huang4fun).

## Contact

For bug reports, feature requests, or questions, please open an issue on [GitHub Issues](https://github.com/huanglizhuo/OctoCounts/issues). The [contact page](https://octocounts.com/contact) lists what to include so a report can be acted on quickly.

## Related pages

- [GitHub SLOC counter guide](https://octocounts.com/docs/github-sloc-counter)
- [Counting methodology](https://octocounts.com/docs/methodology)
- [API docs](https://octocounts.com/docs/api)
- [MCP server for AI coding assistants](https://octocounts.com/docs/mcp-server)
- [FAQ](https://octocounts.com/docs/faq)
- [Privacy](https://octocounts.com/privacy)
