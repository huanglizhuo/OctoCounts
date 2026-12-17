import { useTranslation } from "react-i18next";
import { ANALYSIS_PRESETS, detectAnalysisPreset, NAMED_ANALYSIS_PRESETS } from "../AnalysisOptionsPanel";
import { policySummary } from "../reportUtils";
import type { AnalysisOptions, Report } from "../types";
import { TrustDetails } from "./TrustDetails";

export function CountingPolicyCard({
  report,
  onEditOptions,
  onSelectProfile,
  disabled,
}: {
  report: Report;
  onEditOptions?: () => void;
  onSelectProfile?: (options: AnalysisOptions) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const policy = report.countingPolicy;
  const attributes = policy?.repositoryAttributes;
  const timestamp = new Date(report.generatedAt).toISOString().slice(0, 19).replace("T", " ");
  const activePreset = detectAnalysisPreset(report.analysisOptions);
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
        <div className="profile-switcher report-profile-switcher" role="group" aria-label={t("analysisOptions.presetsAria")}>
          <span className="profile-switcher-label">{t("analysisOptions.profile")}</span>
          <div className="profile-pills">
            {NAMED_ANALYSIS_PRESETS.map((presetId) => (
              <button
                key={presetId}
                type="button"
                className={`profile-pill ${activePreset === presetId ? "active" : ""}`}
                aria-pressed={activePreset === presetId}
                disabled={disabled || activePreset === presetId}
                title={t(`analysisOptions.presets.${presetId}.desc`)}
                onClick={() => onSelectProfile({ ...ANALYSIS_PRESETS[presetId] })}
              >
                {t(`analysisOptions.presets.${presetId}.label`)}
              </button>
            ))}
            {activePreset === "custom" ? (
              <span className="profile-pill active custom-badge">{t("analysisOptions.presets.custom.label")}</span>
            ) : null}
          </div>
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

export { comparePolicies } from "../../functions/counting-policy.js";
