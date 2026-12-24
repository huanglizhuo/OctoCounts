// Pure move from main.tsx — behavior unchanged.
import { useTranslation } from "react-i18next";
import { formatCompactNumber, formatNumber, isCanonicalAnalysisOptions, summaryScopeLabel } from "../reportUtils";
import type { Report, Stats } from "../types";

export function Summary({ stats, report, baselineCode }: { stats: Stats; report?: Report; baselineCode?: number | null }) {
  const { t } = useTranslation();
  // The counting-scope chip rides in the same grid (full row): the headline
  // numbers and the rules that produced them must be readable together, or
  // visitors compare this page's totals against a differently-scoped count.
  const scope = report ? summaryScopeLabel(report) : null;
  const showDelta =
    report &&
    typeof baselineCode === "number" &&
    baselineCode > 0 &&
    !isCanonicalAnalysisOptions(report.analysisOptions);
  const deltaPct = showDelta ? ((stats.code - baselineCode) / baselineCode) * 100 : 0;
  const deltaText = showDelta
    ? `${deltaPct >= 0 ? "+" : "−"}${Math.abs(deltaPct).toFixed(1)}%`
    : null;
  return (
    <div className="summary">
      <Metric label={t("summary.code")} value={stats.code} accent />
      <Metric label={t("summary.files")} value={stats.files} />
      <Metric label={t("summary.lines")} value={stats.lines} />
      <Metric label={t("summary.comments")} value={stats.comments} />
      <Metric label={t("summary.blanks")} value={stats.blanks} />
      {scope ? (
        <p className="summary-scope">
          <span>{scope}</span>
          {deltaText ? (
            <span className={`scope-delta ${deltaPct > 0 ? "up" : deltaPct < 0 ? "down" : ""}`}>
              {t("summary.vsStandard", { delta: deltaText })}
            </span>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

function Metric({ label, value, accent }: { label: string; value: number; accent?: boolean }) {
  const exact = formatNumber(value);
  return <div className={`cell ${accent ? "accent" : ""}`}><div className="lbl">{label}</div><div className="val" aria-hidden="true" title={exact}>{formatCompactNumber(value)}</div><span className="visually-hidden">{exact}</span></div>;
}
