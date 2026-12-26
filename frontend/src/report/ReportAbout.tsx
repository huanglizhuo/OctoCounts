// Crawler parity for report pages: the edge writes this capsule, insights
// paragraph, FAQ and comparison links into the pre-render HTML, but
// createRoot() discards that markup and Google indexes the rendered DOM. The
// same builders (functions/report-copy.js, compare-registry.js) render them
// here so both versions of the page say the same thing, word for word.
import { REPORT_RETENTION_TEXT, primaryLanguage, reportFaq, reportHistorySummaryText, reportInsightsText, reportPolicyText, reportSourceLinks, reportTokenEstimateText } from "../../functions/report-copy.js";
import { relatedComparisons } from "../../functions/compare-registry.js";
import { languageLeaderboardPath } from "../../functions/language-pages.js";
import type { Report } from "../types";
import "../styles/report-about.css";

// The live API payload carries no history summary; the edge embeds it in the
// page. Used only when it describes this exact report.
function ssrHistorySummary(report: Report): Report["historySummary"] {
  try {
    const summary = JSON.parse(document.getElementById("octocounts-report-summary")?.textContent ?? "null");
    return summary?.commitSha === report.commitSha && summary?.analysisKey === report.analysisKey
      && `${summary.repository?.owner}/${summary.repository?.repo}`.toLowerCase() === `${report.repository.owner}/${report.repository.name}`.toLowerCase()
      ? summary.historySummary
      : undefined;
  } catch {
    return undefined;
  }
}

export function ReportAbout({ report }: { report: Report }) {
  const copy = { ...report, repoFullName: `${report.repository.owner}/${report.repository.name}` };
  const comparisons = relatedComparisons(copy.repoFullName);
  const primary = primaryLanguage(report.languages, report.total.code);
  const leaderboardPath = primary ? languageLeaderboardPath(primary.name) : null;
  // Same links the server HTML renders under the citation: the counted
  // repository and the exact commit, built from the report's own identity.
  const source = reportSourceLinks({ provider: "github", owner: report.repository.owner, repo: report.repository.name, commitSha: report.commitSha });
  const historySummary = reportHistorySummaryText({ ...copy, historySummary: report.historySummary ?? ssrHistorySummary(report) });
  // English like the server copy it mirrors, whatever the UI language.
  return (
    <section className="report-about" lang="en" aria-labelledby="report-about-title">
      <div className="section-h">
        <h2 id="report-about-title">About this report</h2>
      </div>
      {source ? (
        <p>
          Source: <a href={source.repositoryUrl}>{copy.repoFullName} on GitHub</a> · counted commit{" "}
          <a href={source.commitUrl}>{source.shortSha}</a>
        </p>
      ) : null}
      <section>
        <h2>Repository size insights</h2>
        <p>{reportInsightsText(copy)}</p>
        {historySummary ? <p>{historySummary}</p> : null}
      </section>
      <section>
        <h2>Estimated LLM token count &amp; context window fit</h2>
        <p>{reportTokenEstimateText(copy)}</p>
        <p>Translate this estimate into concrete prompt budgets and model context windows with the <a href="/docs/github-token-counter">GitHub repository token counter guide</a>.</p>
      </section>
      <section>
        <h2>Counting rules and retention</h2>
        <p>{reportPolicyText(copy)}</p>
        <p>{REPORT_RETENTION_TEXT}</p>
      </section>
      {leaderboardPath && primary ? <p>Explore the <a href={leaderboardPath}>largest {primary.name} repositories by lines of code</a>.</p> : null}
      <p>
        See the <a href="/docs/glossary">SLOC and code metrics glossary</a> and{" "}
        <a href="/research">how test, docs, and generated-file filtering changes SLOC counts</a>.
      </p>
      {/* Matches the SSR report body: one FAQ section with an h2, questions as
          h3 — the client page used to drop the h3s in without the h2 section,
          leaving h3s directly under the section's h2-less content. */}
      <section>
        <h2>Report FAQ</h2>
        {reportFaq(copy).map((item) => (
          <div key={item.question}>
            <h3>{item.question}</h3>
            <p>{item.answer}</p>
          </div>
        ))}
      </section>
      {comparisons.length ? (
        <p>
          Related comparisons:{" "}
          {comparisons.map((entry, index) => (
            <span key={entry.slug}>
              {index ? " · " : ""}
              <a href={`/compare/${entry.slug}`}>{entry.name}</a>
            </span>
          ))}
        </p>
      ) : null}
    </section>
  );
}
