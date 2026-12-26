import { useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import i18n from "./i18n";
import { AnalyticsEvents, providerFromRepoUrl, trackEvent } from "./analytics";
import { detectAnalysisPreset } from "./AnalysisOptionsPanel";
import type { NamedAnalysisPresetId } from "./AnalysisOptionsPanel";
import { analyzeRepository, ApiRequestError, fetchJson, localizedErrorCodeMessage } from "./api";
import { commandText, runnerStatus } from "./reportUtils";
import type { AnalysisOptions, JobRecord, PresetReports, Report } from "./types";

type AnalysisError = {
  code?: string;
  message: string;
};

type PresetCache = {
  identity: string;
  reports: PresetReports;
};

function reportIdentity(report: Report): string {
  const provider = normalizedProvider(report.repository.provider, report.repository.htmlUrl);
  return `${provider}/${report.repository.owner}/${report.repository.name}@${report.commitSha}`.toLowerCase();
}

function mergePresetCache(
  current: PresetCache | null,
  primary: Report,
  incoming?: PresetReports,
): PresetCache {
  const identity = reportIdentity(primary);
  const base: PresetReports = current && current.identity === identity ? { ...current.reports } : {};
  if (incoming) {
    for (const key of ["standard", "full-repo", "production"] as const) {
      const candidate = incoming[key];
      if (candidate && reportIdentity(candidate) === identity) {
        base[key] = candidate;
      }
    }
  }
  const preset = detectAnalysisPreset(primary.analysisOptions);
  if (preset !== "custom") {
    base[preset] = primary;
  }
  return { identity, reports: base };
}

export function useAnalysisRunner({
  repoUrl,
  refName,
  defaultRepoUrl,
  defaultRefName,
  seedReport,
  analysisOptions,
}: {
  repoUrl: string;
  refName: string;
  defaultRepoUrl: string;
  defaultRefName: string;
  seedReport: Report | null;
  analysisOptions: AnalysisOptions;
}) {
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobStartedAt, setJobStartedAt] = useState<number | null>(null);
  const [report, setReport] = useState<Report | null>(seedReport);
  const [presetCache, setPresetCache] = useState<PresetCache | null>(() =>
    seedReport ? mergePresetCache(null, seedReport) : null,
  );
  const [error, setError] = useState<AnalysisError | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [waitingMessage, setWaitingMessage] = useState<string | null>(null);
  const activeJobId = useRef<string | null>(null);
  const [lastCommand, setLastCommand] = useState(commandText(defaultRepoUrl, defaultRefName, false));
  // Network aborts are advisory: a completed request can still resolve after it
  // has been aborted. The monotonically increasing operation is the authority
  // for every state write, so an older sample/recent click cannot replace the
  // report the visitor most recently asked for.
  const operationRef = useRef(0);
  const activeController = useRef<AbortController | null>(null);
  const deadlineTimer = useRef<number | null>(null);
  const [jobOperation, setJobOperation] = useState(0);

  const jobQuery = useQuery<JobRecord>({
    queryKey: ["job", jobId],
    // Terminal polls may carry the whole report. The runner owns it after display.
    gcTime: 0,
    retry: false,
    enabled: Boolean(jobId),
    refetchInterval: (query) => {
      const data = query.state.data as JobRecord | undefined;
      if (data?.status === "completed" || data?.status === "failed") {
        return false;
      }
      return pollingInterval(Date.now() - (jobStartedAt ?? Date.now()));
    },
    // Long-poll: the backend holds each request until the job's status
    // changes or 20s elapse (its cap is 25s), so one request covers one
    // status change instead of one 1.2–5s slice. TanStack Query never
    // overlaps refetches of the same key, and the interval below becomes
    // just the gap between polls.
    queryFn: ({ signal }) => fetchJson<JobRecord>(`/api/jobs/${jobId}?wait=20&includeReport=true`, { signal: activeController.current?.signal ?? signal }),
  });

  // A new status means the next long-poll can go out at once; the interval only
  // spaces out answers that changed nothing. A status only moves forward, so
  // this cannot spin. (`refetchInterval: 0` would turn polling off instead.)
  const jobStatus = jobQuery.data?.status;
  const refetchJob = jobQuery.refetch;
  useEffect(() => {
    if (jobStatus === "queued" || jobStatus === "running") void refetchJob({ cancelRefetch: false });
  }, [jobStatus, refetchJob]);

  useEffect(() => {
    const reportId = jobQuery.data?.reportId;
    if (jobQuery.data?.status !== "completed" || !reportId || report?.id === reportId) {
      return;
    }

    const operation = jobOperation;
    let cancelled = false;
    const embedded = jobQuery.data.report;
    const incomingPresets = jobQuery.data.presetReports;
    const result = embedded?.id === reportId
      ? Promise.resolve(embedded)
      : fetchJson<Report>(`/api/reports/${reportId}`, { signal: activeController.current?.signal });
    result
      .then((nextReport) => {
        if (cancelled || operation !== operationRef.current) return;
        clearDeadline(deadlineTimer);
        setReport(nextReport);
        setPresetCache((current) => mergePresetCache(current, nextReport, incomingPresets));
        trackEvent(AnalyticsEvents.analyzeCompleted, {
          provider: normalizedProvider(nextReport.repository.provider, nextReport.repository.htmlUrl),
          cached: nextReport.cached,
          code: nextReport.total.code,
          languages: nextReport.languages.length,
        });
        setJobId(null);
        setJobStartedAt(null);
      })
      .catch((err) => {
        if (cancelled || operation !== operationRef.current) return;
        clearDeadline(deadlineTimer);
        setError(toAnalysisError(err, activeJobId.current));
        setJobId(null);
        setJobStartedAt(null);
      });

    return () => {
      cancelled = true;
    };
  }, [jobQuery.data?.status, jobQuery.data?.reportId, jobQuery.data?.report, jobQuery.data?.presetReports, report, jobOperation]);

  useEffect(() => {
    if (jobQuery.data?.status === "failed" && jobOperation === operationRef.current) {
      setError(errorMessage(jobQuery.data.error));
      clearDeadline(deadlineTimer);
      setJobId(null);
      setJobStartedAt(null);
    }
  }, [jobQuery.data, jobOperation]);

  useEffect(() => {
    if (!jobQuery.isError || jobOperation !== operationRef.current) return;
    setError(toAnalysisError(jobQuery.error, activeJobId.current));
    clearDeadline(deadlineTimer);
    setJobId(null);
    setJobStartedAt(null);
  }, [jobQuery.isError, jobQuery.error, jobOperation]);

  useEffect(() => () => { activeController.current?.abort(); clearDeadline(deadlineTimer); }, []);

  const runAnalysis = async (forceRefresh: boolean, overrides?: { repoUrl?: string; refName?: string; reportId?: string; cacheOnly?: boolean; options?: AnalysisOptions; preserveReport?: boolean }) => {
    const operation = operationRef.current + 1;
    operationRef.current = operation;
    activeController.current?.abort();
    clearDeadline(deadlineTimer);
    const controller = new AbortController();
    activeController.current = controller;
    activeJobId.current = null;
    deadlineTimer.current = window.setTimeout(() => {
      if (operation !== operationRef.current) return;
      operationRef.current += 1;
      controller.abort();
      // The "timed_out" code is what runnerStatus decodes into the timedOut
      // status; no other error path can mint it, so the deadline stays
      // distinguishable from a generic failure.
      setError({ code: "timed_out", message: i18n.t("runner.status.timedOut") + (activeJobId.current ? ` · ${i18n.t("error.resumeJob", { jobId: activeJobId.current })}` : "") });
      setJobId(null);
      setJobStartedAt(null);
      setIsSubmitting(false);
      setWaitingMessage(null);
    }, 300_000);
    if (!overrides?.reportId) {
      const url = new URL(window.location.href);
      url.searchParams.delete("reportId");
      url.searchParams.delete("analysis");
      window.history.replaceState(null, "", url);
    }
    const requestedRepoUrl = overrides?.repoUrl ?? repoUrl;
    const requestedRefName = overrides?.refName ?? refName;
    const effectiveRepoUrl = requestedRepoUrl.trim() || defaultRepoUrl;
    const effectiveRefName = requestedRefName.trim() || (requestedRepoUrl.trim() ? "" : defaultRefName);
    setError(null);
    setWaitingMessage(null);
    if (!overrides?.preserveReport) {
      setReport(null);
      setPresetCache(null);
    }
    setJobId(null);
    setJobStartedAt(null);
    setIsSubmitting(true);
    const command = commandText(effectiveRepoUrl, effectiveRefName, forceRefresh);
    setLastCommand(command);
    trackEvent(AnalyticsEvents.analyzeSubmitted, {
      provider: providerFromRepoUrl(effectiveRepoUrl),
      forceRefresh,
    });

    try {
      const result = overrides?.reportId
        ? { kind: "cached" as const, reportId: overrides.reportId, report: await fetchJson<Report>(`/api/reports/${encodeURIComponent(overrides.reportId)}`, { signal: controller.signal }) }
        : await analyzeRepository({ repoUrl: effectiveRepoUrl, refName: effectiveRefName, forceRefresh, cacheOnly: overrides?.cacheOnly, options: overrides?.options ?? analysisOptions, signal: controller.signal, onRetry: (waitMs) => { if (operation === operationRef.current) setWaitingMessage(i18n.t("error.retryAfter", { seconds: Math.ceil(waitMs / 1000) })); } });
      if (operation !== operationRef.current) return;
      if (result.kind === "cached") {
        clearDeadline(deadlineTimer);
        setReport(result.report);
        setPresetCache((current) => mergePresetCache(current, result.report, result.presetReports));
        trackEvent(AnalyticsEvents.analyzeCompleted, {
          provider: normalizedProvider(result.report.repository.provider, effectiveRepoUrl),
          cached: true,
          code: result.report.total.code,
          languages: result.report.languages.length,
        });
      } else {
        if (result.kind !== "job" || !result.jobId) throw new Error(i18n.t("error.requestFailed"));
        activeJobId.current = result.jobId;
        setJobStartedAt(Date.now());
        setJobOperation(operation);
        setJobId(result.jobId);
      }
    } catch (err) {
      if (operation !== operationRef.current || (err instanceof DOMException && err.name === "AbortError")) return;
      clearDeadline(deadlineTimer);
      if (overrides?.cacheOnly && err instanceof ApiRequestError && err.code === "analysis_required") return;
      setError(overrides?.reportId && err instanceof ApiRequestError && err.status === 404
        ? { code: "snapshot_unavailable", message: i18n.t("error.snapshotUnavailable") }
        : toAnalysisError(err));
    } finally {
      if (operation === operationRef.current) { setIsSubmitting(false); setWaitingMessage(null); }
    }
  };

  const selectPresetReport = (presetId: NamedAnalysisPresetId): boolean => {
    if (!report || !presetCache || presetCache.identity !== reportIdentity(report)) {
      return false;
    }
    const cached = presetCache.reports[presetId];
    if (!cached) return false;
    operationRef.current += 1;
    activeController.current?.abort();
    clearDeadline(deadlineTimer);
    setError(null);
    setWaitingMessage(null);
    setJobId(null);
    setJobStartedAt(null);
    setIsSubmitting(false);
    setReport(cached);
    return true;
  };

  const reset = () => {
    operationRef.current += 1;
    activeController.current?.abort();
    clearDeadline(deadlineTimer);
    setReport(null);
    setPresetCache(null);
    setError(null);
    setWaitingMessage(null);
    setJobId(null);
    setJobStartedAt(null);
    setIsSubmitting(false);
  };

  const presetReports: PresetReports = report && presetCache && presetCache.identity === reportIdentity(report)
    ? presetCache.reports
    : {};

  const status = runnerStatus({ error, report, jobStatus: jobQuery.data?.status, pending: Boolean(jobId || isSubmitting) });
  // "completed" from the job poll is not the finish line: the report fetch
  // effect above is still in flight. Until it resolves, the run stays active
  // (App keeps the button disabled and cancel visible) instead of flashing an
  // enabled button over an empty log at 100% progress.
  const isFetchingReport = status === "completed" && !report && !error;

  return {
    report,
    presetReports,
    waitingMessage,
    error: error?.message ?? jobQuery.data?.error?.message ?? null,
    errorCode: error?.code ?? jobQuery.data?.error?.code,
    isSubmitting,
    isFetchingReport,
    lastCommand,
    status,
    setLastCommand,
    runAnalysis,
    selectPresetReport,
    reset,
  };
}

function clearDeadline(timer: MutableRefObject<number | null>) {
  if (timer.current !== null) window.clearTimeout(timer.current);
  timer.current = null;
}

function pollingInterval(_elapsedMs: number) {
  // Each poll uses `?wait=20&includeReport=true` server-side long-polling (returning immediately
  // on any status transition or after 20s), so a short 250ms turnaround avoids
  // adding multi-second dead air between long-poll windows. A status change
  // does not wait for it, see the effect on `jobStatus`.
  return 250;
}

function normalizedProvider(provider: Report["repository"]["provider"], fallbackUrl: string) {
  if (provider === "github" || provider === "gitHub") return "github";
  return providerFromRepoUrl(fallbackUrl);
}

function errorMessage(error: JobRecord["error"]): AnalysisError {
  if (!error) return { message: i18n.t("runner.status.failed") };
  return { code: error.code, message: localizedErrorMessage(error.code, error.message) };
}

function toAnalysisError(error: unknown, jobId?: string | null): AnalysisError {
  const resume = jobId ? ` · ${i18n.t("error.resumeJob", { jobId })}` : "";
  if (error instanceof ApiRequestError) {
    return { code: error.code, message: error.message + resume };
  }
  return { message: (error instanceof Error ? error.message : i18n.t("error.requestFailed")) + resume };
}

function localizedErrorMessage(code: string | undefined, fallback: string) {
  return localizedErrorCodeMessage(code, fallback, "runner.status.failed");
}
