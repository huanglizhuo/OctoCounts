// Report-page share surface: the one-click share targets and the
// badge-markdown / embed-iframe copies. (The card preview that used to live
// here was retired — the growth finale frame now doubles as the share card,
// see exportGrowthPng. The sticky-bar PNG export still captures an offscreen
// ShareTickerCard below the fold in Runner.tsx.) The primary copy-URL action
// and the compare/diff/citation/badges links live in the ReportActions bar.
import React, { useEffect, useRef, useState } from "react";
import { Clipboard } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AnalyticsEvents, trackEvent } from "../analytics";
import { buildBadgeUrl, buildEmbedSnippet, buildEmbedUrl, buildPublicReportUrl, buildReportBadgeUrl, SlocHistoryChartEmbed } from "../badges";
import { ShareButtons } from "../ShareButtons";
import { copyText, formatNumber, formatPercent, normalizedProvider, policySummary, tickerRows, visibleLanguageColor } from "../reportUtils";
import type { Report } from "../types";
import { StarBadge, buildSnapshotReportUrl, useCopied } from "./shared";
import "../styles/badges.css";
import "../styles/share.css";

// The "Share & embed" surface: the one-click share targets plus the
// badge-markdown / embed-iframe copies. (The old card preview lived here too;
// it was retired in favor of the growth finale frame, which doubles as the
// share card — see exportGrowthPng. Runner still captures an offscreen
// ShareTickerCard for the sticky-bar PNG export.)
export function ShareSection({ report }: { report: Report }) {
  const { t } = useTranslation();
  useEffect(() => {
    if (window.location.hash === "#readme-badge") document.getElementById("readme-badge")?.focus();
  }, []);
  const isGitHub = normalizedProvider(report) === "github";
  const copied = useCopied();
  const [copyFeedback, setCopyFeedback] = useState<"copied" | "failed" | null>(null);
  const [manualCopyValue, setManualCopyValue] = useState<string | null>(null);
  const feedbackTimer = useRef<number | null>(null);
  useEffect(() => () => { if (feedbackTimer.current !== null) window.clearTimeout(feedbackTimer.current); }, []);
  const [shareMode, setShareMode] = useState<"snapshot" | "live">("snapshot");
  const [badgeMode, setBadgeMode] = useState<"snapshot" | "live">("live");
  const liveUrl = buildPublicReportUrl(report.repository.owner, report.repository.name, report.refName);
  const shareUrl = shareMode === "snapshot" ? buildSnapshotReportUrl(report) : liveUrl;
  const badgeUrl = badgeMode === "snapshot"
    ? report.id ? buildReportBadgeUrl(report.id) : ""
    : buildBadgeUrl(report.repository.owner, report.repository.name, report.refName, "summary", "");
  const badgeMarkdown = badgeUrl ? `[![OctoCounts](${badgeUrl})](${badgeMode === "snapshot" ? buildSnapshotReportUrl(report) : liveUrl})` : "";
  const runCopy = async (action: () => Promise<boolean>, fallbackValue?: string) => {
    const ok = await action();
    setCopyFeedback(ok ? "copied" : "failed");
    setManualCopyValue(ok ? null : fallbackValue ?? null);
    // Feedback auto-clears on the same cadence as useCopied()'s timer — a
    // stuck "copied"/"failed" line reads as a persistent state, not a
    // transient result.
    if (feedbackTimer.current !== null) window.clearTimeout(feedbackTimer.current);
    feedbackTimer.current = window.setTimeout(() => setCopyFeedback(null), 1800);
  };

  // The embed snippet the embed button copies, also used as the
  // manual-copy fallback when the clipboard rejects the write.
  const embedSnippet = () => {
    const provider = normalizedProvider(report);
    const embedUrl = new URL(buildEmbedUrl(provider, report.repository.owner, report.repository.name, shareMode === "snapshot" ? report.id : undefined));
    if (shareMode === "live") embedUrl.searchParams.set("ref", report.refName);
    return buildEmbedSnippet(embedUrl.href);
  };

  const copyBadge = async () => {
    if (!isGitHub || !badgeMarkdown) return false;
    const ok = await copyText(badgeMarkdown);
    if (ok) { copied.showCopied(badgeMarkdown); trackEvent(AnalyticsEvents.badgeMarkdownCopied, { provider: "github", placement: "report_utility" }); }
    return ok;
  };

  const copyEmbed = async () => {
    const provider = normalizedProvider(report);
    const ok = await copyText(embedSnippet());
    if (ok) { copied.showCopied("embed"); trackEvent(AnalyticsEvents.embedSnippetCopied, { provider, placement: "report_utility" }); }
    return ok;
  };

  return (
    <section id="share-showcase" className="share-showcase" aria-label={t("reportCta.ariaLabel")}>
      <div className="share-showcase-head">
        {/* An h2, styled exactly like the old <strong>: the section needs a
            real heading for the document outline (h3s follow inside). */}
        <h2 className="share-showcase-title">{t("reportCta.title")}</h2>
        <span>{t("reportCta.subtitle")}</span>
      </div>
      <div className="share-showcase-body">
        {isGitHub ? (
          <section id="readme-badge" className="report-badge" tabIndex={-1} aria-label={t("reportActions.addBadge")}>
            <h3>{t("reportActions.addBadge")}</h3>
            <label className="share-mode">
              <span>{t("reportCta.badgeMode")}</span>
              <select aria-label={t("reportCta.badgeMode")} value={badgeMode} onChange={(event) => {
                setBadgeMode(event.target.value as "snapshot" | "live");
                setCopyFeedback(null);
                setManualCopyValue(null);
              }}>
                <option value="live">{t("reportCta.badgeLive")}</option>
                <option value="snapshot" disabled={!report.id}>{t("reportCta.snapshot")}</option>
              </select>
              <small>{t(badgeMode === "snapshot" ? "reportCta.badgeSnapshotNote" : "reportCta.badgeLiveNote")}</small>
            </label>
            {badgeUrl ? <img src={badgeUrl} alt={t("badgeBuilder.previewAlt")} width="180" height="20" loading="lazy" /> : null}
            <div className="badge-builder-output">
              <code tabIndex={0} aria-label={t("badgeBuilder.markdownAria")}>{badgeMarkdown}</code>
              <button className="copybtn" type="button" disabled={!badgeMarkdown} onClick={() => void runCopy(copyBadge, badgeMarkdown)}>
                <Clipboard size={14} />
                {copied.copiedKey === badgeMarkdown ? t("reportCta.copied") : t("badgeBuilder.copyMarkdown")}
              </button>
            </div>
          </section>
        ) : null}
        {isGitHub ? <SlocHistoryChartEmbed owner={report.repository.owner} repo={report.repository.name} placement="report_utility" /> : null}
        <label className="share-mode"><span>{t("reportCta.shareMode")}</span><select aria-label={t("reportCta.shareMode")} value={shareMode} onChange={(event) => {
          setShareMode(event.target.value as "snapshot" | "live");
          // A mode change invalidates the copied content and any pending
          // feedback/manual-copy leftover from the previous mode.
          setCopyFeedback(null);
          setManualCopyValue(null);
        }}><option value="snapshot">{t("reportCta.snapshot")}</option><option value="live">{t("reportCta.live")}</option></select><small>{t(shareMode === "snapshot" ? "reportCta.snapshotNote" : "reportCta.liveNote")}</small></label>
        <div className="share-showcase-actions">
          <ShareButtons
            url={shareUrl}
            text={shareMode === "snapshot" ? t("share.reportText", { repo: `${report.repository.owner}/${report.repository.name}`, code: formatNumber(report.total.code) }) : t("share.liveReportText", { repo: `${report.repository.owner}/${report.repository.name}`, ref: report.refName })}
            placement="report"
          />
          <div className="row-flex">
            <button className="copybtn" type="button" disabled={shareMode === "snapshot" && !report.id} onClick={() => void runCopy(copyEmbed, embedSnippet())}>
              <Clipboard size={14} />
              {copied.copiedKey === "embed" ? t("reportCta.copied") : t("reportCta.copyEmbed")}
            </button>
          </div>
          {copyFeedback ? <span className="copy-feedback" role="status">{copyFeedback === "copied" ? t("reportCta.copied") : t("reportCta.copyFailedShort")}</span> : null}
          {manualCopyValue ? <textarea className="manual-copy utility-manual-copy" readOnly value={manualCopyValue} aria-label={t("reportCta.manualContentAria")} onFocus={(event) => event.currentTarget.select()} /> : null}
        </div>
      </div>
    </section>
  );
}

export const ShareTickerCard = React.forwardRef<HTMLDivElement, { report: Report; stars?: number | null }>(function ShareTickerCard({ report, stars }, ref) {
  const { t } = useTranslation();
  const rows = tickerRows(report).slice(0, 6);
  const hasMoreLanguages = report.languages.length > rows.length;
  const total = report.total.code + report.total.comments + report.total.blanks;
  return (
    <div className="share-card" ref={ref}>
      <div className="share-window">
        <div className="share-head">
          <div className="lights"><span className="r" /><span className="y" /><span className="g" /></div>
          <span>{t("shareCard.title")}</span>
        </div>
        <div className="share-body">
          <div className="share-kicker-row">
            <div className="share-kicker">{report.repository.owner}/{report.repository.name}</div>
            {typeof stars === "number" ? (
              <StarBadge className="share-stars" size={15} stars={stars} />
            ) : null}
          </div>
          <div className="share-ref">{report.refName} / {report.commitSha.slice(0, 12)}</div>
          <div className="share-total">
            <span>{t("shareCard.totalLoc")}</span>
            <strong>{formatNumber(report.total.lines)}</strong>
          </div>
          <div className="share-breakdown">
            <ShareStat color="var(--accent)" label={t("shareCard.labelCode")} value={report.total.code} />
            <ShareStat color="var(--accent-2)" label={t("shareCard.labelComments")} value={report.total.comments} />
            <ShareStat color="var(--violet)" label={t("shareCard.labelBlanks")} value={report.total.blanks} />
          </div>
          <div className="share-ticker">
            <div className="share-policy">{policySummary(report)} · {report.tokeiVersion} · {report.analysisKey || t("countingPolicy.unknown")}</div>
            <div className="share-ticker-list">
              {rows.map((row) => (
                <div className="share-ticker-row" key={row.label}>
                  <span>{row.label}</span>
                  <i><b style={{ width: `${row.percent}%`, background: visibleLanguageColor(row.color, "matrix") }} /></i>
                  <em>{formatNumber(row.value)}</em>
                </div>
              ))}
            </div>
            {hasMoreLanguages ? <div className="share-ticker-note">{t("shareCard.topLanguages")}</div> : null}
          </div>
          <div className="share-foot">
            <span>{t("shareCard.percentCode", { percent: formatPercent(report.total.code, total) })}</span>
            <span>{t("shareCard.generatedBy")}</span>
          </div>
        </div>
      </div>
    </div>
  );
});

function ShareStat({ color, label, value }: { color: string; label: string; value: number }) {
  return (
    <div className="share-stat">
      <span style={{ background: color }} />
      <p>{label}</p>
      <strong>{formatNumber(value)}</strong>
    </div>
  );
}
