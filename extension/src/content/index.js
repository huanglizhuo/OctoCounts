import { getRepoVisibility, isRepoPage, isPrivateRepo, parseRepoInfo } from './detect.js';
import { isRepoRoute, resolveSidebar, collectDomFingerprint, fingerprintHash } from './github-dom.js';
import { mountCard, unmountCard, getCardActivity } from './card.js';
import { unmountPanel } from './panel.js';

const STATE = {
  NOT_REPO: 'not_repo',
  PRIVATE: 'private',
  VISIBILITY_UNKNOWN: 'visibility_unknown',
  SKIPPED_FORK: 'skipped_fork',
  TREE_VIEW: 'tree_view',
  DISABLED_BY_USER: 'disabled_by_user',
  PENDING: 'pending',
  ANALYZING: 'analyzing',
  API_ERROR: 'api_error',
  MOUNTED: 'mounted',
  MOUNT_FAILED: 'mount_failed',
};

// GitHub hydrates and streams the sidebar for many seconds on cold loads. Use a
// wall-clock window (not DOM-mutation burst counts) and pace retries ourselves
// so continuous mutations can neither starve a trailing debounce nor burn a
// small attempt budget before React finishes rendering.
const MOUNT_DEADLINE_MS = 15000;
const MOUNT_ATTEMPT_HARD_CAP = 200;
const EARLY_SIGNAL_WINDOW_MS = 15000;
const ROUTE_DEBOUNCE_MS = 100;
const MOUNT_RETRY_BASE_MS = 250;
const MOUNT_RETRY_MAX_MS = 1000;
const EARLY_RETRY_INTERVAL_MS = 400;

const CARD_SYNC_SETTING_KEYS = new Set([
  'cardPlacement',
  'cardTitle',
  'replaceGhLanguages',
  'skipForks',
  'silentUntilSuccess',
  'showStarHistory',
]);

let routeObserver = null;
let routeDebounce = null;
let deadlineTimer = null;
let mountRetryTimer = null;
let mountRetryStep = 0;
let earlyRetryTimer = null;
let earlyRetryPath = null;
let earlyRetryDeadline = 0;

let plan = null;
let mountState = STATE.NOT_REPO;
let mountAttempts = 0;
let contextStartedAt = 0;
let lastResolution = null;

let running = false;
let scheduled = false;
let lastPath = null;

function clearMountRetryTimer() {
  if (mountRetryTimer !== null) clearTimeout(mountRetryTimer);
  mountRetryTimer = null;
}

function clearEarlyRetryTimer() {
  if (earlyRetryTimer !== null) clearTimeout(earlyRetryTimer);
  earlyRetryTimer = null;
}

async function run() {
  if (running) {
    scheduleRun();
    return;
  }

  running = true;
  try {
    lastPath = window.location.pathname;

    // URL matches a repo route but GitHub's page signals / visibility payload
    // have not landed yet at document_end: keep retrying on a real timer for a
    // bounded window instead of declaring NOT_REPO and relying on mutations.
    if (!isRepoRoute(window.location.pathname)) {
      earlyRetryPath = null;
      earlyRetryDeadline = 0;
      clearEarlyRetryTimer();
      resetContext(STATE.NOT_REPO);
      return;
    }

    const pageReady = isRepoPage();
    const visibility = getRepoVisibility();
    if (visibility === 'private') {
      earlyRetryPath = null;
      earlyRetryDeadline = 0;
      clearEarlyRetryTimer();
      resetContext(STATE.PRIVATE);
      return;
    }
    if (!pageReady || visibility !== 'public') {
      if (earlyRetryPath !== window.location.pathname) {
        earlyRetryPath = window.location.pathname;
        earlyRetryDeadline = Date.now() + EARLY_SIGNAL_WINDOW_MS;
      }
      if (Date.now() < earlyRetryDeadline) {
        if (plan) resetContext(visibility === 'unknown' ? STATE.VISIBILITY_UNKNOWN : STATE.PENDING);
        else {
          plan = null;
          mountState = visibility === 'unknown' ? STATE.VISIBILITY_UNKNOWN : STATE.PENDING;
        }
        scheduleEarlyRetry();
        return;
      }
      clearEarlyRetryTimer();
      resetContext(STATE.VISIBILITY_UNKNOWN);
      return;
    }

    earlyRetryPath = null;
    earlyRetryDeadline = 0;
    clearEarlyRetryTimer();

    const info = parseRepoInfo();
    const contextKey = contextKeyOf(info);

    // Hydration can change the DOM-derived ref text while the URL pathname
    // stays identical — never tear down an in-flight card for ref churn.
    if (plan && plan.pathname === window.location.pathname) {
      ensureMounted();
      return;
    }

    unmountCard();
    unmountPanel();

    if (info.folder) {
      setContext(contextKey, info, {}, false, STATE.TREE_VIEW);
      return;
    }

    let settings;
    try {
      settings = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
    } catch (_) {
      settings = { skipForks: false, cardPlacement: 'top' };
    }
    if (!settings || typeof settings !== 'object') {
      settings = { skipForks: false, cardPlacement: 'top' };
    }

    if (settings.skipForks && info.isFork) {
      setContext(contextKey, info, settings, false, STATE.SKIPPED_FORK);
      return;
    }

    let disabled = false;
    try {
      const key = `disabled::${info.owner}/${info.repo}`;
      disabled = (await chrome.storage.local.get(key))[key] === true;
    } catch (_) {}

    if (disabled) {
      setContext(contextKey, info, settings, false, STATE.DISABLED_BY_USER);
      return;
    }

    setContext(contextKey, info, settings, true, STATE.PENDING);
    ensureMounted();
    armDeadline();
  } finally {
    running = false;
  }
}

/**
 * Idempotent, synchronous, no IO — safe to call from a MutationObserver.
 * This is the extension's only mount retry path; card.js does not retry.
 */
function ensureMounted() {
  if (!plan?.shouldMount) return;
  if (mountState === STATE.MOUNT_FAILED && mountAttempts >= MOUNT_ATTEMPT_HARD_CAP) return;

  const activity = getCardActivity();
  if (activity.error && (activity.mounted || !activity.hadCard)) {
    clearMountRetryTimer();
    mountState = STATE.API_ERROR;
    return;
  }
  if (activity.mounted) {
    clearMountRetryTimer();
    clearTimeout(deadlineTimer);
    mountState = STATE.MOUNTED;
    return;
  }

  if (document.querySelector('[data-octocount-card]')) {
    unmountCard();
  }

  if (activity.analyzing) {
    clearMountRetryTimer();
    mountState = STATE.ANALYZING;
    return;
  }

  const { owner, repo, ref, settings } = plan;
  const resolution = resolveSidebar({ owner, repo });
  lastResolution = resolution;

  if (!resolution.grid) {
    mountAttempts++;
    mountState = mountExhausted() ? STATE.MOUNT_FAILED : STATE.PENDING;
    if (mountState === STATE.PENDING) scheduleMountRetry();
    return;
  }

  const mounted = mountCard({
    mount: resolution,
    owner,
    repo,
    ref,
    previousError: activity.error,
    autoAnalyze: true,
    placement: settings.cardPlacement === 'bottom' ? 'bottom' : 'top',
    replaceGhLanguages: settings.replaceGhLanguages !== false,
    silentUntilSuccess: settings.silentUntilSuccess === true,
    cardTitle: settings.cardTitle || '',
  });

  if (!mounted) {
    mountAttempts++;
    mountState = mountExhausted() ? STATE.MOUNT_FAILED : STATE.PENDING;
    if (mountState === STATE.PENDING) scheduleMountRetry();
    return;
  }

  clearMountRetryTimer();
  clearTimeout(deadlineTimer);
  mountRetryStep = 0;
  if (activity.error) mountState = STATE.API_ERROR;
  else mountState = getCardActivity().analyzing ? STATE.ANALYZING : STATE.MOUNTED;
}

function mountExhausted() {
  return Date.now() - contextStartedAt >= MOUNT_DEADLINE_MS;
}

function scheduleMountRetry() {
  if (mountRetryTimer !== null || !plan?.shouldMount || mountState !== STATE.PENDING) return;
  const step = Math.min(mountRetryStep++, 2);
  const delay = Math.min(MOUNT_RETRY_MAX_MS, MOUNT_RETRY_BASE_MS * (2 ** step));
  mountRetryTimer = setTimeout(() => {
    mountRetryTimer = null;
    if (plan?.shouldMount && mountState === STATE.PENDING) ensureMounted();
  }, delay);
}

function scheduleEarlyRetry() {
  if (earlyRetryTimer !== null) return;
  earlyRetryTimer = setTimeout(() => {
    earlyRetryTimer = null;
    scheduleRun();
  }, EARLY_RETRY_INTERVAL_MS);
}

function armDeadline() {
  clearTimeout(deadlineTimer);
  deadlineTimer = setTimeout(() => {
    if (!plan?.shouldMount) return;
    ensureMounted();
    if (mountState === STATE.PENDING) {
      clearMountRetryTimer();
      mountState = STATE.MOUNT_FAILED;
    }
  }, MOUNT_DEADLINE_MS);
}

function setContext(contextKey, info, settings, shouldMount, state) {
  clearMountRetryTimer();
  clearEarlyRetryTimer();
  mountRetryStep = 0;
  plan = { contextKey, pathname: window.location.pathname, owner: info.owner, repo: info.repo, ref: info.ref, settings, shouldMount };
  mountState = state;
  mountAttempts = 0;
  contextStartedAt = Date.now();
  lastResolution = null;
}

function resetContext(state) {
  clearMountRetryTimer();
  clearEarlyRetryTimer();
  mountRetryStep = 0;
  unmountCard();
  unmountPanel();
  clearTimeout(deadlineTimer);
  plan = null;
  mountState = state;
  mountAttempts = 0;
  lastResolution = null;
}

function scheduleRun() {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    run();
  }, 100);
}

function onDomActivity() {
  if (running) {
    scheduleRun();
    return;
  }

  if (!isRepoPage()) {
    if (plan || isRepoRoute(window.location.pathname)) scheduleRun();
    return;
  }

  const path = window.location.pathname;
  const pathChanged = path !== lastPath;
  lastPath = path;

  if (!pathChanged && plan) {
    ensureMounted();
    return;
  }

  const info = parseRepoInfo();
  if (plan?.contextKey !== contextKeyOf(info)) {
    scheduleRun();
    return;
  }

  ensureMounted();
}

function contextKeyOf(info) {
  return `${info.owner}/${info.repo}@${info.ref}${info.folder ? `/${info.folder}` : ''}`;
}

function scheduleContextCheck() {
  clearTimeout(routeDebounce);
  routeDebounce = setTimeout(onDomActivity, ROUTE_DEBOUNCE_MS);
}

function observeRouteChanges() {
  if (routeObserver) return;
  routeObserver = new MutationObserver(scheduleContextCheck);
  routeObserver.observe(document.documentElement, { childList: true, subtree: true });
}

function init() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync') {
      // Ignore one-time migration markers and the legacy analysisProfile key
      // (the card is locked to Standard; panel profile changes never touch sync).
      if (!Object.keys(changes).some(key => CARD_SYNC_SETTING_KEYS.has(key))) return;
      plan = null;
      scheduleRun();
    }
    if (area === 'local' && Object.keys(changes).some(k => k.startsWith('disabled::'))) {
      plan = null;
      scheduleRun();
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'GET_PAGE_STATUS') {
      const onRepoPage = isRepoPage();
      const info = onRepoPage ? parseRepoInfo() : {};
      const activity = getCardActivity();
      let state = onRepoPage ? mountState : STATE.NOT_REPO;
      if (onRepoPage && plan?.shouldMount) {
        if (activity.error) state = STATE.API_ERROR;
        else if (activity.mounted) state = STATE.MOUNTED;
      }
      sendResponse({
        isRepoPage: onRepoPage,
        isPrivateRepo: onRepoPage && isPrivateRepo(),
        visibility: onRepoPage ? getRepoVisibility() : 'unknown',
        owner: info.owner ?? null,
        repo: info.repo ?? null,
        ref: info.ref ?? '',
        folder: info.folder ?? '',
        mountState: state,
        strategy: document.querySelector('[data-octocount-card]')?.dataset.strategy ?? null,
      });
      return false;
    }

    if (msg.type === 'GET_MOUNT_DIAGNOSTICS') {
      const info = parseRepoInfo();
      const resolution = info.owner
        ? resolveSidebar({ owner: info.owner, repo: info.repo })
        : lastResolution;
      const fingerprint = collectDomFingerprint({
        owner: info.owner,
        repo: info.repo,
        resolution: resolution || lastResolution,
      });
      sendResponse({
        fingerprint,
        hash: fingerprintHash(fingerprint),
        owner: info.owner ?? null,
        repo: info.repo ?? null,
        mountState,
      });
      return false;
    }
    return false;
  });

  run();
  observeRouteChanges();
  document.addEventListener('turbo:load', scheduleRun);
  document.addEventListener('turbo:render', scheduleRun);
}

// Guard against duplicate execution if install-time injection races a page
// reload that also loads content_scripts via the manifest.
if (!globalThis.__octoCountsContentInit) {
  globalThis.__octoCountsContentInit = true;
  init();
}
