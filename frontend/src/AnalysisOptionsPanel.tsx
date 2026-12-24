import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AnalysisOptions } from "./types";

// The form's defaults ARE the canonical public-surface profile (docs, tests
// and generated files excluded) so every surface ships one default: web UI,
// badges/embeds, CLI, MCP, SEO pages, history sampling and the growth
// animation all count the same way out of the box. Visitors who want the
// whole repository counted flip the toggles on explicitly.
export const defaultAnalysisOptions: AnalysisOptions = {
  ignoredDirs: [],
  ignoredLanguages: [],
  profile: "default",
  includeDocs: false,
  includeTests: false,
  includeGenerated: false,
};

// Kept as its own name for call sites that mean "the public profile" (embeds)
// rather than "whatever the form defaults to today" — the two coincide by
// design; if the form default ever moves again, this one must not follow.
export const canonicalAnalysisOptions: AnalysisOptions = { ...defaultAnalysisOptions };

// Reports stored before options were persisted were counted with docs, tests
// and generated files all included — the defaults of that era. Filling their
// missing options with today's defaults would relabel include-all numbers as
// canonical (isCanonicalAnalysisOptions would pass), so legacy fills use this.
export const legacyAnalysisOptions: AnalysisOptions = {
  ignoredDirs: [],
  ignoredLanguages: [],
  profile: "default",
  includeDocs: true,
  includeTests: true,
  includeGenerated: true,
};

export type AnalysisPresetId = "standard" | "full-repo" | "production" | "custom";
export type NamedAnalysisPresetId = Exclude<AnalysisPresetId, "custom">;

export const ANALYSIS_PRESETS: Record<NamedAnalysisPresetId, AnalysisOptions> = {
  standard: { ...defaultAnalysisOptions },
  "full-repo": {
    ignoredDirs: [],
    ignoredLanguages: [],
    profile: "default",
    includeDocs: true,
    includeTests: true,
    includeGenerated: true,
  },
  production: {
    ignoredDirs: [],
    ignoredLanguages: [],
    profile: "production",
    includeDocs: false,
    includeTests: false,
    includeGenerated: false,
    respectGitattributes: true,
  },
};

export const NAMED_ANALYSIS_PRESETS: NamedAnalysisPresetId[] = ["standard", "full-repo", "production"];

function optionsEqual(a: AnalysisOptions, b: AnalysisOptions): boolean {
  return (
    a.profile === b.profile &&
    a.includeDocs === b.includeDocs &&
    a.includeTests === b.includeTests &&
    a.includeGenerated === b.includeGenerated &&
    Boolean(a.respectGitattributes) === Boolean(b.respectGitattributes) &&
    a.ignoredDirs.join("\u0000") === b.ignoredDirs.join("\u0000") &&
    a.ignoredLanguages.join("\u0000") === b.ignoredLanguages.join("\u0000")
  );
}

export function detectAnalysisPreset(options: AnalysisOptions): AnalysisPresetId {
  for (const id of NAMED_ANALYSIS_PRESETS) {
    if (optionsEqual(options, ANALYSIS_PRESETS[id])) return id;
  }
  return "custom";
}

// How many configured fields differ from the defaults — one point per field,
// array-valued fields (ignored dirs/languages) counting as a single field.
// Drives the "N modified" summary so a non-default configuration is visible
// while the panel stays collapsed.
function countModifiedAnalysisOptions(options: AnalysisOptions, defaults: AnalysisOptions): number {
  let count = 0;
  if (options.profile !== defaults.profile) count += 1;
  if (options.ignoredDirs.join("\u0000") !== defaults.ignoredDirs.join("\u0000")) count += 1;
  if (options.ignoredLanguages.join("\u0000") !== defaults.ignoredLanguages.join("\u0000")) count += 1;
  if (options.includeDocs !== defaults.includeDocs) count += 1;
  if (options.includeTests !== defaults.includeTests) count += 1;
  if (options.includeGenerated !== defaults.includeGenerated) count += 1;
  if (Boolean(options.respectGitattributes) !== Boolean(defaults.respectGitattributes)) count += 1;
  return count;
}

export function AnalysisOptionsPanel({ options, setOptions, defaults = defaultAnalysisOptions, hidePresets = false }: { options: AnalysisOptions; setOptions: (options: AnalysisOptions) => void; defaults?: AnalysisOptions; hidePresets?: boolean }) {
  const { t } = useTranslation();
  // Keep what the person is typing separate from its parsed value. Rebuilding
  // the field from `split(',')` on each keystroke used to eat commas/spaces and
  // move the caret, making a normal `examples, fixtures` entry impossible.
  const [ignoredDirsDraft, setIgnoredDirsDraft] = useState(() => options.ignoredDirs.join(", "));
  const [ignoredLanguagesDraft, setIgnoredLanguagesDraft] = useState(() => options.ignoredLanguages.join(", "));
  const update = (patch: Partial<AnalysisOptions>) => setOptions({ ...options, ...patch });
  const modifiedCount = countModifiedAnalysisOptions(options, defaults);
  // Reset must restore the parsed options AND both CSV drafts; leaving a stale
  // draft would resurrect the old entries on the next keystroke or blur.
  const resetDefaults = () => {
    setIgnoredDirsDraft(defaults.ignoredDirs.join(", "));
    setIgnoredLanguagesDraft(defaults.ignoredLanguages.join(", "));
    setOptions(defaults);
  };
  const activePreset = detectAnalysisPreset(options);
  const presetDescPrefix = useId();
  const selectPreset = (presetId: NamedAnalysisPresetId) => {
    const next = { ...ANALYSIS_PRESETS[presetId] };
    setIgnoredDirsDraft("");
    setIgnoredLanguagesDraft("");
    setOptions(next);
  };
  return (
    <div className="analysis-options-wrap">
      {hidePresets ? null : (
        <div className="profile-switcher" role="group" aria-label={t("analysisOptions.presetsAria")}>
          <span className="profile-switcher-label">{t("analysisOptions.profile")}</span>
          <div className="profile-pills">
            {NAMED_ANALYSIS_PRESETS.map((presetId) => (
              <button
                key={presetId}
                type="button"
                className={`profile-pill ${activePreset === presetId ? "active" : ""}`}
                aria-pressed={activePreset === presetId}
                aria-describedby={`${presetDescPrefix}-${presetId}`}
                onClick={() => selectPreset(presetId)}
              >
                {t(`analysisOptions.presets.${presetId}.label`)}
              </button>
            ))}
            {activePreset === "custom" ? (
              <span className="profile-pill active custom-badge">{t("analysisOptions.presets.custom.label")}</span>
            ) : null}
          </div>
          <p className="profile-preset-desc">{activePreset !== "custom" ? t(`analysisOptions.presets.${activePreset}.desc`) : ""}</p>
          {NAMED_ANALYSIS_PRESETS.map((presetId) => (
            <span key={presetId} id={`${presetDescPrefix}-${presetId}`} className="visually-hidden">
              {t(`analysisOptions.presets.${presetId}.desc`)}
            </span>
          ))}
        </div>
      )}
      <details className="analysis-options">
        <summary>
          {modifiedCount > 0
            ? t("analysisOptions.summaryModified", { count: modifiedCount })
            : t("analysisOptions.summary")}
        </summary>
        <div className="analysis-options-grid">
          <label>
            <span>{t("analysisOptions.profile")}</span>
            <select name="analysisProfile" value={options.profile} onChange={(event) => update({ profile: event.target.value as AnalysisOptions["profile"] })}>
              <option value="default">{t("analysisOptions.defaultProfile")}</option>
              <option value="source-only">{t("analysisOptions.sourceOnlyProfile")}</option>
              <option value="production">{t("analysisOptions.productionProfile")}</option>
            </select>
          </label>
          <label>
            <span>{t("analysisOptions.ignoredDirs")}</span>
            <input name="ignoredDirs" value={ignoredDirsDraft} onChange={(event) => { setIgnoredDirsDraft(event.target.value); update({ ignoredDirs: csvList(event.target.value) }); }} onBlur={() => update({ ignoredDirs: csvList(ignoredDirsDraft) })} placeholder="examples, fixtures" />
          </label>
          <label>
            <span>{t("analysisOptions.ignoredLanguages")}</span>
            <input name="ignoredLanguages" value={ignoredLanguagesDraft} onChange={(event) => { setIgnoredLanguagesDraft(event.target.value); update({ ignoredLanguages: csvList(event.target.value) }); }} onBlur={() => update({ ignoredLanguages: csvList(ignoredLanguagesDraft) })} placeholder="Markdown, JSON" />
          </label>
          <div className="analysis-toggles">
            <label><input type="checkbox" name="includeDocs" checked={options.includeDocs} onChange={(event) => update({ includeDocs: event.target.checked })} />{t("analysisOptions.includeDocs")}</label>
            <label><input type="checkbox" name="includeTests" checked={options.includeTests} onChange={(event) => update({ includeTests: event.target.checked })} />{t("analysisOptions.includeTests")}</label>
            <label><input type="checkbox" name="includeGenerated" checked={options.includeGenerated} onChange={(event) => update({ includeGenerated: event.target.checked })} />{t("analysisOptions.includeGenerated")}</label>
          </div>
          <label className="repository-attributes-toggle"><input type="checkbox" name="respectGitattributes" checked={Boolean(options.respectGitattributes)} onChange={(event) => update({ respectGitattributes: event.target.checked, ...(event.target.checked ? { includeGenerated: false } : {}) })} />{t("analysisOptions.respectGitattributes")}<small>{t("analysisOptions.attributesHelp")}</small></label>
          {modifiedCount > 0 ? (
            <button type="button" className="copybtn options-reset" onClick={resetDefaults}>
              {t("analysisOptions.reset")}
            </button>
          ) : null}
        </div>
      </details>
    </div>
  );
}

function csvList(value: string) {
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

export function parseAnalysisOptions(value: string | null): AnalysisOptions | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<AnalysisOptions>;
    if (parsed.profile !== "default" && parsed.profile !== "source-only" && parsed.profile !== "production") return null;
    if (!Array.isArray(parsed.ignoredDirs) || !Array.isArray(parsed.ignoredLanguages)) return null;
    return {
      profile: parsed.profile,
      ignoredDirs: parsed.ignoredDirs.filter((item): item is string => typeof item === "string"),
      ignoredLanguages: parsed.ignoredLanguages.filter((item): item is string => typeof item === "string"),
      // Missing booleans fill with today's default (excluded) — real snapshot
      // URLs always serialize explicit values, so this only decides hand-made
      // or legacy partial ?analysis= JSON, which should mean the current
      // default rather than the pre-unification include-everything one.
      includeDocs: typeof parsed.includeDocs === "boolean" ? parsed.includeDocs : false,
      includeTests: typeof parsed.includeTests === "boolean" ? parsed.includeTests : false,
      includeGenerated: typeof parsed.includeGenerated === "boolean" ? parsed.includeGenerated : false,
      respectGitattributes: parsed.respectGitattributes === true,
    };
  } catch {
    return null;
  }
}
