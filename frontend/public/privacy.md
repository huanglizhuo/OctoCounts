# OctoCounts Privacy Policy

Last updated November 24, 2026.

## Data collection

OctoCounts does not require accounts and does not assign browser-extension users persistent identifiers. The extension does not collect browsing history. Repository analysis processes the provider, owner, repository name, ref or commit, and generated code statistics needed to provide the report.

## Optional GitHub login

Public analysis does not require GitHub login. The Chrome extension optionally offers GitHub OAuth with the `public_repo` scope. The backend exchanges the authorization code; the extension stores the returned login and access token locally. The token is sent to the backend only when you explicitly connect it to retrieve repository star history, and the backend does not persist it. Logging out removes the local login and token; revoke access in GitHub settings to revoke authorization. Edge and Firefox builds do not offer this login flow.

## Analytics and aggregate statistics

The website uses [Umami](https://umami.is/) for aggregate page and interaction analytics, not personalized advertising. OctoCounts may publish aggregate report, repository, line-count, source, cache-hit, and error statistics; these are not a user-level activity feed.

## Repository hosts and storage

Analysis sends the repository URL to the public GitHub API to resolve a branch, tag, or commit. Reports are cached by owner, repository, commit SHA, tokei version, and analysis options. Cached public reports contain public repository metadata and language statistics and can be accessed by anyone who knows the repository URL and commit.

## Source and contact

Inspect the [OctoCounts source code](https://github.com/huanglizhuo/OctoCounts). Questions about this policy can be raised through [GitHub Issues](https://github.com/huanglizhuo/OctoCounts/issues) or the [contact page](https://octocounts.com/contact).
