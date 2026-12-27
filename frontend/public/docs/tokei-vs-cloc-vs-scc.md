# tokei vs cloc vs scc: which line counter?

Updated December 26, 2026 · Maintained by [huanglizhuo](https://github.com/huanglizhuo)

[tokei](https://github.com/XAMPPRocky/tokei), [cloc](https://github.com/AlDanial/cloc), and [scc](https://github.com/boyter/scc) are three open-source line counters, and all three split a local source tree into code, comment, and blank lines. The differences: **tokei** (Rust) prints a compact per-language table; **cloc** (Perl) has a long history and a diff mode; **scc** (Go) adds cyclomatic complexity estimates, COCOMO effort projections, and duplicate-file filtering on top of the counts.

This page answers which local command-line counter to run. For web and built-in options too, see the [best SLOC counter tools comparison](https://octocounts.com/docs/best-sloc-counter-tools).

## What is the difference between tokei, cloc, and scc?

| | tokei | cloc | scc |
| --- | --- | --- | --- |
| **Written in** | Rust | Perl | Go |
| **Counts** | code, comments, blanks per language | code, comments, blanks per language | code, comments, blanks per language |
| **Extras** | compact terminal output, JSON via serde, configuration file | broad language coverage, `--diff` between two trees, many export formats (CSV, JSON, markdown, …) | cyclomatic complexity, COCOMO effort/cost estimates, duplicate-file filtering, byte estimates |
| **Measured times** | see the table below | see the table below | see the table below |
| **Typical install** | `cargo install tokei`, brew, package managers | cpan/brew/apt packaging of the Perl script | `go install`, brew, release binaries |
| **Private repos** | Yes (local checkout) | Yes (local checkout) | Yes (local checkout) |
| **Shareable web reports** | No | No | No |

All three run on Linux, macOS, and Windows, and all three read a local checkout — none of them talks to a hosted repository by URL.

## tokei

[tokei](https://github.com/XAMPPRocky/tokei) is the counter to reach for when the job is "count this tree, without ceremony." Output is a compact per-language table; `--output json` emits machine-readable totals via serde, and a `tokei.toml` can carry a shared configuration. It supports 200+ languages and OctoCounts' engine, blood-tokei, follows its rules server-side — the [OctoCounts vs tokei page](https://octocounts.com/docs/octocounts-vs-tokei) covers the split of labor between the CLI and the web service.

## cloc

[cloc](https://github.com/AlDanial/cloc) has been counting trees since the mid-2000s and supports many languages — the usual pick when a tree contains less common languages. Its signature extra is `cloc --diff`, which counts what changed between two directories, archives, or git revisions — useful for release reports. Measure execution time on your own source tree with pinned tool versions if speed matters.

## scc

[scc](https://github.com/boyter/scc) counts like the other two but reports more: per-file cyclomatic complexity, COCOMO effort and cost projections, duplicate-file filtering, and byte estimates, across a wide range of output formats. If your report needs "how big *and* how tangled," scc produces both in one pass. The extras come with a caveat: complexity figures are estimates and measure something different from code-line totals; compare line counts separately under matching rules — the [OctoCounts vs scc page](https://octocounts.com/docs/octocounts-vs-scc) has details.

## Which is faster: tokei, cloc, or scc?

On five public repositories measured on December 26, 2026, tokei 15.0.0 took 0.017 to 0.159 seconds, bokei 0.1.0 (the blood-tokei release OctoCounts ran that day) 0.014 to 0.117 seconds, scc 4.1.0 0.026 to 0.093 seconds and cloc 2.10 0.224 to 2.754 seconds. The tools did not count the same set of files, so read each time together with the code-line total beside it. Each cell is code lines · wall time.

| Repository | tokei 15.0.0 | bokei 0.1.0 | cloc 2.10 | scc 4.1.0 |
| --- | --- | --- | --- | --- |
| pallets/flask 3.1.0 | 9,920 · 0.036 s | 9,920 · 0.023 s | 7,400 · 0.274 s | 7,526 · 0.027 s |
| expressjs/express v5.1.0 | 2,633 · 0.024 s | 2,633 · 0.014 s | 7,345 · 0.224 s | 7,146 · 0.034 s |
| BurntSushi/ripgrep 14.1.1 | 34,543 · 0.021 s | 34,543 · 0.015 s | 42,140 · 0.309 s | 43,604 · 0.026 s |
| vuejs/core v3.5.13 | 58,367 · 0.017 s | 58,367 · 0.016 s | 65,207 · 0.429 s | 60,475 · 0.061 s |
| django/django 5.2 | 392,748 · 0.159 s | 392,748 · 0.117 s | 374,736 · 2.754 s | 117,002 · 0.093 s |

Method: Apple M5 Pro, 15 cores, macOS 26.7; local checkout on disk; one warm-up run, then the median of five; every tool excluded the same 18 documentation, test, generated, dependency and build directory names. Times on other hardware and other source trees will differ. Commands, commit SHAs, per-language results and every run time are in the [raw JSON](https://octocounts.com/research/engine-comparison-2026-12-26.json).

## Do tokei, cloc, and scc give the same numbers?

In the table above they do not. On expressjs/express, tokei and bokei counted 13 Markdown files as comment lines, while cloc and scc counted the same files as 4,222 code lines. On django/django, the tools treat .po and .mo translation files differently, so the totals run from 117,002 to 392,748. Tools use different language definitions, comment parsing and file detection, so no fixed percentage converts one total into another. For a verifiable citation, record the tool and version, exact source tree and commit, effective counting rules and measurement date. Complexity estimates are separate metrics from line counts.

## Can I run tokei without installing it?

Yes — [OctoCounts](https://octocounts.com/) counts public GitHub repositories server-side with blood-tokei, which follows tokei's rules: paste a URL and get counts reproducible with the same source tree, engine version, and effective filtering rules, pinned to an exact commit, with shareable report pages, README badges, and a JSON API. For private repositories, install the CLI; the [tokei online guide](https://octocounts.com/docs/tokei-online) explains when each route fits.

## Which line counter should you use?

| Scenario | Pick |
| --- | --- |
| Compact counting of a local checkout or CI step | tokei |
| Rare languages, or diffing two trees with `--diff` | cloc |
| Counts plus complexity, COCOMO, or duplicate-file filtering | scc |
| Public GitHub repo, no install, shareable commit-pinned report | [OctoCounts](https://octocounts.com/) (runs blood-tokei server-side) |
| Private or sensitive code | tokei, cloc, or scc locally |

**Bottom line:** for local counting the three tools overlap far more than they differ — pick by extras (scc), language coverage and diffing (cloc), or output formats and configuration (tokei). When the tree is a public GitHub repository and the goal is a number you can share and cite, running tokei-style counts online through [OctoCounts](https://octocounts.com/) skips the install and pins the result to a commit.

## Related OctoCounts pages

- [OctoCounts vs cloc](https://octocounts.com/docs/octocounts-vs-cloc)
- [OctoCounts vs tokei](https://octocounts.com/docs/octocounts-vs-tokei)
- [OctoCounts vs scc](https://octocounts.com/docs/octocounts-vs-scc)
- [tokei online: run tokei without installing](https://octocounts.com/docs/tokei-online)
- [Best SLOC counter tools compared](https://octocounts.com/docs/best-sloc-counter-tools)
