// The standalone growth-replay page: /growth/:owner/:repo. A focused view of
// the "Watch this repo grow" animation for sharing and embedding — the same
// GrowthSection the report page renders, fed by the canonical (SEO) report so
// the URL works without running an analysis first. Client-routed like the
// other tool pages; edge SSR for this route remains a v2 item (plan §12).
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link } from "lucide-react";
import { fetchCanonicalReport, fetchRepoHistory } from "../api";
import { GrowthSkeleton } from "../growth/GrowthSkeleton";
import { MarketingShell } from "../growth/MarketingShell";
import { GrowthSection } from "../report/GrowthSection";

// Percent-encoding in a shared URL can be malformed (a stray "%"), and
// decodeURIComponent throws a URIError on it. An undecodable segment is not a
// route the page can resolve anyway, so it collapses to "" and the page says
// "unavailable" instead of crashing the render.
function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return "";
  }
}

export function GrowthPage({ path }: { path: string }) {
  const { t } = useTranslation();
  const segments = path.slice("/growth/".length).split("/").filter(Boolean).map(safeDecode);
  const [owner = "", repo = ""] = segments;
  const valid = segments.length === 2 && owner.length > 0 && repo.length > 0;

  const canonical = useQuery({
    queryKey: ["canonical-report", "github", owner, repo],
    queryFn: ({ signal }) => fetchCanonicalReport("github", owner, repo, signal),
    staleTime: 60 * 1000,
    retry: false,
    enabled: valid,
  });

  // Start repo-history in parallel with canonical-report instead of waiting
  // for GrowthSection to mount; React Query shares this key with GrowthSection.
  useQuery({
    queryKey: ["repo-history", "github", owner, repo],
    queryFn: ({ signal }) => fetchRepoHistory("github", owner, repo, signal),
    staleTime: 60 * 1000,
    retry: false,
    enabled: valid,
  });

  useEffect(() => {
    // Matches the edge route's SSR title (growthPageResponse) so the client
    // page and a full page load agree on the document title.
    document.title = valid ? `${owner}/${repo} code growth replay | OctoCounts` : "Growth · OctoCounts";
  }, [valid, owner, repo]);

  return (
    <MarketingShell>
      <header className="growth-page-head">
        <h1 className="runner-repo">{valid ? `${owner}/${repo}` : "Growth"}</h1>
        {valid ? (
          <a className="copybtn growth-page-report-link" href={`/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`}>
            <Link size={13} aria-hidden="true" /> {t("growth.animation.fullReport")}
          </a>
        ) : null}
      </header>
      {!valid ? (
        <p className="growth-empty" role="alert">{t("growth.animation.unavailable")}</p>
      ) : canonical.isLoading ? (
        <GrowthSkeleton label={t("growth.animation.loadingHistory")} />
      ) : canonical.data ? (
        <GrowthSection report={canonical.data} />
      ) : (
        <div className="growth-empty">
          <p>{t("growth.animation.unavailable")}</p>
          {canonical.isError ? (
            <button className="copybtn" type="button" onClick={() => void canonical.refetch()}>
              {t("error.retry")}
            </button>
          ) : null}
        </div>
      )}
    </MarketingShell>
  );
}
