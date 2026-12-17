import { ArrowLeftRight, Loader2, Play, Clipboard } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { analyzeAndWait, fetchJson } from "./api";
import { parsePublicRepo } from "./badges";
import { AnalyticsEvents, providerFromRepoUrl, trackEvent } from "./analytics";
import { defaultRefName, defaultRepoUrl } from "./constants";
import { copyText, formatNumber, languageColor, visibleLanguageColor } from "./reportUtils";
import { useScheme } from "./scheme";
import { ShareButtons } from "./ShareButtons";
import { useCopyFeedback } from "./useCopyFeedback";
import { AnalysisOptionsPanel, canonicalAnalysisOptions, parseAnalysisOptions } from "./AnalysisOptionsPanel";
import { comparePolicies } from "../functions/counting-policy.js";
import "./styles/compare.css";
import type { AnalysisOptions, Report } from "./types";

// Compare (two repos) and Diff (two refs of one repo) share one panel layout,
// one status machine, and one results table. Extracted from main.tsx so the
// marketing pages can lazy-load them without pulling the whole app.

export function CompareRepos({ showHelp = true }: { showHelp?: boolean }) {
  const { t } = useTranslation();
  const initialCompare = useMemo(() => initialCompareFromLocation(), []);
  const [leftRepo, setLeftRepo] = useState(initialCompare.leftRepo);
  const [leftRef, setLeftRef] = useState(initialCompare.leftRef);
  const [rightRepo, setRightRepo] = useState(initialCompare.rightRepo);
  const [rightRef, setRightRef] = useState(initialCompare.rightRef);
  const [leftReport, setLeftReport] = useState<Report | null>(null);
  const [rightReport, setRightReport] = useState<Report | null>(null);
  const [compareStatus, setCompareStatus] = useState<"idle" | "running" | "completed" | "failed" | "cancelled">("idle");
  const [compareError, setCompareError] = useState("");
  const [failedSide, setFailedSide] = useState<"left" | "right" | null>(null);
  const errorId = useId();
  const [completedShareUrl, setCompletedShareUrl] = useState<string | null>(null);
  // "copied"/"failed" resets after ~2s and whenever the share URL changes, so
  // the button never claims the previous result was copied.
  const [copyFeedback, reportCopy] = useCopyFeedback(completedShareUrl ?? "");
  const operation = useRef<number>(0);
  const activeRequest = useRef<AbortController | null>(null);
  const [options, setOptions] = useState<AnalysisOptions>(() => parseAnalysisOptions(new URLSearchParams(window.location.search).get("analysis")) ?? canonicalAnalysisOptions);
  const [optionsKey, setOptionsKey] = useState(0);
  const [completedDraft, setCompletedDraft] = useState("");
  useEffect(() => () => activeRequest.current?.abort(), []);


  const runCompare = async (countingOptions = options) => {
    const run = operation.current + 1;
    operation.current = run;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const snapshot = { leftRepo: leftRepo.trim(), leftRef: leftRef.trim(), rightRepo: rightRepo.trim(), rightRef: rightRef.trim() };
    trackEvent("compare_run", { mode: "repos", leftProvider: providerFromRepoUrl(snapshot.leftRepo), rightProvider: providerFromRepoUrl(snapshot.rightRepo) });
    setCompareStatus("running");
    setCompareError("");
    setFailedSide(null);
    if (!parsePublicRepo(snapshot.leftRepo) || !parsePublicRepo(snapshot.rightRepo)) {
      setFailedSide(!parsePublicRepo(snapshot.leftRepo) ? "left" : "right");
      setCompareError(t("error.invalidUrl"));
      setCompareStatus("failed");
      return;
    }
    try {
      const [left, right] = await Promise.all([
        analyzeAndWait({ repoUrl: snapshot.leftRepo, refName: snapshot.leftRef, options: countingOptions, signal: controller.signal }).catch((error) => {
          if (run === operation.current && !controller.signal.aborted) setFailedSide((current) => current ?? "left");
          throw error;
        }),
        analyzeAndWait({ repoUrl: snapshot.rightRepo, refName: snapshot.rightRef, options: countingOptions, signal: controller.signal }).catch((error) => {
          if (run === operation.current && !controller.signal.aborted) setFailedSide((current) => current ?? "right");
          throw error;
        }),
      ]);
      if (run !== operation.current) return;
      setLeftReport(left);
      setRightReport(right);
      setCompletedShareUrl(buildCompareUrl(snapshot.leftRepo, snapshot.rightRepo, left.commitSha, right.commitSha, countingOptions, left.id, right.id));
      setCompletedDraft(buildCompareUrl(snapshot.leftRepo, snapshot.rightRepo, snapshot.leftRef, snapshot.rightRef, countingOptions));
      setCompareStatus("completed");
    } catch (error) {
      if (run !== operation.current) return;
      controller.abort();
      setCompareError(error instanceof Error && !(error instanceof TypeError) ? error.message : t("error.requestFailed"));
      setCompareStatus("failed");
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const leftId = params.get("leftReportId");
    const rightId = params.get("rightReportId");
    if (!leftId && !rightId) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    const run = ++operation.current;
    setCompareStatus("running");
    if (!leftId || !rightId) { setCompareStatus("failed"); setCompareError(t("compare.snapshotUnavailable")); return; }
    Promise.all([fetchJson<Report>(`/api/reports/${encodeURIComponent(leftId)}`, { signal: controller.signal }), fetchJson<Report>(`/api/reports/${encodeURIComponent(rightId)}`, { signal: controller.signal })])
      .then(([left, right]) => {
        if (run !== operation.current) return;
        const nextOptions = parseAnalysisOptions(params.get("analysis")) ?? left.analysisOptions ?? canonicalAnalysisOptions;
        setLeftReport(left); setRightReport(right);
        setOptions(nextOptions); setOptionsKey((key) => key + 1);
        setCompletedShareUrl(window.location.href);
        setCompletedDraft(buildCompareUrl(leftRepo, rightRepo, leftRef, rightRef, nextOptions));
        setCompareStatus("completed");
      }).catch(() => { if (run === operation.current && !controller.signal.aborted) { setCompareStatus("failed"); setCompareError(t("compare.snapshotUnavailable")); controller.abort(); } });
    return () => controller.abort();
  }, []);

  return (
    <div className="compare-panel">
      {showHelp ? <p className="compare-help">{t("compare.help")}</p> : null}
      <form className="compare-form" onSubmit={(event) => { event.preventDefault(); void runCompare(); }}>
        <CompareInput name="left" errorId={failedSide === "left" ? errorId : undefined} invalid={compareStatus === "failed" && failedSide === "left"} label={t("compare.leftRepo")} repo={leftRepo} refName={leftRef} setRepo={setLeftRepo} setRef={setLeftRef} />
        <button
          type="button"
          className="copybtn compare-swap"
          aria-label={t("compare.swapAria")}
          title={t("compare.swapAria")}
          onClick={() => {
            setLeftRepo(rightRepo);
            setRightRepo(leftRepo);
            setLeftRef(rightRef);
            setRightRef(leftRef);
          }}
        >
          <ArrowLeftRight size={16} aria-hidden="true" />
        </button>
        <CompareInput name="right" errorId={failedSide === "right" ? errorId : undefined} invalid={compareStatus === "failed" && failedSide === "right"} label={t("compare.rightRepo")} repo={rightRepo} refName={rightRef} setRepo={setRightRepo} setRef={setRightRef} />
        <div className="compare-run">
          {compareStatus === "running" ? <button type="button" className="copybtn" onClick={() => { ++operation.current; activeRequest.current?.abort(); setCompareStatus("cancelled"); }}>{t("runner.cancel")}</button> : null}
          <button className="btn" disabled={compareStatus === "running"}>
            {compareStatus === "running" ? <Loader2 className="spin" size={15} /> : <Play size={15} />}
            {t("compare.run")}
          </button>
        </div>
      </form>
      <AnalysisOptionsPanel key={optionsKey} options={options} setOptions={setOptions} defaults={canonicalAnalysisOptions} />
      <div className="compare-share-row">
        <code>{completedShareUrl ?? t("compare.resultPending")}</code>
        <button className="copybtn" type="button" disabled={!completedShareUrl} onClick={() => { if (completedShareUrl) void copyCompareUrl(completedShareUrl).then((copied) => reportCopy(copied ? "copied" : "failed")); }}>
          <Clipboard size={14} />
          {copyFeedback === "copied" ? t("reportCta.copied") : copyFeedback === "failed" ? t("reportCta.copyFailedShort") : t("compare.copyUrl")}
        </button>
      </div>
      {compareStatus === "running" ? <div className="compare-status" role="status"><Loader2 className="spin" size={13} aria-hidden="true" /> {t("compare.running")}</div> : null}
      {compareStatus === "cancelled" ? <p className="compare-cancelled" role="status">{t("compare.cancelled")}</p> : null}
      {compareStatus === "failed" ? (
        <div className="compare-error" role="alert" id={errorId}>
          <div>{failedSide ? <strong>{t(failedSide === "left" ? "compare.leftRepo" : "compare.rightRepo")}: </strong> : null}{compareError}<p>{t("errorHelp.default")}</p></div>
          <button type="button" className="copybtn retry-btn" onClick={() => void runCompare()}>{t("error.retry")}</button>
        </div>
      ) : null}
      {completedShareUrl && completedDraft !== buildCompareUrl(leftRepo, rightRepo, leftRef, rightRef, options) ? <p className="draft-notice" role="status">{t("compare.draftChanged")}</p> : null}
      {leftReport && rightReport && completedShareUrl ? <CompareResults left={leftReport} right={rightReport} shareUrl={completedShareUrl} sharePlacement="compare" running={compareStatus === "running"} onAlign={() => { const next = leftReport.countingPolicy ? leftReport.analysisOptions : canonicalAnalysisOptions; setOptions(next); setOptionsKey((key) => key + 1); void runCompare(next); }} /> : null}
    </div>
  );
}

async function copyCompareUrl(url: string) {
  const copied = await copyText(url);
  if (copied) trackEvent(AnalyticsEvents.shareClicked, { share_type: "compare_url" });
  return copied;
}

function CompareInput({
  name,
  errorId,
  invalid,
  label,
  repo,
  refName,
  setRepo,
  setRef,
}: {
  name: string;
  errorId?: string;
  /** Marks both inputs of the failed side (aria-invalid + invalid border). */
  invalid?: boolean;
  label: string;
  repo: string;
  refName: string;
  setRepo: (value: string) => void;
  setRef: (value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <fieldset className="compare-field">
      <legend>{label}</legend>
      <label>
        <span>{t("compare.repoUrl")}</span>
        <input name={`${name}Repo`} aria-describedby={errorId} aria-invalid={invalid || undefined} value={repo} onChange={(event) => setRepo(event.target.value)} placeholder="https://github.com/owner/repo" />
      </label>
      <label>
        <span>{t("compare.ref")}</span>
        <input name={`${name}Ref`} aria-describedby={errorId} aria-invalid={invalid || undefined} value={refName} onChange={(event) => setRef(event.target.value)} placeholder={t("compare.refPlaceholder")} />
      </label>
    </fieldset>
  );
}

export function DiffRefs({ showHelp = true }: { showHelp?: boolean }) {
  const { t } = useTranslation();
  const initialDiff = useMemo(() => initialDiffFromLocation(), []);
  const [completedShareUrl, setCompletedShareUrl] = useState<string | null>(null);
  // "copied"/"failed" resets after ~2s and whenever the share URL changes.
  const [copyFeedback, reportCopy] = useCopyFeedback(completedShareUrl ?? "");
  const [repo, setRepo] = useState(initialDiff.repo);
  const [baseRef, setBaseRef] = useState(initialDiff.base);
  const [headRef, setHeadRef] = useState(initialDiff.head);
  const [baseReport, setBaseReport] = useState<Report | null>(null);
  const [headReport, setHeadReport] = useState<Report | null>(null);
  const [status, setStatus] = useState<"idle" | "running" | "completed" | "failed" | "cancelled">("idle");
  const [error, setError] = useState("");
  const [failedSide, setFailedSide] = useState<"repo" | "base" | "head" | null>(null);
  const errorId = useId();
  const operation = useRef<number>(0);
  const activeRequest = useRef<AbortController | null>(null);
  const [options, setOptions] = useState<AnalysisOptions>(() => parseAnalysisOptions(new URLSearchParams(window.location.search).get("analysis")) ?? canonicalAnalysisOptions);
  const [optionsKey, setOptionsKey] = useState(0);
  const [completedDraft, setCompletedDraft] = useState("");
  useEffect(() => () => activeRequest.current?.abort(), []);


  const runDiff = async (countingOptions = options) => {
    const run = operation.current + 1;
    operation.current = run;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const snapshot = { repo: repo.trim(), base: baseRef.trim(), head: headRef.trim() };
    trackEvent("compare_run", { mode: "diff", provider: providerFromRepoUrl(snapshot.repo) });
    setStatus("running");
    setError("");
    setFailedSide(null);
    if (!parsePublicRepo(snapshot.repo)) {
      setFailedSide("repo");
      setError(t("error.invalidUrl"));
      setStatus("failed");
      return;
    }
    try {
      const [base, head] = await Promise.all([
        analyzeAndWait({ repoUrl: snapshot.repo, refName: snapshot.base, options: countingOptions, signal: controller.signal }).catch((error) => {
          if (run === operation.current && !controller.signal.aborted) setFailedSide((current) => current ?? "base");
          throw error;
        }),
        analyzeAndWait({ repoUrl: snapshot.repo, refName: snapshot.head, options: countingOptions, signal: controller.signal }).catch((error) => {
          if (run === operation.current && !controller.signal.aborted) setFailedSide((current) => current ?? "head");
          throw error;
        }),
      ]);
      if (run !== operation.current) return;
      setBaseReport(base);
      setHeadReport(head);
      setCompletedShareUrl(buildDiffUrl(snapshot.repo, base.commitSha, head.commitSha, countingOptions, base.id, head.id));
      setCompletedDraft(buildDiffUrl(snapshot.repo, snapshot.base, snapshot.head, countingOptions));
      setStatus("completed");
    } catch (err) {
      if (run !== operation.current) return;
      controller.abort();
      setStatus("failed");
      setError(err instanceof Error && !(err instanceof TypeError) ? err.message : t("error.requestFailed"));
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const leftId = params.get("baseReportId");
    const rightId = params.get("headReportId");
    if (!leftId && !rightId) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    const run = ++operation.current;
    setStatus("running");
    if (!leftId || !rightId) { setStatus("failed"); setError(t("compare.snapshotUnavailable")); return; }
    Promise.all([fetchJson<Report>(`/api/reports/${encodeURIComponent(leftId)}`, { signal: controller.signal }), fetchJson<Report>(`/api/reports/${encodeURIComponent(rightId)}`, { signal: controller.signal })])
      .then(([left, right]) => {
        if (run !== operation.current) return;
        const nextOptions = parseAnalysisOptions(params.get("analysis")) ?? left.analysisOptions ?? canonicalAnalysisOptions;
        setBaseReport(left); setHeadReport(right);
        setOptions(nextOptions); setOptionsKey((key) => key + 1);
        setCompletedShareUrl(window.location.href);
        setCompletedDraft(buildDiffUrl(repo, baseRef, headRef, nextOptions));
        setStatus("completed");
      }).catch(() => { if (run === operation.current && !controller.signal.aborted) { setStatus("failed"); setError(t("compare.snapshotUnavailable")); controller.abort(); } });
    return () => controller.abort();
  }, []);

  return (
    <div className="compare-panel diff-panel">
      {showHelp ? <p className="compare-help">{t("diff.help")}</p> : null}
      <form className="compare-form diff-form" onSubmit={(event) => { event.preventDefault(); void runDiff(); }}>
        <fieldset className="compare-field">
          <legend>{t("diff.repo")}</legend>
          <label>
            <span>{t("compare.repoUrl")}</span>
            <input name="repo" aria-describedby={failedSide === "repo" ? errorId : undefined} aria-invalid={status === "failed" && failedSide === "repo" || undefined} value={repo} onChange={(event) => setRepo(event.target.value)} placeholder="https://github.com/owner/repo" />
          </label>
        </fieldset>
        <fieldset className="compare-field">
          <legend>{t("diff.refs")}</legend>
          <label>
            <span>{t("diff.base")}</span>
            <input name="baseRef" aria-describedby={failedSide === "base" ? errorId : undefined} aria-invalid={status === "failed" && failedSide === "base" || undefined} value={baseRef} onChange={(event) => setBaseRef(event.target.value)} placeholder={t("diff.base")} />
          </label>
          <label>
            <span>{t("diff.head")}</span>
            <input name="headRef" aria-describedby={failedSide === "head" ? errorId : undefined} aria-invalid={status === "failed" && failedSide === "head" || undefined} value={headRef} onChange={(event) => setHeadRef(event.target.value)} placeholder={t("diff.head")} />
          </label>
        </fieldset>
        <div className="compare-run">
          {status === "running" ? <button type="button" className="copybtn" onClick={() => { ++operation.current; activeRequest.current?.abort(); setStatus("cancelled"); }}>{t("runner.cancel")}</button> : null}
          <button className="btn" disabled={status === "running"}>
            {status === "running" ? <Loader2 className="spin" size={15} /> : <Play size={15} />}
            {t("diff.run")}
          </button>
        </div>
      </form>
      <AnalysisOptionsPanel key={optionsKey} options={options} setOptions={setOptions} defaults={canonicalAnalysisOptions} />
      <div className="compare-share-row">
        <code>{completedShareUrl ?? t("diff.resultPending")}</code>
        <button className="copybtn" type="button" disabled={!completedShareUrl} onClick={() => { if (completedShareUrl) void copyText(completedShareUrl).then((copied) => { if (copied) trackEvent(AnalyticsEvents.shareClicked, { share_type: "diff_url" }); reportCopy(copied ? "copied" : "failed"); }); }}>
          <Clipboard size={14} />
          {copyFeedback === "copied" ? t("reportCta.copied") : copyFeedback === "failed" ? t("reportCta.copyFailedShort") : t("compare.copyUrl")}
        </button>
      </div>
      {status === "running" ? <div className="compare-status" role="status"><Loader2 className="spin" size={13} aria-hidden="true" /> {t("compare.running")}</div> : null}
      {status === "cancelled" ? <p className="compare-cancelled" role="status">{t("compare.cancelled")}</p> : null}
      {status === "failed" ? (
        <div className="compare-error" role="alert" id={errorId}>
          <div>{failedSide ? <strong>{t(`diff.${failedSide}`)}: </strong> : null}{error}<p>{t("errorHelp.default")}</p></div>
          <button type="button" className="copybtn retry-btn" onClick={() => void runDiff()}>{t("error.retry")}</button>
        </div>
      ) : null}
      {completedShareUrl && completedDraft !== buildDiffUrl(repo, baseRef, headRef, options) ? <p className="draft-notice" role="status">{t("compare.draftChanged")}</p> : null}
      {baseReport && headReport && completedShareUrl ? <CompareResults left={baseReport} right={headReport} shareUrl={completedShareUrl} sharePlacement="diff" running={status === "running"} onAlign={() => { const next = baseReport.countingPolicy ? baseReport.analysisOptions : canonicalAnalysisOptions; setOptions(next); setOptionsKey((key) => key + 1); void runDiff(next); }} /> : null}
    </div>
  );
}

function CompareResults({ left, right, shareUrl, sharePlacement, running, onAlign }: { left: Report; right: Report; shareUrl: string; sharePlacement: string; running: boolean; onAlign: () => void }) {
  const { t } = useTranslation();
  const scheme = useScheme();
  const topLeft = left.languages[0]?.name ?? t("charts.noData");
  const topRight = right.languages[0]?.name ?? t("charts.noData");
  // Header labels name the actual repositories (and pinned refs), not the
  // generic "Left"/"Right" — the table reads standalone when screens announce
  // or when it is quoted out of context.
  const leftName = `${left.repository.owner}/${left.repository.name}${left.refName ? ` @ ${left.refName}` : ""}`;
  const rightName = `${right.repository.owner}/${right.repository.name}${right.refName ? ` @ ${right.refName}` : ""}`;
  const rows = [
    { label: t("summary.files"), left: left.total.files, right: right.total.files },
    { label: t("summary.lines"), left: left.total.lines, right: right.total.lines },
    { label: t("summary.code"), left: left.total.code, right: right.total.code },
    { label: t("summary.comments"), left: left.total.comments, right: right.total.comments },
    { label: t("summary.blanks"), left: left.total.blanks, right: right.total.blanks },
    { label: t("compare.languages"), left: left.languages.length, right: right.languages.length },
  ];
  const languageRows = compareLanguages(left, right).slice(0, 8);
  const policy = comparePolicies(left, right);

  return (
    <div className="compare-results">
      <div className={`compare-policy ${policy.status}`} role="status">
        <strong>{t(`compare.policy.${policy.status}`)}</strong>
        {policy.differences.length ? <ul>{policy.differences.map((difference) => <li key={difference.key}>{t(`compare.policyFields.${difference.key}`)}: <code>{difference.left}</code> → <code>{difference.right}</code></li>)}</ul> : null}
        {left.countingPolicy?.repositoryAttributes.status !== "off" && left.countingPolicy ? <p>{t("compare.repositoryDeclarations")}</p> : null}
        {policy.status !== "same" ? <button className="copybtn" type="button" disabled={running} onClick={onAlign}>{t("compare.alignPolicy")}</button> : null}
      </div>
      {sharePlacement === "diff" ? <p className="compare-help">{t("diff.netChange")}</p> : null}
      <div className="compare-head">
        <div>
          <span>{left.repository.owner}/{left.repository.name}</span>
          <small>{left.refName || t("compare.defaultRef")} · {left.commitSha.slice(0, 12)}</small>
          <strong>{topLeft}</strong>
        </div>
        <div>
          <span>{right.repository.owner}/{right.repository.name}</span>
          <small>{right.refName || t("compare.defaultRef")} · {right.commitSha.slice(0, 12)}</small>
          <strong>{topRight}</strong>
        </div>
      </div>
      {/* tabIndex makes the horizontally scrollable region reachable and
          scrollable from the keyboard; the label names it for assistive tech. */}
      <div className="compare-table-wrap" role="region" aria-label={t("compare.tableRegionAria")} tabIndex={0}>
        <table className="compare-table">
          <thead>
            <tr>
              <th>{t("compare.metric")}</th>
              <th>{leftName}</th>
              <th>{rightName}</th>
              <th>{t("compare.delta")} = {rightName} − {leftName}</th>
              <th>{t("compare.percentChange")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <td>{row.label}</td>
                <td>{formatNumber(row.left)}</td>
                <td>{formatNumber(row.right)}</td>
                <td className={row.right - row.left >= 0 ? "pos" : "neg"}>{formatSignedNumber(row.right - row.left)}</td>
                <td>{row.left === 0 ? row.right === 0 ? "0%" : t("compare.newValue") : `${row.right > row.left ? "+" : ""}${(((row.right - row.left) / row.left) * 100).toFixed(1)}%`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="compare-language-grid">
        {/* Column header row: names the repositories each per-language number
            belongs to, so the grid reads standalone like the table above. */}
        <div className="compare-lang-head">
          <span />
          <span>{t("compare.languageColumn")}</span>
          <span>{leftName}</span>
          <span>{rightName}</span>
          <span>{t("compare.delta")}</span>
        </div>
        {languageRows.length === 0 ? <p className="compare-help">{t("compare.noSharedLanguages")}</p> : null}
        {languageRows.map((row) => (
          <div className="compare-lang" key={row.name}>
            <span className="key-sw" style={{ background: visibleLanguageColor(languageColor(row.name), scheme) }} />
            <strong>{row.name}</strong>
            <span>{formatNumber(row.left)}</span>
            <span>{formatNumber(row.right)}</span>
            <em className={row.delta >= 0 ? "pos" : "neg"}>{formatSignedNumber(row.delta)}</em>
          </div>
        ))}
      </div>
      <ShareButtons
        url={shareUrl}
        text={t("share.compareText", { left: `${left.repository.owner}/${left.repository.name}`, right: `${right.repository.owner}/${right.repository.name}` })}
        placement={sharePlacement}
      />
    </div>
  );
}

function compareLanguages(left: Report, right: Report) {
  const names = new Set([...left.languages.map((row) => row.name), ...right.languages.map((row) => row.name)]);
  return [...names]
    .map((name) => {
      const leftCode = left.languages.find((row) => row.name === name)?.stats.code ?? 0;
      const rightCode = right.languages.find((row) => row.name === name)?.stats.code ?? 0;
      return { name, left: leftCode, right: rightCode, delta: rightCode - leftCode };
    })
    .sort((a, b) => Math.max(b.left, b.right) - Math.max(a.left, a.right));
}

function formatSignedNumber(value: number) {
  if (value === 0) return "0";
  return `${value > 0 ? "+" : "-"}${formatNumber(Math.abs(value))}`;
}

function initialCompareFromLocation() {
  if (window.location.pathname.startsWith("/compare/")) {
    // Curated comparison pages (functions/[[path]].js) embed the pair as JSON.
    const prefill = curatedComparePrefill();
    return {
      leftRepo: prefill?.left || defaultRepoUrl,
      leftRef: prefill?.leftRef || "",
      rightRepo: prefill?.right || "https://github.com/tokio-rs/axum",
      rightRef: prefill?.rightRef || "",
    };
  }
  if (window.location.pathname !== "/compare") {
    return {
      leftRepo: defaultRepoUrl,
      leftRef: "",
      rightRepo: "https://github.com/tokio-rs/axum",
      rightRef: "",
    };
  }
  const params = new URLSearchParams(window.location.search);
  return {
    leftRepo: params.get("left") || defaultRepoUrl,
    leftRef: params.get("leftRef") ?? "",
    rightRepo: params.get("right") || "https://github.com/tokio-rs/axum",
    rightRef: params.get("rightRef") || "",
  };
}

function curatedComparePrefill(): { left?: string; right?: string; leftRef?: string; rightRef?: string } | null {
  const element = document.getElementById("octocounts-compare-prefill");
  if (!element?.textContent) return null;
  try {
    return JSON.parse(element.textContent) as { left?: string; right?: string; leftRef?: string; rightRef?: string };
  } catch {
    return null;
  }
}

function initialDiffFromLocation() {
  if (window.location.pathname !== "/diff") {
    return { repo: defaultRepoUrl, base: defaultRefName, head: "main" };
  }
  const params = new URLSearchParams(window.location.search);
  return {
    repo: params.get("repo") || defaultRepoUrl,
    base: params.get("base") || defaultRefName,
    head: params.get("head") || "main",
  };
}

function buildCompareUrl(leftRepo: string, rightRepo: string, leftRef: string, rightRef: string, options: AnalysisOptions, leftReportId?: string, rightReportId?: string) {
  const params = new URLSearchParams({ left: leftRepo.trim(), right: rightRepo.trim() });
  if (leftRef.trim()) params.set("leftRef", leftRef.trim());
  if (rightRef.trim()) params.set("rightRef", rightRef.trim());
  params.set("analysis", JSON.stringify(options));
  if (leftReportId) params.set("leftReportId", leftReportId);
  if (rightReportId) params.set("rightReportId", rightReportId);
  return `${window.location.origin}/compare?${params.toString()}`;
}

function buildDiffUrl(repo: string, base: string, head: string, options: AnalysisOptions, baseReportId?: string, headReportId?: string) {
  const params = new URLSearchParams({ repo: repo.trim(), base: base.trim(), head: head.trim() });
  params.set("analysis", JSON.stringify(options));
  if (baseReportId) params.set("baseReportId", baseReportId);
  if (headReportId) params.set("headReportId", headReportId);
  return `${window.location.origin}/diff?${params.toString()}`;
}
