// Shared leaderboard path helper kept separate from language-pages.js so
// report-schema.js does not pull compare-registry.js into the homepage bundle.
export const LANGUAGES_PATH = "/languages";

const KNOWN_LEADERBOARD_SLUGS = new Set([
  "c", "cpp", "c-sharp", "css", "dart", "elixir", "go", "haskell", "html",
  "java", "javascript", "kotlin", "lua", "nix", "objective-c", "objective-cpp",
  "perl", "php", "python", "r", "ruby", "rust", "scala", "shell", "sql",
  "swift", "typescript", "zig",
]);

/// The public leaderboard for a report's primary programming language. Slug
/// generation mirrors backend/src/seo.rs; unknown languages get no dead link.
export function languageLeaderboardPath(languageName, knownSlugs) {
  const lower = String(languageName || "").trim().toLowerCase();
  const spelled = { "c++": "cpp", "c#": "c-sharp", "f#": "f-sharp", "objective-c++": "objective-cpp" }[lower];
  const slug = (spelled ?? lower.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/g, ""));
  if (!slug) return null;
  if (knownSlugs && typeof knownSlugs.has === "function") {
    return knownSlugs.has(slug) ? `${LANGUAGES_PATH}/${slug}` : null;
  }
  if (Array.isArray(knownSlugs)) {
    return knownSlugs.includes(slug) ? `${LANGUAGES_PATH}/${slug}` : null;
  }
  return KNOWN_LEADERBOARD_SLUGS.has(slug) ? `${LANGUAGES_PATH}/${slug}` : null;
}
