# OctoCounts Methodology

Updated December 26, 2026 · Maintained by [huanglizhuo](https://github.com/huanglizhuo)

OctoCounts is a free SLOC counter for public GitHub repositories that counts source lines of code with [blood-tokei](https://github.com/huanglizhuo/blood-tokei), a line counter written in Rust that follows tokei 15.0.0's rules. For every analysis it resolves the requested branch, tag, or commit SHA to an exact commit, downloads the source archive for that ref instead of cloning git history, and caches the report by repository, commit SHA, engine version, and analysis options.

> OctoCounts counts public GitHub repository source trees at a pinned ref. It does not clone full git history, does not require account access for analysis, and does not analyze private repositories.

Canonical page: https://octocounts.com/docs/methodology

## What is SLOC?

SLOC, or source lines of code, is a measure of software size counted as the number of lines in a project's source files. A SLOC count normally separates three kinds of line: **code** lines carrying executable statements or declarations, **comment** lines carrying documentation, and **blank** lines. "Lines of code" without qualification usually means the code figure alone, while "total lines" means all three added together. Because the ratio between them varies widely by language and project, a SLOC report is only comparable when the counting rules are stated. OctoCounts reports all three figures separately for every language, counted with [blood-tokei](https://github.com/huanglizhuo/blood-tokei) at a pinned commit, so reports with matching effective rules can be compared.

## Counting Pipeline

1. **Validate:** OctoCounts accepts public `github.com` repository URLs only.
2. **Resolve:** The requested branch, tag, or commit SHA is resolved to a pinned commit SHA.
3. **Download:** The backend downloads the GitHub source archive for that exact ref.
4. **Extract:** The archive is unpacked into a temporary workspace.
5. **Count:** [blood-tokei](https://github.com/huanglizhuo/blood-tokei) detects languages and counts files, total lines, code lines, comments, and blank lines.
6. **Cache:** The report is stored by repository, commit SHA, engine version, and analysis options.

OctoCounts counts with [blood-tokei](https://github.com/huanglizhuo/blood-tokei) (`bokei` 0.2.0), a rewrite that follows tokei 15.0.0's rules and adds languages. The release and its checksums are pinned in `backend/install-bokei.sh`; it replaced tokei 15.0.0 on 2026-12-26. Because the cache key includes the engine version, any report generated after an upgrade is recounted rather than reused, so counts never silently mix results from two engine versions. The version named in a report changes only when counting does: 0.2.0 counts exactly as 0.1.0, so its reports still say bokei-0.1.0. Compared with tokei 15.0.0 it also recognizes, among others, diff and patch files, generic configuration files and `diff` code blocks in documentation; each report keeps the version that counted it.

## tokei 15.0.0 and bokei 0.1.0 on the same commits

Measured on December 26, 2026 with the same directory exclusions. Code lines, file counts and blank lines were identical on all five repositories and in every language. The only difference was in Markdown comment lines: 4 fewer with bokei on express and 10 fewer on vuejs/core.

| Repository | Commit | tokei 15.0.0: code / comments / seconds | bokei 0.1.0: code / comments / seconds |
| --- | --- | --- | --- |
| pallets/flask 3.1.0 | ab8149664182 | 9,920 / 1,219 / 0.036 | 9,920 / 1,219 / 0.023 |
| expressjs/express v5.1.0 | cd7d4397c398 | 2,633 / 5,901 / 0.024 | 2,633 / 5,897 / 0.014 |
| BurntSushi/ripgrep 14.1.1 | 4649aa970061 | 34,543 / 6,131 / 0.021 | 34,543 / 6,131 / 0.015 |
| vuejs/core v3.5.13 | 6eb29d345aa7 | 58,367 / 11,272 / 0.017 | 58,367 / 11,262 / 0.016 |
| django/django 5.2 | 9e7cc2b628fe | 392,748 / 44,777 / 0.159 | 392,748 / 44,777 / 0.117 |

Both engines report Django's compiled .mo translation files as Modelica (1,226 files, 22,104 code lines); Modelica is not a language Django is written in. Machine, commands and run times are in the [raw JSON](https://octocounts.com/research/engine-comparison-2026-12-26.json).

## Cache Key

Reports are cached by repository provider, owner, repository name, commit SHA, engine version, and active analysis options. Repeated requests for the same commit and options return the cached report instead of downloading and counting again.

## Default Exclusions

Every OctoCounts surface counts under one default scope: documentation, test and generated directories are excluded unless a caller explicitly opts back in. The web app form, README badges and embeds, the CLI, the MCP server, the GitHub Action and every public report page all start from this scope. The exclusion is directory-based: a directory with one of these names is skipped wherever it appears in the tree. A default-scope report excludes:

```
.cache
.generated
.git
.next
__tests__
build
dist
doc
docs
documentation
fixtures
gen
generated
node_modules
target
test
tests
vendor
```

Of these, the dependency, build and version-control folders (`.cache`, `.git`, `.next`, `build`, `dist`, `node_modules`, `target`, `vendor`) are always skipped. The remaining names come from the three inclusion toggles (`includeDocs`, `includeTests`, `includeGenerated`), which are off by default; turning one on counts the whole repository for that category and produces a separate saved result. The rule is a scope, not a purity claim: files outside those directories still count, including a root `README.md`, JSON lockfiles and `#[cfg(test)]` modules inside source files. Each report's counting rules block lists the directories it actually excluded.

## Counting policy and comparable results

Code lines measure source size under the stated rules, not quality, productivity, effort or executable statements. Total lines are code + comments + blanks. The report's countingPolicy records the effective inclusion toggles, exact directory exclusions, ignored languages and declaration mode. Old reports without this metadata show unknown.

Directory exclusions match exact, case-sensitive path components, not globs. blood-tokei also applies its own language detection, hidden-file and ignore-file traversal defaults. The source-only profile always excludes docs, tests and generated directories, even when a toggle asks to include them. Compare and diff check policy version, engine version and effective rules; the same declaration mode still applies each repository's own declarations.

Diff reports a net size change between two counted trees (head minus base). It is not Git's added/deleted line count. Percentage change uses the base count; a zero base and positive head is shown as New.


## Repository declarations in .gitattributes

Repository-declared filtering is optional and off by default. Enable respectGitattributes to apply linguist-generated and linguist-vendored. Generated declarations are excluded unless includeGenerated is true; source-only always excludes them. Vendored declarations are excluded whenever the mode is on.

Git check-attr supplies nested precedence, macros, quoted paths and unset/unspecified overrides. Only attributes set or assigned true activate exclusion. Hard directory exclusions run before declarations and cannot be overridden. Server/user Git configuration and attributes are isolated. This feature does not run GitHub Linguist's heuristics or change blood-tokei's language classifier.

Reports distinguish declarations off, enabled with no declarations found in the extracted tree, and applied. Removal counts describe extracted files, not necessarily files blood-tokei would count as source. Filtering has a 30-second deadline and an 8 MiB cumulative declaration limit; invalid Git declarations or filtering errors fail the analysis explicitly.


## Fixed and live sharing

Fixed sharing uses the saved report ID, commit SHA and options. The report, badge and iframe read the same saved count. Comparison URLs pin both saved results. Engine or policy differences are shown before interpreting a comparison; reports with unknown rules cannot be marked compatible.

Saved reports remain subject to cache cleanup and replacement. Missing fixed reports show unavailable and are never silently re-counted. Export the report JSON or text for durable retention. Live mode follows the chosen ref using canonical public options and can change as the ref moves; cache refreshes across surfaces are independent.

## Metrics

| Metric | Definition |
| --- | --- |
| Files | Files detected by blood-tokei as source or supported text formats. |
| Total lines | Code lines + comment lines + blank lines. |
| Code lines | Language-parser-recognized source code lines. |
| Comments | Line and block comments recognized by language rules. |
| Blanks | Whitespace-only lines. |
| Languages | Detected programming languages and file types, sorted by code lines. |

## Limitations

- OctoCounts analyzes public GitHub repositories only.
- Counts reflect the source archive at one commit, not the full repository history.
- Dependency, build, documentation, test and generated directories are excluded by default; a caller can opt a category back in. The exclusions are rule-based, so files outside those directories still count.
- Language classification follows blood-tokei's rules and supported file types.
- GitHub repositories that are empty, private, unavailable, or too large may fail analysis.

For measured examples of how these analysis options change reported counts across real repositories, see the [ten-repository filtering study on how test, docs, and generated-file filtering changes SLOC counts](https://octocounts.com/research).

## Recommended Citation

```
As of {date} (commit {full_sha}), {owner}/{repo} contains {total_lines} total lines: {code_lines} code, {comment_lines} comments, {blank_lines} blank, across {file_count} files in {language_count} languages. Counted with {version} via OctoCounts under {effective_counting_rules}. Saved report: {report_url_with_reportId}. Archived evidence: {exported_report_json}.
```

Every cached report page includes its own generated citation text. For stable counts, prefer the saved report link with reportId and keep an exported copy. Canonical repository URLs follow cached public reports, for example `https://octocounts.com/github/torvalds/linux`.

## How to cite and preserve a measured count

Keep the full 40-character commit SHA, report ID, generatedAt, tokeiVersion, analysisOptions and countingPolicy with the exported report JSON. State code lines separately from total lines. A saved-report URL is useful while the cache retains it; an archived JSON file preserves evidence after eviction. The new ten-repository filtering study publishes these fields for every run, including the repository-declaration mode. Its historical counts must not be presented as current default-branch totals.

[Read the October 27, 2026 study and download its raw reports](https://octocounts.com/research#cross-language-2026-10-27).

## Frequently Asked Questions

### How does OctoCounts count source lines of code?

OctoCounts resolves a public GitHub ref to a commit SHA, downloads the source archive, extracts it, runs blood-tokei, and caches the resulting language statistics by repository, commit, engine version, and analysis options.

### Why does OctoCounts use archive downloads instead of git clone?

Archive downloads fetch the source tree for one ref without transferring full git history, which keeps the transfer limited to the current source tree and keeps reports pinned to a reproducible commit.

### Are OctoCounts reports exact?

OctoCounts reports are exact for the downloaded source archive and selected analysis options. They are not a measure of git history, generated artifacts excluded by settings, private code, or files unavailable in the public archive.

### How much does excluding test directories change a line count?

In a study of 10 repositories dated October 27, 2026, excluding test directories lowered code lines by 0% to 84.3% at the same commit: 0% on Alamofire and gin, 84.3% on express. The baseline had documentation, test and generated directories included, which is not the default scope, and the engine was tokei 14.0.0. [Study and raw reports](https://octocounts.com/research#cross-language-2026-10-27).

## Related OctoCounts pages

- [How filtering changes SLOC counts: the 10-repository study](https://octocounts.com/research)
- [SLOC glossary](https://octocounts.com/docs/glossary)
- [The largest codebases, counted](https://octocounts.com/docs/largest-codebases)
- [GitHub repository token counter](https://octocounts.com/docs/github-token-counter)
- [Codebase cost estimator (COCOMO)](https://octocounts.com/docs/codebase-cost-estimator)
- [OctoCounts API docs](https://octocounts.com/docs/api)
- [OctoCounts FAQ](https://octocounts.com/docs/faq)

## Other languages

[简体中文](https://octocounts.com/zh/docs/methodology)
