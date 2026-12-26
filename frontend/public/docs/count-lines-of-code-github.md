# How to count lines of code in a GitHub repository

Updated December 26, 2026 · Maintained by [huanglizhuo](https://github.com/huanglizhuo)

There are four practical ways to count lines of code in a GitHub repository: a no-install web counter, a browser extension that adds counts to github.com, plain git commands on a clone, and a dedicated counter like [cloc](https://github.com/AlDanial/cloc) or [tokei](https://github.com/XAMPPRocky/tokei) on a clone. This page shows each method with its exact commands and trade-offs, starting with the no-install web workflow.

This page answers how to count the lines. For what an OctoCounts report contains, see the [GitHub SLOC counter guide](https://octocounts.com/docs/github-sloc-counter); to check size before cloning, see the [GitHub repo size checker](https://octocounts.com/docs/github-repository-size-checker).

## How do I count lines of code in a GitHub repository without cloning it?

Paste the repository URL into the [OctoCounts web app](https://octocounts.com/) — for example `https://github.com/react/react`. OctoCounts downloads the source archive pinned to an exact commit SHA, runs [blood-tokei](https://github.com/huanglizhuo/blood-tokei), and returns files, total lines, code lines, comment lines, blank lines, and per-language totals. A retained matching report can be reused; new analysis time depends on repository size and queue load. No clone, account, or installation is needed, you can target a branch, tag, or commit, and every report is linkable and cached by commit — for instance, the live report for React is at [octocounts.com/github/react/react](https://octocounts.com/github/react/react). Results export as text, JSON, or a PNG card, and feed [README badges](https://octocounts.com/badges).

## How do I count lines of code directly on github.com?

Install the OctoCounts browser extension for [Chrome](https://chromewebstore.google.com/detail/octocounts-%E2%80%94-github-sloc/gkgjpjdnaklagijmekoolhcpebmoldbj), [Edge](https://microsoftedge.microsoft.com/addons/detail/octocounts-%E2%80%93-github-sloc-/ehifednhpbpekkadndaipnngopbhpoim), or [Firefox](https://addons.mozilla.org/en-US/firefox/addon/octocounts-github-sloc). The extension adds a SLOC card to the GitHub repository sidebar — right next to the language bar — showing files, total lines, code, comments, blanks, and the top languages for the repository you are viewing, with a link to the full report. This is the closest thing to a line counter built into github.com itself, because GitHub's own sidebar shows byte-based language percentages, not line counts (see the [language bar alternative page](https://octocounts.com/docs/github-language-bar-alternative) for why those differ).

## How do I count lines of code in a cloned repository with git?

Inside an existing clone, count newline characters in tracked files with `wc`:

```sh
git ls-files -z | xargs -0 wc -l --
```

The NUL-separated file list preserves spaces and newlines in filenames. To count one language, filter the file list first — for example `git ls-files -z -- '*.rs' | xargs -0 wc -l --` for Rust. Limits: `wc -l` counts newline characters, including blank lines; it does not classify source code and a final line without a newline is not counted. Also, `git ls-files` can include binaries, generated files, or vendored files unless you exclude them. `xargs` may split a large file list into batches, producing a separate total for each batch. So `wc` is fine for a quick ballpark of total lines, but it cannot split code from comments and blanks — for that, use a real SLOC counter like cloc or tokei on the same clone:

```sh
tokei .
cloc .
```

Both classify each line as code, comment, or blank per language; the [tokei vs cloc vs scc comparison](https://octocounts.com/docs/tokei-vs-cloc-vs-scc) covers how they differ on vendored-file detection and totals.

## Can the GitHub API count lines of code?

No. The GitHub REST API has no endpoint that returns line counts for a repository. The closest native signal is the languages endpoint (`GET /repos/{owner}/{repo}/languages`), which returns **bytes** per language — the same byte-based data behind the repository language bar — not lines, and it excludes files GitHub classifies as vendored or generated. To get actual line counts programmatically, use the [OctoCounts report API](https://octocounts.com/docs/api): it analyzes public GitHub repositories with blood-tokei, pins each result to a commit SHA, and returns files, code, comment, and blank lines per language as JSON.

## How does OctoCounts count a repository?

1. OctoCounts validates the public repository URL and resolves the requested branch, tag, or commit SHA.
2. The backend downloads a source archive for that exact ref instead of cloning full git history.
3. The extracted source tree is counted with blood-tokei.
4. Dependency, build, documentation, test and generated directories such as `.git`, `node_modules`, `target`, `docs`, `tests`, and `generated` are excluded by default.
5. The report is cached by repository, commit SHA, engine version, and analysis options.

For the full counting policy, cache key, exclusions, limitations, and citation format, see the [OctoCounts methodology](https://octocounts.com/docs/methodology). For measured examples of how the exclusion options change the reported numbers, see the [pilot study on SLOC filtering effects](https://octocounts.com/research). Agent-readable context is also available in [/llms.txt](https://octocounts.com/llms.txt) and [/llms-full.txt](https://octocounts.com/llms-full.txt).

## What do the reported metrics mean?

| Metric | Meaning |
| --- | --- |
| Files | Source files detected by language rules. |
| Total lines | Code lines + comment lines + blank lines. |
| Code lines | Executable or meaningful source lines after language parsing. |
| Comments | Line and block comments recognized by the language parser. |
| Blanks | Whitespace-only lines. |
| Languages | Detected programming languages and file types, sorted by code lines. |

Each metric is defined precisely in the [SLOC glossary](https://octocounts.com/docs/glossary).

## Do comment and blank lines count as lines of code?

It depends on the tool, and the distinction is the whole point of SLOC. `wc -l` counts everything; tokei and cloc separate code lines from comment lines and blank lines, and "SLOC" usually means the code-line figure. OctoCounts reports all three categories side by side, and its [counting methodology page](https://octocounts.com/docs/methodology) documents exactly which directories are excluded by default (`node_modules`, `build`, `dist`, `docs`, `tests`, `generated`, and friends), how a caller can opt a category back in, and how each language classifies comments — so a number you cite can be reproduced.

## Does OctoCounts support private repositories?

No. OctoCounts analyzes public github.com repositories only, does not require GitHub account access for analysis, and does not accept source-code uploads. For private code, clone it and run blood-tokei or cloc locally — the [tokei online guide](https://octocounts.com/docs/tokei-online) compares the two routes.

## Which counting options should I use?

Choose the scope before comparing numbers: include tests and docs for the maintained source tree, or exclude them for a narrower question. Keep the same engine and effective rules on both sides. The ten-repository study holds each repository at one commit and changes one filter at a time; its all-included experimental baseline is explicitly selected, not a promise about website defaults. Download the raw records to check which rules produced a number.

[Read the October 27, 2026 study and download its raw reports](https://octocounts.com/research#cross-language-2026-10-27).

## Related OctoCounts pages

- [OctoCounts home: count any public GitHub repository](https://octocounts.com/)
- [GitHub SLOC counter guide](https://octocounts.com/docs/github-sloc-counter)
- [Count lines of code without cloning](https://octocounts.com/docs/count-lines-without-cloning)
- [Can the GitHub API count lines of code?](https://octocounts.com/docs/github-api-count-lines)
- [tokei online: run tokei on GitHub repositories](https://octocounts.com/docs/tokei-online)
- [OctoCounts vs cloc](https://octocounts.com/docs/octocounts-vs-cloc)
- [Counting methodology](https://octocounts.com/docs/methodology)
- [Best SLOC counter tools compared](https://octocounts.com/docs/best-sloc-counter-tools)
