import { analyze, pollJob, fetchReport, fetchReportTree, connectGithubToken, fetchRepoHistory } from '../shared/api.js';
import { getCached, setCached, clearAll, countEntries, pruneExpired, getSettings } from './cache.js';
import { getInflight, setInflight, clearInflight } from './dedup.js';
import { loginWithGithub, logout, getStoredToken } from '../shared/github-auth.js';
import { normalizeProfile, profileToAnalysisOptions } from '../shared/settings.js';

chrome.alarms.create('prune-cache', { periodInMinutes: 60 });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'prune-cache') pruneExpired();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg)
    .then(sendResponse)
    .catch(err => sendResponse({ error: classifyError(err) }));
  return true;
});

async function handleMessage(msg) {
  switch (msg.type) {
    case 'ANALYZE': {
      const { owner, repo, ref, forceRefresh = false } = msg;
      const profile = normalizeProfile(msg.profile);

      if (!forceRefresh) {
        const cached = await getCached(owner, repo, ref, profile).catch(() => null);
        if (cached) return { type: 'CACHED', report: cached.report, cachedAt: cached.cachedAt };

        const inflight = await getInflight(owner, repo, ref, profile);
        if (inflight) return { type: 'JOB', jobId: inflight.jobId };
      } else {
        // A forced refresh supersedes whatever job is in flight for this key.
        // Clear the stale entry before starting the new analysis (the fresh
        // one is only set once the backend answers), so a concurrent analysis
        // cannot dedup onto the orphaned job id and later clear the new entry
        // out from under it.
        await clearInflight(owner, repo, ref, undefined, profile);
      }

      const result = await analyze(owner, repo, ref, forceRefresh, profileToAnalysisOptions(profile));

      if (result.kind === 'cached') {
        await cacheReport(owner, repo, ref, result.report, profile);
        return { type: 'CACHED', report: result.report, cachedAt: Date.now() };
      }

      await setInflight(owner, repo, ref, result.jobId, profile);
      return { type: 'JOB', jobId: result.jobId };
    }

    case 'POLL': {
      const { jobId, owner, repo, ref } = msg;
      const profile = normalizeProfile(msg.profile);

      let job;
      try {
        job = await pollJob(jobId);
      } catch (err) {
        if (err.status === 404) {
          await clearInflight(owner, repo, ref, jobId, profile);
        }
        throw err;
      }

      if (job.status === 'completed' && job.reportId) {
        const report = await fetchReport(job.reportId);
        if (await clearInflight(owner, repo, ref, jobId, profile)) await cacheReport(owner, repo, ref, report, profile);
        return { type: 'COMPLETED', report };
      }

      if (job.status === 'failed') {
        await clearInflight(owner, repo, ref, jobId, profile);
        return { type: 'FAILED', error: job.error };
      }

      return { type: 'PENDING', status: job.status };
    }

    case 'FETCH_REPORT_TREE': {
      const tree = await fetchReportTree(msg.reportId);
      return { tree };
    }

    case 'LOOKUP_FOLDER_STATS': {
      const { owner, repo, ref, folder } = msg;
      if (!owner || !repo || !folder) return null;
      const settings = await getSettings();
      const profile = normalizeProfile(settings.analysisProfile);
      const cached =
        (await getCached(owner, repo, ref, profile).catch(() => null)) ||
        (ref ? await getCached(owner, repo, '', profile).catch(() => null) : null);
      if (!cached?.report?.id) return null;
      const tree = await fetchReportTree(cached.report.id).catch(() => null);
      if (!tree?.root) return null;
      const match = findNodeByFolder(tree.root, folder);
      if (!match) return null;
      return {
        path: match.path,
        stats: match.stats,
        totalCode: tree.root.stats?.code || cached.report.total?.code || 0,
        primaryLanguage: match.primaryLanguage || null,
      };
    }

    case 'SET_PROFILE': {
      const analysisProfile = normalizeProfile(msg.profile);
      await chrome.storage.sync.set({ analysisProfile });
      return { analysisProfile };
    }

    case 'GET_SETTINGS':
      return getSettings();

    case 'CLEAR_CACHE': {
      const count = await clearAll();
      return { cleared: count };
    }

    case 'COUNT_CACHE':
      return { count: await countEntries() };

    case 'GITHUB_LOGIN':
      return loginWithGithub();

    case 'GITHUB_LOGOUT':
      await logout();
      return { loggedOut: true };

    case 'CONNECT_STAR_HISTORY': {
      const { owner, repo } = msg;
      const token = await getStoredToken();
      if (!token) return { success: false, error: 'not_logged_in' };
      return connectGithubToken(owner, repo, token);
    }

    case 'FETCH_STAR_HISTORY': {
      const { owner, repo } = msg;
      return fetchRepoHistory(owner, repo);
    }

    default:
      throw new Error(`Unknown message type: ${msg.type}`);
  }
}

async function cacheReport(owner, repo, ref, report, profile = 'standard') {
  try {
    await setCached(owner, repo, ref, report, profile);
  } catch {
    console.warn('OctoCounts could not cache the report locally');
  }
}

function findNodeByFolder(root, folder) {
  const segments = String(folder).split('/').filter(Boolean);
  if (!segments.length) return null;
  let current = root;
  let prefix = '';
  for (const segment of segments) {
    prefix = prefix ? `${prefix}/${segment}` : segment;
    const next = (current.children || []).find(child => !child.isOther && child.path === prefix);
    if (!next) break;
    current = next;
  }
  return current.path ? current : null;
}

function classifyError(err) {
  // fetchJson() aborts requests after 15s; surface that as a timeout rather
  // than an opaque unknown error.
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return { code: 'timeout', status: err.status, detail: err.responseText || '' };
  }

  const apiError = err.body && typeof err.body === 'object' ? err.body : null;
  if (apiError?.code && apiError?.message) {
    return {
      code: apiError.code,
      message: apiError.message,
      status: err.status,
      detail: apiError.detail || apiError.details || err.message || err.responseText || '',
      retryAfterMs: err.retryAfterMs,
    };
  }

  if (err.status === 429) return { code: 'rate_limited', status: err.status, detail: err.message || err.responseText || '', retryAfterMs: err.retryAfterMs };
  if (err.status === 503) return { code: 'service_unavailable', status: err.status, detail: err.responseText || '', retryAfterMs: err.retryAfterMs };
  if (err.status === 403) return { code: 'forbidden', status: err.status, detail: err.responseText || '' };
  if (err.status === 413) return { code: 'too_large', status: err.status, detail: err.responseText || '' };
  if (err.status === 404) return { code: 'not_found', status: err.status, detail: err.responseText || '' };
  if (err.status === 401) return { code: 'auth_error', status: err.status, detail: err.responseText || '' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { code: 'offline' };
  return {
    code: 'unknown',
    status: err.status,
    detail: err.responseText || '',
  };
}
