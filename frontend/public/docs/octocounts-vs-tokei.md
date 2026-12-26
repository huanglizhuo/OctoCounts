# OctoCounts vs tokei

Updated December 26, 2026 · Maintained by [huanglizhuo](https://github.com/huanglizhuo)

tokei is an open-source line counter written in Rust, distributed as a command-line tool from [github.com/XAMPPRocky/tokei](https://github.com/XAMPPRocky/tokei) — it counts files, code, comment, and blank lines per language on whatever checkout you point it at. [OctoCounts](https://octocounts.com/) is a web app that counts public GitHub repositories server-side with [blood-tokei](https://github.com/huanglizhuo/blood-tokei), a rewrite that follows tokei 15.0.0's rules and adds languages: paste a URL, get a report pinned to an exact commit SHA. There is no official tokei web UI, so the choice is mostly between two workflows: install the CLI when the code is on your machine, use the web app when the code is on GitHub and the result needs to be shared.

The engines are closely related — OctoCounts runs blood-tokei, which follows tokei's rules. The comparison below is about workflow: where the code lives, how the result is pinned, and what you can do with the numbers afterward.

This page answers whether to use the tokei CLI or OctoCounts. For the steps to get an online count, see [tokei online](https://octocounts.com/docs/tokei-online).

## Quick comparison

| | tokei (CLI) | OctoCounts (web) |
|---|---|---|
| What it is | Command-line tool (Rust) | Web app + extensions + API, running blood-tokei server-side |
| Install | `cargo install tokei`, brew, or a release binary | None — paste a URL |
| Input | Any directory on your machine | Public github.com repositories, any branch/tag/commit |
| Private code | Yes | No |
| Commit pinning | Whatever checkout you run it on | Every report pinned to an exact commit SHA |
| Output | Terminal table (text/JSON formats) | Linkable report page, PNG card, text/JSON export |
| Sharing | Copy-paste yourself | Stable URL, [README badges](https://octocounts.com/badges), [API](https://octocounts.com/docs/api) |
| Caching | None — each run recounts | Cached by commit + engine version + options |

## The web side: what OctoCounts adds around tokei

OctoCounts takes a public GitHub repository URL, resolves the requested branch, tag, or commit, downloads that revision's compressed source archive (not the full git history), and runs blood-tokei on it. The report you get back states the commit SHA and the exact engine version used, breaks out files, total lines, code, comments, and blanks per language, and lives at a stable URL you can paste into a pull request, README, or issue.

- **No install and no clone:** the archive download happens server-side; your disk never touches the repository.
- **Commit-pinned citations:** use the saved-report link and export the JSON to retain a particular analysis; live repository and ref URLs can change, and saved reports remain subject to retention.
- **Reproducibility:** results are cached by repository, commit SHA, engine version, and effective counting rules. Matching retained entries can be reused; cache expiry or changed rules require another analysis.
- **Integrations:** browser extensions for Chrome, Edge, and Firefox show a SLOC card in the GitHub sidebar; a CLI, GitHub Action, and MCP server cover automated use.
- **Limitation:** public GitHub repositories only — no private repositories, no other forges, no source uploads.

## The CLI side: what tokei does on its own

[tokei](https://github.com/XAMPPRocky/tokei) is the counter whose rules OctoCounts' engine follows. It is written in Rust, recognizes hundreds of languages, and reports files, code, comment, and blank lines grouped by language. Installed with `cargo install tokei`, a system package manager, or a prebuilt release binary, it runs against any directory — a git checkout, an extracted source archive, or a folder with no version control at all.

- **Private and local code:** the only path of the two for closed-source projects, local-only experiments, and non-GitHub forges.
- **Works offline:** once installed, counting needs no network at all.
- **Counts the working tree as it is:** uncommitted edits are counted immediately, with no commit required first.
- **Scriptable:** fits directly into shell pipelines and CI jobs on your own runners.
- **Trade-off:** you own the plumbing — getting from "terminal table" to a shared, dated, reproducible citation is manual work.

## Do the numbers match?

Matching counts require the same actual source tree, engine version, and effective counting rules, including extraction exclusions and repository attributes. A local checkout at the same commit may differ from an archive: export-ignore can omit paths and export-subst can change file contents. Record the full commit SHA, engine version, options, effective policy, and measurement date; retain the exported JSON and a saved-report link while available. Older reports may lack a complete policy. The filtering pilot measures option effects, not local-versus-server parity. See [Git archive attribute semantics](https://git-scm.com/docs/git-archive).

## Which one should I use?

| Scenario | Reach for |
|---|---|
| Check a public repo's size from someone else's machine or a locked-down laptop | OctoCounts |
| Link a count in a PR or issue so others can verify it later | OctoCounts (commit-pinned URL) |
| Cite a codebase size in a paper or report with engine and version named | OctoCounts (report carries engine version + SHA) |
| Live badge in a README that follows the cached report | OctoCounts [badges](https://octocounts.com/badges) |
| Count private or closed-source code | tokei CLI |
| Count a working tree mid-edit, before any commit exists | tokei CLI |
| Air-gapped or offline environment | tokei CLI |
| Step in a pipeline on your own CI runners | tokei CLI (or the OctoCounts [API](https://octocounts.com/docs/api)/[GitHub Action](https://octocounts.com/docs/faq) for public repos) |
| Code hosted outside github.com | tokei CLI |

**Bottom line:** the code's location decides. On GitHub and public → OctoCounts gives you counts under tokei 15.0.0's rules, plus its added languages, with sharing, pinning, and badges for free; on your machine, private, or mid-edit → install the CLI. You can count locally during development and use an OctoCounts report when you need a public link.

## Frequently Asked Questions

### Is there an official tokei web UI?

No. tokei is distributed as a command-line tool from [github.com/XAMPPRocky/tokei](https://github.com/XAMPPRocky/tokei), and its repository ships no official web service. OctoCounts is an independent web app that counts server-side with blood-tokei, a rewrite of tokei: paste a public GitHub repository URL and the web app downloads the source archive, runs blood-tokei, and publishes the result as a shareable report. The CLI remains the tool of record for local code.

### Do OctoCounts and local tokei produce the same numbers?

Matching counts require the same actual source tree, engine version, and effective counting rules, including extraction exclusions and repository attributes. A local checkout at the same commit may differ from an archive: export-ignore can omit paths and export-subst can change file contents. Record the full commit SHA, engine version, options, effective policy, and measurement date; retain the exported JSON and a saved-report link while available. Older reports may lack a complete policy. The filtering pilot measures option effects, not local-versus-server parity. See [Git archive attribute semantics](https://git-scm.com/docs/git-archive).

### Which engine version does OctoCounts run?

Production currently runs blood-tokei (bokei 0.1.0), a rewrite that follows tokei 15.0.0's rules and adds languages, and every report displays the exact engine version that produced its numbers next to the commit SHA. Because the version is pinned per report, an old report keeps describing the version that actually counted it, and a citation from OctoCounts names both the commit and the engine version without extra work.

### When is the tokei CLI the only option?

Four cases belong to the CLI: code that is private or not hosted on GitHub (OctoCounts analyzes public GitHub repositories only), machines without reliable network access, counting a working tree mid-edit before anything is committed, and scripted pipelines that must run on your own infrastructure. OctoCounts covers the public-GitHub, share-the-result side of that split.

### Does OctoCounts replace tokei?

No — it covers one workflow with a tokei-compatible engine. OctoCounts downloads a public GitHub repository's archive, runs blood-tokei, and adds commit pinning, caching, shareable URLs, badges, JSON/text/PNG export, an API, and browser extensions. tokei itself is unchanged: install it with `cargo install tokei` or a package manager and count anything on your machine, private code included.

## Related reading

- [OctoCounts vs scc](https://octocounts.com/docs/octocounts-vs-scc)
- [OctoCounts vs cloc](https://octocounts.com/docs/octocounts-vs-cloc)
- [tokei online: run tokei on GitHub repositories](https://octocounts.com/docs/tokei-online)
- [GitHub repo size checker](https://octocounts.com/docs/github-repository-size-checker)
- [OctoCounts counting methodology](https://octocounts.com/docs/methodology)
- [Best SLOC counter tools compared](https://octocounts.com/docs/best-sloc-counter-tools)
