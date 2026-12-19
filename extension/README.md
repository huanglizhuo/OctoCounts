# OctoCounts Extension

Browser extension that adds a live SLOC (Source Lines of Code) card directly inside public GitHub repository sidebars — files, total lines, code, comments, blanks, and language count without cloning.

Install from the official stores:

- [Chrome Web Store](https://chromewebstore.google.com/detail/octocounts-%E2%80%94-github-sloc/gkgjpjdnaklagijmekoolhcpebmoldbj)
- [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/octocounts-%E2%80%93-github-sloc-/ehifednhpbpekkadndaipnngopbhpoim)
- [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/octocounts-github-sloc/)

Public repository analysis requires no account or token. On Chrome, the extension offers optional GitHub OAuth login (`public_repo` scope); the returned login and token are stored locally until logout. See [Privacy](https://octocounts.com/privacy) for full data-handling details.

## How releases work

Versions are defined in one place: `package.json`. The build injects the version everywhere else automatically — you never edit the manifest files or the popup HTML directly.

At build time (`npm run build:all`), `vite.config.js` reads the version from `package.json` and:
- Writes it into `dist/chrome/manifest.json`, `dist/edge/manifest.json`, and `dist/firefox/manifest.json`
- Injects it into the popup footer at runtime via `BUILD_INFO.version` (`src/popup/index.js`)
- Writes target-specific store metadata to each artifact's `build-info.json`

The manifest source files under `manifests/` intentionally hold placeholder versions — the build injects the package version.

The Edge build defaults to the released [Microsoft Edge Add-ons listing](https://microsoftedge.microsoft.com/addons/detail/octocounts-%E2%80%93-github-sloc-/ehifednhpbpekkadndaipnngopbhpoim). You can override its listing and review destinations for release testing:

```bash
EDGE_STORE_URL=https://microsoftedge.microsoft.com/addons/detail/... \
EDGE_STORE_REVIEW_URL=https://microsoftedge.microsoft.com/addons/detail/.../reviews \
npm run package:release
```

`npm run package:artifacts` creates versioned Chrome, Edge, and Firefox archives for local/CI verification. It never re-labels the Chrome directory as an Edge build.

## How to release

From the `extension/` directory:

```bash
npm run release patch   # 0.5.1 → 0.5.2
npm run release minor   # 0.5.1 → 0.6.0
npm run release major   # 0.5.1 → 1.0.0
npm run release 0.2.3   # explicit version
```

`scripts/release.js` will:
1. Bump the version in `package.json` (and `package-lock.json`)
2. Create a commit: `update to extension-v<version>`
3. Create a git tag: `extension-v<version>`
4. Push the commit and tag to origin

The `extension-v*` tag triggers the GitHub Actions workflow (`.github/workflows/extension-release.yml`), which builds Chrome, Edge, and Firefox independently and publishes target-named zip files. The Edge artifact uses the released Microsoft Edge Add-ons listing by default; repository secrets can override the URLs when needed.
