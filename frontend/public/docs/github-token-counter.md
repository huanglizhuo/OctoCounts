# GitHub Repository Token Counter

Updated December 26, 2026 · Maintained by [huanglizhuo](https://github.com/huanglizhuo)

To estimate how many LLM tokens a GitHub repository contains, start with its counted code lines and multiply by 10 for a rough planning figure. OctoCounts supplies that code-line count from a public repository's exact commit, so the estimate has a reproducible source instead of a guessed repository size. A 60,000-code-line repository therefore starts at approximately 600,000 tokens. This is not an exact tokenizer result: identifiers, comments, whitespace, language syntax, and the selected tokenizer change the real total. Use the estimate for context-window planning and retrieval design, then measure representative files with your model's tokenizer before enforcing a hard limit. Paste a repository URL into the [OctoCounts analyzer](https://octocounts.com/) to get a commit-pinned count and its token estimate.

> Rule of thumb: **estimated tokens = counted code lines × 10**. It is a planning heuristic, not a model-specific tokenization guarantee.

Canonical page: https://octocounts.com/docs/github-token-counter

Count a repository: paste its GitHub URL at https://octocounts.com/.

## Estimate tokens for a repository

1. Open the [OctoCounts repository analyzer](https://octocounts.com/) and paste a public GitHub URL.
2. Use the report's **code lines**, not total lines, when estimating source-code prompts. Total lines also include comments and blanks.
3. Multiply code lines by 10. For example, 84,659 code lines produce an estimate of 846,590 tokens.
4. Compare the result with your model's context window, leaving room for instructions, retrieved text, tool output, and the model's response.

Each OctoCounts report also displays an estimated token count and context-window fit in HTML and in its Markdown mirror. For two dependencies, use the [repository comparison tool](https://octocounts.com/compare) to inspect their measured size before estimating prompt volume.

## Methodology and boundaries

The heuristic uses roughly 10 tokens per counted code line. OctoCounts counts source archives with blood-tokei at an exact commit. Its canonical public options exclude documentation, test, and generated directories, so the report estimates the counted source scope rather than every file in the Git tree. Data and prose languages that remain in the report can tokenize differently from programming languages.

- **Not an exact tokenizer:** BPE and other tokenizers split text differently across models and programming languages.
- **Not a repository archive size:** binary assets, model weights, images, and excluded directories are not converted into a token estimate.
- **Not a usable-prompt total:** repository indexing, file selection, chunking, and retrieval are necessary when the estimate exceeds the available context.
- **Not a fixed live value:** a default-branch report can change as the repository changes. Cite the commit SHA when recording an estimate.

## Real public-repository examples

These figures come from OctoCounts reports under canonical public options. The React, Vue, Vite, and Linux reports were measured December 7, 2026; Kubernetes was measured November 24, 2026. Token values below are the line-count heuristic, not tokenizer runs.

| Repository | Code lines | Estimated tokens | Counted commit |
| --- | ---: | ---: | --- |
| [react/react](https://octocounts.com/github/react/react) | 367,003 | 3,670,030 | `2b2d8c5b601a` |
| [vuejs/core](https://octocounts.com/github/vuejs/core) | 61,603 | 616,030 | `5cef53d1a8de` |
| [vitejs/vite](https://octocounts.com/github/vitejs/vite) | 84,659 | 846,590 | `1bec96efa727` |
| [torvalds/linux](https://octocounts.com/github/torvalds/linux) | 32,913,553 | 329,135,530 | `36727e33dc6a` |
| [kubernetes/kubernetes](https://octocounts.com/github/kubernetes/kubernetes) | 4,080,874 | 40,808,740 | `eb180eecb22e` |

The table illustrates why even a moderate repository can exceed a single-prompt window. It does not mean every source file belongs in one prompt; retrieval should select the files needed for the task.

## Context-window planning

Treat 128K, 200K, and 1M token windows as upper bounds for the whole request, not a repository-only allowance. System instructions, user messages, retrieved snippets, tool schemas, intermediate output, and the response consume the same budget. When the heuristic is close to the limit, validate with the model's tokenizer and leave headroom. For larger repositories, use file-level retrieval or repository indexing rather than relying on a larger advertised window.

[Analyze a public GitHub repository](https://octocounts.com/) or [compare two repositories](https://octocounts.com/compare) to start from measured code lines. For the counting rules behind those inputs, read the [OctoCounts methodology](https://octocounts.com/docs/methodology); for a different planning question, see the [codebase cost estimator](https://octocounts.com/docs/codebase-cost-estimator).

## Frequently Asked Questions

### How many tokens is a line of code?

This guide plans with about 10 tokens per counted code line. The real number depends on the language, formatting and tokenizer, so measure representative files with your model's tokenizer before setting a hard limit.

### How large a repository fits in a 128K, 200K or 1M token window?

At 10 tokens per line, the source alone fills 128K tokens at about 12,800 code lines, 200K at about 20,000 and 1M at about 100,000. Leave room for instructions, tool output and the response.

### Does the estimate include tests and documentation?

Not by default. Canonical public options exclude documentation, test and generated directories; turn the inclusion toggles on to count them.

### Can I estimate tokens for a private repository?

Not with OctoCounts, which counts public GitHub repositories only. Count the code lines locally with a tool such as tokei or cloc and apply the same multiplier; the totals can differ from an OctoCounts report.
