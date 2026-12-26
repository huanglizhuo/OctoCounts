# OctoCounts CLI

Count source lines of code (SLOC) for any public GitHub repository — no clone needed.
Powered by the [OctoCounts](https://octocounts.com) API (blood-tokei under the hood).

## Usage

```bash
npx octocounts vitejs/vite
npx octocounts https://github.com/tokio-rs/axum --ref main
npx octocounts rust-lang/rust --json
```

Options:

- `--ref <ref>`: branch, tag, or commit SHA.
- `--json`: print the raw OctoCounts report JSON.
- `--api-base <url>`: use a local or alternate OctoCounts API.
- `--respect-gitattributes`: apply repository-declared `linguist-generated` and `linguist-vendored` exclusions (off by default).
- `--sample`: print a local sample report without network calls.

Like all OctoCounts surfaces, the CLI counts under the canonical default scope: documentation, test, and generated directories are excluded alongside build and dependency directories.

## Related

- [CLI guide](https://octocounts.com/docs/cli) — full documentation and examples
- [Web app](https://octocounts.com) — analyze public GitHub repos and share live reports or saved results
- [Browser extension](https://octocounts.com/extension) — SLOC directly inside GitHub's sidebar
- [README badges](https://octocounts.com/badges) — live SLOC badge for any repo
- [MCP server](https://www.npmjs.com/package/octocounts-mcp) — give AI assistants access to SLOC reports

## License

MIT

## Reliable requests and repository declarations

Use `--respect-gitattributes` to exclude repository-declared generated and vendored files under the canonical profile. The flag is off by default. Output includes the effective counting policy, or unknown for legacy records. Report links pin the saved result ID and commit.

Requests allow three safe transient retries and a five-minute total deadline. Analyze POSTs are retried only when the server explicitly rejected them before submission. If a job times out, the error retains its job ID and recovery URL. Saved report links are subject to cache retention.
