import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { MIN_RELATED_PEER_CODE_LINES } from "../../functions/report-copy.js";
import { fetchJson } from "../api";
import { trackEvent } from "../analytics";
import { formatCompactNumber, normalizedProvider } from "../reportUtils";
import type { RelatedReport, Report } from "../types";
import "../styles/similar-repos.css";

// "Similar repositories" cards under a finished report. The data comes from
// the public /api/seo/related endpoint (same feed the edge SSR embeds for
// crawlers); any failure simply hides the module. Cards are deliberately
// one-line slim — a repo name plus "top language · code size · relative
// size" — since these are detours, not destinations. The --similar modifier
// keeps the shared .growth-repo-card geometry untouched for marketing pages.
export function SimilarRepos({ report }: { report: Report }) {
  const { t } = useTranslation();
  const provider = normalizedProvider(report);
  const query = useQuery({
    queryKey: ["related-reports", provider, report.repository.owner, report.repository.name],
    initialData: () => {
      try {
        const summary = JSON.parse(document.getElementById("octocounts-report-summary")?.textContent ?? "null");
        if (String(summary?.repository?.owner ?? "").toLowerCase() !== report.repository.owner.toLowerCase()
          || String(summary?.repository?.repo ?? "").toLowerCase() !== report.repository.name.toLowerCase()
          || !Array.isArray(summary?.relatedReports)) return undefined;
        return { reports: summary.relatedReports as RelatedReport[] };
      } catch {
        return undefined;
      }
    },
    queryFn: ({ signal }) =>
      fetchJson<{ reports: RelatedReport[] }>(
        `/api/seo/related?provider=${encodeURIComponent(provider)}&owner=${encodeURIComponent(report.repository.owner)}&repo=${encodeURIComponent(report.repository.name)}`,
        { signal },
      ),
    staleTime: 60 * 60 * 1000,
    retry: 0,
  });
  // Same peer floor as the edge's SSR list, so the rendered page links the
  // same quality of peers the pre-render HTML does.
  const related = (query.data?.reports ?? []).filter((item) => item.totalCode >= MIN_RELATED_PEER_CODE_LINES).slice(0, 6);
  if (related.length === 0) return null;

  return (
    <section className="similar-repos" aria-label={t("similarRepos.ariaLabel")}>
      <div className="section-h">
        <h2>{t("similarRepos.title")}</h2>
        <span className="sub">{t("similarRepos.subtitle")}</span>
      </div>
      <div className="growth-repo-grid">
        {related.map((item) => {
          const sizeRatio = report.total.code > 0 ? (item.totalCode / report.total.code).toFixed(1) : null;
          return (
            <a
              className="growth-repo-card growth-repo-card--similar"
              href={item.publicPath}
              key={item.publicPath}
              onClick={() =>
                trackEvent("similar_repo_clicked", {
                  provider,
                  placement: "report_similar",
                  target: `${item.owner}/${item.repo}`,
                })
              }
            >
              <strong>{item.repoFullName}</strong>
              <span>
                {item.topLanguage ?? t("similarRepos.mixed")} · {formatCompactNumber(item.totalCode)} {t("similarRepos.codeLines")}
                {sizeRatio ? ` · ${sizeRatio}×` : null}
              </span>
            </a>
          );
        })}
      </div>
    </section>
  );
}
