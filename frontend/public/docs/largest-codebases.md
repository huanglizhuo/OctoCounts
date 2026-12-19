# How many lines of code? The largest codebases, counted

Updated December 20, 2026 · Maintained by [huanglizhuo](https://github.com/huanglizhuo)

Both dated measurement archives on this page are released under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Source code remains licensed under MIT.

## November 2026 measurements

Of the eight repositories in the November 19, 2026 archive, the Linux kernel had the most counted code lines (32,874,442), followed by Firefox (24,785,548). Each used tokei 15.0.0 with the canonical exclusions for tests, docs and generated directories. Each JSON download preserves the full commit SHA, report ID, engine version, counts and effective rules.

| Repository | Code lines | Total lines | Files | Measured (UTC) | Archived report |
| --- | ---: | ---: | ---: | --- | --- |
| torvalds/linux | 32,874,442 | 43,225,049 | 90,082 | 2026-11-18 | [4405c18c95d2 JSON](https://octocounts.com/research/largest-codebases-2026-11-19/torvalds--linux.json) |
| mozilla-firefox/firefox | 24,785,548 | 35,510,054 | 141,084 | 2026-11-19 | [615217b20e60 JSON](https://octocounts.com/research/largest-codebases-2026-11-19/mozilla-firefox--firefox.json) |
| llvm/llvm-project | 8,450,443 | 11,746,025 | 37,957 | 2026-11-19 | [bdb0780cba67 JSON](https://octocounts.com/research/largest-codebases-2026-11-19/llvm--llvm-project.json) |
| tensorflow/tensorflow | 5,321,972 | 7,057,944 | 24,620 | 2026-11-19 | [525639d3073e JSON](https://octocounts.com/research/largest-codebases-2026-11-19/tensorflow--tensorflow.json) |
| godotengine/godot | 4,237,947 | 5,955,195 | 11,441 | 2026-11-18 | [b070e63b161a JSON](https://octocounts.com/research/largest-codebases-2026-11-19/godotengine--godot.json) |
| kubernetes/kubernetes | 4,053,589 | 5,034,325 | 15,288 | 2026-11-19 | [9a2fac740d0b JSON](https://octocounts.com/research/largest-codebases-2026-11-19/kubernetes--kubernetes.json) |
| postgres/postgres | 1,637,547 | 2,941,781 | 4,145 | 2026-11-19 | [2c077c7d602d JSON](https://octocounts.com/research/largest-codebases-2026-11-19/postgres--postgres.json) |
| git/git | 1,159,073 | 1,625,723 | 3,575 | 2026-11-16 | [e1ec09b23c8e JSON](https://octocounts.com/research/largest-codebases-2026-11-19/git--git.json) |

## October 2026 historical measurements

Counted by OctoCounts with tokei 14.0.0 over each repository's default branch at a pinned commit (test, docs, and generated-file exclusion rules enabled): the **Linux kernel** has 32,360,324 code lines, **Firefox** 24,586,522, **LLVM** 8,307,824, **TensorFlow** 5,130,571, **Godot** 4,120,690, **Kubernetes** 3,901,619, **PostgreSQL** 1,631,788, and **git** 1,148,625. These historical figures name the measured commit prefix and date. Repository links open live reports, which may show different counts.

## The numbers, side by side

| Repository | Code lines | Total lines | Files | Top language (share of code) | Counted |
| --- | --- | --- | --- | --- | --- |
| [torvalds/linux](https://octocounts.com/github/torvalds/linux) | 32,360,324 | 42,580,025 | 89,182 | C (60.8%) | 2026-10-14 @ `4056b3c9d3c9` |
| [mozilla-firefox/firefox](https://octocounts.com/github/mozilla-firefox/firefox) | 24,586,522 | 35,250,721 | 140,115 | C++ (22.8%) | 2026-10-14 @ `3934f7874da5` |
| [llvm/llvm-project](https://octocounts.com/github/llvm/llvm-project) | 8,307,824 | 11,548,761 | 37,002 | C++ (67.2%) | 2026-10-14 @ `5ef967a9c367` |
| [tensorflow/tensorflow](https://octocounts.com/github/tensorflow/tensorflow) | 5,130,571 | 6,835,039 | 24,256 | C++ (56.2%) | 2026-10-14 @ `7bef9ab9883d` |
| [godotengine/godot](https://octocounts.com/github/godotengine/godot) | 4,120,690 | 5,787,909 | 11,416 | C++ (34.5%) | 2026-10-14 @ `5ec712e220b7` |
| [kubernetes/kubernetes](https://octocounts.com/github/kubernetes/kubernetes) | 3,901,619 | 4,848,892 | 14,992 | Go (65.9%) | 2026-10-14 @ `633270dea2b1` |
| [postgres/postgres](https://octocounts.com/github/postgres/postgres) | 1,631,788 | 2,930,756 | 4,132 | C (59.4%) | 2026-10-14 @ `eab68b1be6aa` |
| [git/git](https://octocounts.com/github/git/git) | 1,148,625 | 1,613,277 | 3,554 | PO File (31.0%)* | 2026-10-10 @ `a018953688f1` |

\* git's largest counted "language" is PO File — its translation catalogs — a good reminder that SLOC tools count what the parser sees: C is the largest programming language in the tree, but the .po catalog lines are numerous enough to lead the table.

## How the October counts were measured

Each October figure comes from OctoCounts' own counting pipeline: the repository's default branch is resolved to an exact commit, the *source archive* of that commit is downloaded (no git history), and the tree is counted with [tokei](https://github.com/XAMPPRocky/tokei) 14.0.0. The published configuration excludes files matched by the test, docs, and generated-file rules; this does not prove that every remaining line is hand-written. Repository links open live reports, not preserved copies of these measurements. Download the [published historical table as JSON](https://octocounts.com/research/largest-codebases-2026-10-15.json). The original report IDs and complete effective rules were not archived with this article, so this export preserves the published figures but is not a complete reproduction recipe. See the [counting methodology](https://octocounts.com/docs/methodology) for the evidence to retain for future measurements.

## How many lines of code is the Linux kernel?

The Linux kernel contained 32,874,442 code lines out of 43,225,049 total lines across 90,082 files at commit 4405c18c95d2. OctoCounts measured that commit on November 18, 2026 with tokei 15.0.0, excluding test, documentation and generated directories under its canonical rules. [Archived Linux kernel report (JSON)](https://octocounts.com/research/largest-codebases-2026-11-19/torvalds--linux.json).

## How many lines of code is Firefox?

Firefox contained 24,785,548 code lines out of 35,510,054 total lines across 141,084 files at commit 615217b20e60. OctoCounts measured that commit on November 19, 2026 with tokei 15.0.0, excluding test, documentation and generated directories under its canonical rules. [Archived Firefox report (JSON)](https://octocounts.com/research/largest-codebases-2026-11-19/mozilla-firefox--firefox.json).

## Which is the largest codebase ever?

There is no verified answer. "Largest" depends on what you count (code only, or comments and blanks? generated code? vendored dependencies?), and the biggest systems — automotive platforms, telecom switches, large SaaS monorepos — are not public. Among public GitHub repositories, the Linux kernel is the most-cited giant, and claims of "hundreds of millions of lines" for closed systems circulate without a reproducible methodology. For the largest repositories OctoCounts has actually measured, ranked and updated continuously, see the [Hall of Monoliths](https://octocounts.com/hall-of-monoliths).

## Why do line counts for the same codebase differ between websites?

Four things to record when comparing counts:

1. **The tool.** `wc -l` counts every line in every text file; cloc, tokei, and scc split code from comments and blanks, each with its own language database (the [tokei vs cloc vs scc comparison](https://octocounts.com/docs/tokei-vs-cloc-vs-scc) covers the differences).
2. **The options.** OctoCounts' two-repository [pilot study](https://octocounts.com/research) measured 26–48% fewer code lines when excluding tests on React and Vite. This sample does not establish a general range for other repositories or filters.
3. **The commit.** A default branch moves daily; a count without a commit SHA describes a moving target.
4. **The date.** The measurement date records when the count was made; a fixed commit identifies the same tree regardless of measurement date.

So the citable form is: *tool + version + options + commit + date*. "32,874,442 code lines of torvalds/linux at `4405c18c95d2`, tokei 15.0.0, tests/docs/generated excluded, counted 2026-11-18" states the known measurement context, although a full reproduction also requires the original effective rules; "Linux has 32 million lines" cannot.

## Does more code mean a worse codebase?

No — and this dated dataset is the argument. In the November 2026 measurements, PostgreSQL averages 395 code lines per file with 30.4% of all lines being comments: dense, heavily documented code. Kubernetes averages 265 code lines per file at 80.5% code. The Linux kernel averages 365 code lines per file in its November 18 measurement. Size is an input to planning, budgeting, and the honest sanity check ("is this really too big to audit before we depend on it?") — not a verdict on engineering quality.

For a November figure, cite the archived JSON report in its table row. For an October figure, cite the historical JSON table and record the commit prefix. Only the November archive includes full SHAs and effective rules. The [methodology page](https://octocounts.com/docs/methodology) includes the recommended citation format.

## How should I compare sizes under different filters?

Use the same engine and effective counting rules, then preserve the exported reports. The new ten-repository study compares test, documentation, generated-directory and repository-declaration filters at a fixed commit per project. It provides full raw evidence for those projects; it does not repair missing provenance in this page’s older eight-repository table or establish a universal test-code percentage.

[Read the October 27, 2026 study and download its raw reports](https://octocounts.com/research#cross-language-2026-10-27).

## Data license and citation

Both the November 2026 archive (`tokei 15.0.0`, full commit SHAs and effective rules) and the October 2026 historical table (`tokei 14.0.0`) are public datasets released under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Copy-ready BibTeX for the November 2026 dataset:

```
@dataset{octocounts2026largest,
  author    = {{OctoCounts}},
  title     = {November 2026 line counts of eight public codebases},
  year      = {2026},
  month     = nov,
  date      = {2026-11-19},
  publisher = {OctoCounts},
  license   = {CC-BY-4.0},
  url       = {https://octocounts.com/docs/largest-codebases\#november-2026},
  note      = {Eight public GitHub repositories measured at pinned commits with tokei 15.0.0 under canonical directory exclusions; JSON reports include full commit SHAs and effective counting rules.}
}
```

## Related OctoCounts pages

- [Hall of Monoliths: largest measured repositories, live](https://octocounts.com/hall-of-monoliths)
- [GitHub repository size checker: check before cloning](https://octocounts.com/docs/github-repository-size-checker)
- [tokei vs cloc vs scc](https://octocounts.com/docs/tokei-vs-cloc-vs-scc)
- [Counting methodology](https://octocounts.com/docs/methodology)
- [SLOC filtering study: 10 repositories](https://octocounts.com/research)
- [SLOC glossary](https://octocounts.com/docs/glossary)
