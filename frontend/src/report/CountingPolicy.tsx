import { useId } from "react";
import { useTranslation } from "react-i18next";
import { ANALYSIS_PRESETS, detectAnalysisPreset, NAMED_ANALYSIS_PRESETS } from "../AnalysisOptionsPanel";
import type { NamedAnalysisPresetId } from "../AnalysisOptionsPanel";
import { policySummary } from "../reportUtils";
import type { AnalysisOptions, Report } from "../types";
import { TrustDetails } from "./TrustDetails";

export function CountingPolicyCard({
  report,
  onEditOptions,
  onSelectProfile,
  disabled,
  pendingProfile,
}: {
  report: Report;
  onEditOptions?: () => void;
  onSelectProfile?: (options: AnalysisOptions) => void;
  disabled?: boolean;
  pendingProfile?: NamedAnalysisPresetId | null;
}) {
  const { t } = useTranslation();
  const policy = report.countingPolicy;
  const attributes = policy?.repositoryAttributes;
  const timestamp = new Date(report.generatedAt).toISOString().slice(0, 19).replace("T", " ");
  const activePreset = detectAnalysisPreset(report.analysisOptions);
  const presetDescPrefix = useId();
  // isWorking never fires during a preserveReport recount (runnerStatus
  // keeps answering "cached" against the preserved report), so the busy
  // signal is the pending profile itself.
  const recounting = Boolean(disabled) || pendingProfile != null;
  return (
    <section className="counting-policy" aria-label={t("countingPolicy.title")}>
      <div className="counting-policy-head">
        <strong>{t("countingPolicy.title")}</strong>
        <span>{policy ? [
          t(`countingPolicy.docs.${policy.includeDocs ? "included" : "excluded"}`),
          t(`countingPolicy.tests.${policy.includeTests ? "included" : "excluded"}`),
          t(`countingPolicy.generated.${policy.includeGenerated ? "included" : "excluded"}`),
        ].join(" · ") : t("countingPolicy.legacy")}</span>
      </div>
      {onSelectProfile ? (
        <div className="profile-switcher report-profile-switcher" role="group" aria-label={t("analysisOptions.presetsAria")} aria-busy={recounting}>
          <span className="profile-switcher-label">{t("analysisOptions.profile")}</span>
          <div className="profile-pills">
            {NAMED_ANALYSIS_PRESETS.map((presetId) => (
              <button
                key={presetId}
                type="button"
                className={`profile-pill ${activePreset === presetId ? "active" : ""} ${recounting && pendingProfile === presetId ? "pending" : ""}`}
                aria-pressed={activePreset === presetId}
                disabled={recounting || activePreset === presetId}
                aria-describedby={`${presetDescPrefix}-${presetId}`}
                onClick={() => onSelectProfile({ ...ANALYSIS_PRESETS[presetId] })}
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
          {/* The visible run surface for a preserveReport recount: the report
              on screen is the old one until the new result lands, so the
              pills alone would look simply stuck. */}
          {recounting ? (
            <span className="profile-recount-note" role="status">
              <i className="spinner spin" aria-hidden="true" />
              {t("countingPolicy.recounting")}
            </span>
          ) : null}
        </div>
      ) : null}
      <p>{t("countingPolicy.definition")}</p>
      <div className="counting-policy-controls">
        <details>
          <summary>{t("countingPolicy.details")}</summary>
          <p>{policySummary(report)}</p>
          <p>{t("countingPolicy.classification")}</p>
          <TrustDetails report={report} />
          <p>{t("countingPolicy.engineDefaults")}</p>
          <p>{t("countingPolicy.directoryMatching")}</p>
          {attributes ? <p>{t(`countingPolicy.attributes.${attributes.status}`, { count: attributes.excludedFiles, generated: attributes.generatedFiles, vendored: attributes.vendoredFiles })}</p> : null}
          <p><time dateTime={report.generatedAt}>{timestamp} UTC</time> · {report.tokeiVersion}{policy ? ` · ${policy.version}` : ""}</p>
          <a href="/docs/methodology">{t("runner.methodologyLink")}</a>
        </details>
        {onEditOptions ? <button className="copybtn" type="button" onClick={onEditOptions}>{t("countingPolicy.edit")}</button> : null}
      </div>
    </section>
  );
}
