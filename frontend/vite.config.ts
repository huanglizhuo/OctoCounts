import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";

const extensionPackage = JSON.parse(
  readFileSync(new URL("../extension/package.json", import.meta.url), "utf8"),
) as { version: string };

function redirectLegacyLaunchKit(server: { middlewares: { use: (handler: (req: { url?: string }, res: { statusCode: number; setHeader: (name: string, value: string) => void; end: () => void }, next: () => void) => void) => void } }) {
  server.middlewares.use((req, res, next) => {
    const requestUrl = new URL(req.url ?? "/", "http://localhost");
    if (!["/launch-kit", "/launch-kit/", "/launch-kit.html"].includes(requestUrl.pathname)) {
      next();
      return;
    }
    res.statusCode = 308;
    res.setHeader("Location", `/${requestUrl.search}#extension`);
    res.end();
  });
}

export default defineConfig({
  plugins: [
    react(),
    {
      name: "legacy-launch-kit-redirect",
      configureServer(server) {
        redirectLegacyLaunchKit(server);
      },
      configurePreviewServer(server) {
        redirectLegacyLaunchKit(server);
      },
    },
    {
      name: "inject-extension-version",
      transformIndexHtml(html) {
        return html.replaceAll("__EXTENSION_VERSION__", extensionPackage.version);
      },
    },
    {
      // The core stylesheet (src/styles.css) is the shell's only
      // render-blocking request, so it is inlined: the first paint needs only
      // the document — the server-rendered reports, lists and homepage paint
      // before any script arrives — and SSR routes do not re-download it as a
      // separate request. Route-specific CSS (src/styles/*.css) deliberately
      // stays OUT of this entry: it is imported by lazy route components, so
      // it ships as cacheable /assets/*.css files that Vite's dynamic-import
      // preload loads (and waits for) with their chunk — no FOUC, and every
      // HTML document only carries the lean core. The CSS file stays emitted
      // for the manifest and the asset budget.
      name: "inline-entry-css",
      apply: "build",
      transformIndexHtml: {
        order: "post",
        handler(html, context) {
          return html.replace(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="\/(assets\/[^"]+\.css)"[^>]*>/g, (tag, file: string) => {
            const asset = context.bundle?.[file];
            if (asset?.type !== "asset") throw new Error(`inline-entry-css: ${file} is not in the bundle`);
            const css = String(asset.source);
            if (/<\/style/i.test(css)) throw new Error(`inline-entry-css: ${file} contains </style`);
            return `<style>${css}</style>`;
          });
        },
      },
    },
  ],
  build: {
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        // Split the stable library code out of the app chunk: without this,
        // every app edit re-downloads react-dom (~180 kB raw) and the i18next
        // stack together with the app code in one 419 kB chunk. Vendor chunks
        // keep their hash across app-only deploys, so returning visitors
        // re-fetch just the app code. The dynamic deps (html-to-image,
        // gifenc, zh locale) are already lazy-loaded and stay untouched.
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          // react-dom/server is only reachable through dynamic imports (the
          // growth GIF/PNG exporters). Keep it out of vendor-react — merged
          // there, every visitor pays ~20 kB gzip for an exporter-only module.
          // No named group for it either: Rolldown (vite 8) pulls a group's
          // dependencies into the group, so a "react-dom-server" group
          // swallowed React itself and every page imported it statically.
          // Ungrouped, it gets the lazy chunk its dynamic imports imply.
          if (/[\\/]node_modules[\\/]react-dom[\\/](server\.(browser|node)\.js|cjs[\\/]react-dom-server)/.test(id)) return undefined;
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return "vendor-react";
          if (id.includes("i18next")) return "vendor-i18n";
          if (id.includes("@tanstack")) return "vendor-query";
          return undefined;
        },
      },
    },
  },
  server: {
    // Dev-only: lets the browser talk to the Rust backend through this same
    // origin (matching how production serves both from octocounts.com), so
    // things like the OAuth callback's redirect land back on a page this
    // server actually renders instead of the bare API's own port.
    proxy: {
      "/api": "http://127.0.0.1:8095",
      "/og": "http://127.0.0.1:8095",
      "^/badge/": "http://127.0.0.1:8095",
    },
  },
});
