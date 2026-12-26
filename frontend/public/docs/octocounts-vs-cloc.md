# OctoCounts vs cloc

Updated December 26, 2026 · Maintained by [huanglizhuo](https://github.com/huanglizhuo)

OctoCounts is a free web service for counting source lines of code in public GitHub repositories, while [cloc](https://github.com/AlDanial/cloc), [tokei](https://github.com/XAMPPRocky/tokei), and [scc](https://github.com/boyter/scc) are command-line tools that count local checkouts, including private code. OctoCounts runs blood-tokei, a rewrite that follows tokei 15.0.0's rules, on a downloaded source archive, pins the report to a commit SHA, and adds caching, shareable report URLs, README badges, and an API — no installation required.

OctoCounts is not a replacement for every SLOC workflow. This page explains how it differs from popular local line counters so you can choose the right tool for the job.

## Quick comparison

| Tool | Type | Best for | Install required | Private repos | Shareable URL / badge |
|---|---|---|---|---|---|
| **OctoCounts** | Web app + extensions + API | Quick public-repo reports, README badges, comparisons, sharing | No | No | Yes |
| [cloc](https://github.com/AlDanial/cloc) | Command-line (Perl) | Local analysis, CI scripts, language coverage | Yes | Yes | No |
| [tokei](https://github.com/XAMPPRocky/tokei) | Command-line (Rust) | Fast local counting, large repositories | Yes | Yes | No |
| [scc](https://github.com/boyter/scc) | Command-line (Go) | Local counting with complexity estimates and duplicate-file filtering | Yes | Yes | No |

## OctoCounts

**OctoCounts is a free SLOC counter for public GitHub repositories.** You paste a GitHub URL, optionally pick a branch, tag, or commit SHA, and OctoCounts downloads the source archive, runs blood-tokei, and returns a cached, shareable report.

- **No install:** works in a browser.
- **Archive download:** no full git clone, so it is fast for a quick check.
- **Commit pinning:** reports are tied to a specific commit SHA, making them reproducible and citable.
- **Sharing:** shareable report URLs, README badges, PNG cards, JSON export, and an API.
- **Integrations:** browser extensions, CLI, GitHub Action, and MCP server.
- **Limitation:** public GitHub repositories only.

## cloc

[cloc](https://github.com/AlDanial/cloc) is a mature command-line tool written in Perl. It counts blank, comment, and code lines across hundreds of languages and supports CI pipelines, CSV/JSON/Markdown output, and tree diffing.

- **Best for:** local files, directories, archives, and CI scripts; the source distribution uses Perl, while the Windows executable is standalone.
- **Strengths:** broad language coverage, two decades of released fixes, built-in `--diff` mode, easy to run in CI.
- **Trade-off:** the input must be available locally as files, a directory, or an archive; share the output yourself.

## tokei

[tokei](https://github.com/XAMPPRocky/tokei) is a compiled Rust line counter with parallel file traversal. OctoCounts counts with blood-tokei, a rewrite that follows tokei 15.0.0's rules and adds languages, so a local tokei run is close but can differ.

- **Best for:** fast local counting, especially on large repositories.
- **Strengths:** Rust performance, clean output, 200+ languages.
- **Trade-off:** requires local source files and an installed binary; a Rust toolchain is only needed when building from source.

## scc

[scc](https://github.com/boyter/scc) is a Go-based line counter that adds complexity estimates, duplicate-file filtering, and COCOMO estimates on top of basic counts.

- **Best for:** local analysis where you also want complexity or duplicate-file filtering.
- **Strengths:** very fast, additional metrics beyond raw line counts.
- **Trade-off:** additional metrics may not match OctoCounts or tokei figures exactly.

## Is there a cloc alternative that needs no install and no clone?

For public GitHub repositories, OctoCounts is that alternative — it produces cloc-style code/comment/blank breakdowns from a URL. If you already think in cloc commands, the habits map directly:

| cloc habit | OctoCounts equivalent |
|---|---|
| `cloc .` in a checkout | Paste the repository URL into the [web app](https://octocounts.com/) — no checkout step at all |
| `cloc --exclude-dir=node_modules` | Dependency, build, documentation, test and generated folders (`node_modules`, `target`, `dist`, `docs`, `tests`, `generated`, …) are excluded by default; custom ignores are part of the analysis options |
| `cloc --include-lang=Rust` | The per-language table is always shown; [badges](https://octocounts.com/badges) take `?lang=Rust` for a single-language count |
| `cloc --json` | Export a report as JSON, or fetch it via the [API](https://octocounts.com/docs/api) |
| `cloc --vcs=git` | Counts the source archive after filtering; this is not a Git-tracked-files mode |
| Pasting cloc output into a PR or issue | Every report has a stable URL, a PNG card, and a copyable citation — the [methodology page](https://octocounts.com/docs/methodology) shows the citation format |

What cloc still does better: private repositories, offline environments, `--diff` between two local trees, and its language database. For other tool-to-tool trade-offs, see the dedicated [tokei vs cloc vs scc comparison](https://octocounts.com/docs/tokei-vs-cloc-vs-scc).

## Which one should I use?

| Scenario | Recommended tool |
|---|---|
| Quick public-repo size check in a browser | OctoCounts |
| README badge that updates from a live report | OctoCounts |
| Comparing two public repositories side by side | OctoCounts /compare |
| Private repository or sensitive code | tokei, cloc, or scc locally |
| CI pipeline with custom rules | tokei, cloc, or scc |
| Need complexity estimates or duplicate-file filtering | scc |
| Coverage for unusual languages | cloc |
| Local counting on large codebases | tokei or scc |

**Bottom line:** OctoCounts is the right choice when you want a fast, shareable, no-install SLOC report for a public GitHub repository. For private code, offline environments, or highly customized analysis, run tokei, cloc, or scc locally.

## Frequently Asked Questions

### What is the difference between OctoCounts and cloc?

cloc is a local command-line tool written in Perl. OctoCounts is a web service that runs blood-tokei on GitHub archives and adds caching, badges, shareable URLs, an API, a CLI, and browser extensions.

### What is the difference between OctoCounts and tokei?

tokei is a fast Rust-based command-line line counter. OctoCounts uses blood-tokei, a rewrite that follows its 15.0.0 rules and adds languages. OctoCounts wraps that engine with a web app, archive downloads, commit pinning, caching, and integrations.

### What is the difference between OctoCounts and scc?

scc is a Go-based command-line tool that adds complexity estimates and duplicate-file filtering. OctoCounts focuses on fast, shareable, no-install SLOC reports for public GitHub repositories.

### When should I use OctoCounts instead of a local tool?

Use OctoCounts when you want a quick, shareable report without installing anything, when you need a README badge, or when you want to compare repositories in a browser. Use cloc, tokei, or scc locally for private repositories or custom analysis.

## Related reading

- [tokei vs cloc vs scc: the three open-source counters compared](https://octocounts.com/docs/tokei-vs-cloc-vs-scc)
- [Best SLOC counter tools compared (including sloccount and GitHub's language bar)](https://octocounts.com/docs/best-sloc-counter-tools)
- [GitHub SLOC counter guide](https://octocounts.com/docs/github-sloc-counter)
- [OctoCounts counting methodology](https://octocounts.com/docs/methodology)
- [OctoCounts API docs](https://octocounts.com/docs/api)
- [OctoCounts FAQ](https://octocounts.com/docs/faq)
