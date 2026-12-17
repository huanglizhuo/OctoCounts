import { getRepoVisibility, isRepoPage, isPrivateRepo, parseRepoInfo } from './detect.js';
import { resolveSidebar, collectDomFingerprint, fingerprintHash } from './github-dom.js';
import { mountCard, unmountCard, getCardActivity } from './card.js';
import { unmountPanel } from './panel.js';

/*
 * Why there is no card on screen. The popup needs this to tell "GitHub changed
 * its DOM and we could not find a mount point" (worth reporting) apart from the
 * six perfectly normal reasons a repo page has no card (not worth reporting).
 */
const STATE = {
  NOT_REPO: 'not_repo',
  PRIVATE: 'private',
  VISIBILITY_UNKNOWN: 'visibility_unknown',
  SKIPPED_FORK: 'skipped_fork',
  // A /tree/<ref>/<folder> URL. GitHub serves these without the About sidebar,
  // so there is no mount point — a deliberate no-card context, not a failure.
  TREE_VIEW: 'tree_view',
  DISABLED_BY_USER: 'disabled_by_user',
  PENDING: 'pending',
  ANALYZING: 'analyzing',
  API_ERROR: 'api_error',
  MOUNTED: 'mounted',
  MOUNT_FAILED: 'mount_failed',
};

// The sidebar is React-rendered and lands after document_end, so "no mount
// point" is only a failure once the page has had a fair chance to render.
const MOUNT_ATTEMPT_CAP = 10;
const MOUNT_DEADLINE_MS = 6000;
const ROUTE_DEBOUNCE_MS = 150;
// A page that genuinely has no sidebar (GitHub removed it, or an experiment we
// cannot read) would otherwise re-resolve forever on every mutation burst.
const MOUNT_ATTEMPT_HARD_CAP = 40;

let routeObserver = null;
let routeDebounce = null;
let deadlineTimer = null;

// Resolved once per repo context: everything that needs async IO lives here so
// that DOM activity can retry mounting without re-reading settings or storage.
let plan = null;
let mountState = STATE.NOT_REPO;
let mountAttempts = 0;
let contextStartedAt = 0;
let lastResolution = null;

let running = false;
let scheduled = false;
// Last pathname seen by onDomActivity. SPA route changes always change the
// URL, so comparing paths first avoids a full parseRepoInfo() on every
// mutation burst when the route has not actually changed.
let lastPath = null;

/* ── async pass: decide whether this page should get a card ───────────────── */

async function run() {
  if (running) {
    scheduleRun();
    return;
  }

  running = true;
  try {
    if (!isRepoPage()) {
      resetContext(STATE.NOT_REPO);
      return;
    }

    const visibility = getRepoVisibility();
    if (visibility === 'private') {
      resetContext(STATE.PRIVATE);
      return;
    }
    if (visibility !== 'public') {
      resetContext(STATE.VISIBILITY_UNKNOWN);
      return;
    }

    const info = parseRepoInfo();
    const contextKey = contextKeyOf(info);

    // Same repo, same ref, same folder: nothing async to redo, just make sure a card exists.
    if (plan?.contextKey === contextKey) {
      ensureMounted();
      return;
    }

    unmountCard();
    unmountPanel();

    // Deep tree views have no sidebar to mount into. Letting the resolver hunt
    // for one there ends with a heuristic misidentifying the main column and a
    // sidebar-sized card stretched across the top of the file listing.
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

/* ── sync pass: get a card onto the page ─────────────────────────────────── */

/**
 * Idempotent, synchronous, no IO — safe to call from a MutationObserver.
 * This is the extension's only mount retry path; card.js does not retry.
 */
function ensureMounted() {
  if (!plan?.shouldMount) return;
  if (mountState === STATE.MOUNT_FAILED && mountAttempts >= MOUNT_ATTEMPT_HARD_CAP) return;

  const activity = getCardActivity();
  // Restore a removed retry button without restarting the failed request.
  if (activity.error && (activity.mounted || !activity.hadCard)) {
    mountState = STATE.API_ERROR;
    return;
  }
  if (activity.mounted) {
    mountState = STATE.MOUNTED;
    return;
  }

  // Restored page markup can contain a card whose callbacks were cancelled.
  if (document.querySelector('[data-octocount-card]')) {
    unmountCard();
  }

  // Silent mode deliberately shows nothing until the API answers, and a failed
  // analysis deliberately leaves the sidebar untouched. Neither is a mount
  // failure, and re-mounting here would restart the analysis on every mutation.
  if (activity.analyzing) {
    mountState = STATE.ANALYZING;
    return;
  }

  const { owner, repo, ref, settings } = plan;
  const resolution = resolveSidebar({ owner, repo });
  lastResolution = resolution;

  if (!resolution.grid) {
    mountAttempts++;
    mountState = mountExhausted() ? STATE.MOUNT_FAILED : STATE.PENDING;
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
    analysisProfile: settings.analysisProfile || 'standard',
    // Lets the storage listener below recognize profile switches the card
    // initiated itself, so they do not tear the card down a second time.
    onProfileChange: profile => {
      if (plan?.settings) plan.settings.analysisProfile = profile;
    },
  });

  if (!mounted) {
    mountAttempts++;
    mountState = mountExhausted() ? STATE.MOUNT_FAILED : STATE.PENDING;
    return;
  }

  if (activity.error) mountState = STATE.API_ERROR;
  else mountState = getCardActivity().analyzing ? STATE.ANALYZING : STATE.MOUNTED;
}

function mountExhausted() {
  return mountAttempts >= MOUNT_ATTEMPT_CAP
    || Date.now() - contextStartedAt >= MOUNT_DEADLINE_MS;
}

// A single timer per context, so a page that simply stops mutating still reaches
// a final verdict instead of sitting in `pending` forever.
function armDeadline() {
  clearTimeout(deadlineTimer);
  deadlineTimer = setTimeout(() => {
    if (!plan?.shouldMount) return;
    ensureMounted();
    if (mountState === STATE.PENDING) mountState = STATE.MOUNT_FAILED;
  }, MOUNT_DEADLINE_MS);
}

function setContext(contextKey, info, settings, shouldMount, state) {
  plan = { contextKey, owner: info.owner, repo: info.repo, ref: info.ref, settings, shouldMount };
  mountState = state;
  mountAttempts = 0;
  contextStartedAt = Date.now();
  lastResolution = null;
}

function resetContext(state) {
  unmountCard();
  unmountPanel();
  clearTimeout(deadlineTimer);
  plan = null;
  mountState = state;
  mountAttempts = 0;
  lastResolution = null;
}

/* ── scheduling ──────────────────────────────────────────────────────────── */

function scheduleRun() {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    run();
  }, 100);
}

// GitHub mutates the DOM constantly. Cheap path first: if the repo context has
// not changed, only ensureMounted() runs — no settings read, no storage read.
function onDomActivity() {
  // Mid-run route changes must not be dropped: run() reschedules itself when
  // it sees `running`, so a cheap scheduleRun() here closes that gap.
  if (running) {
    scheduleRun();
    return;
  }

  if (!isRepoPage()) {
    if (plan) scheduleRun();
    return;
  }

  const path = location.pathname;
  const pathChanged = path !== lastPath;
  lastPath = path;

  if (!pathChanged && plan) {
    // Same URL: the memoized plan is still valid, only the sync pass runs.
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

// The folder is part of the key, not just the ref: a repo root and its
// subfolders share owner/repo@ref, but one mounts a card and the other must
// not, so they can never be the same memoized context. Both the async and the
// sync pass have to agree on this, or SPA navigation between root and
// subfolder rides a stale plan in one of the two directions.
function contextKeyOf(info) {
  return `${info.owner}/${info.repo}@${info.ref}${info.folder ? `/${info.folder}` : ''}`;
}

function scheduleContextCheck() {
  clearTimeout(routeDebounce);
  routeDebounce = setTimeout(onDomActivity, ROUTE_DEBOUNCE_MS);
}

// One observer for the whole page. It already fires when GitHub re-renders the
// sidebar and drops our card, which is why there is no separate guard observer.
function observeRouteChanges() {
  if (routeObserver) return;
  routeObserver = new MutationObserver(scheduleContextCheck);
  // Turbo replaces body; the observer must survive that replacement.
  routeObserver.observe(document.documentElement, { childList: true, subtree: true });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync') {
    const keys = Object.keys(changes);
    // A profile switch initiated by the on-page card already re-rendered it
    // and re-ran the analysis itself (card.js selectProfile). Tearing the
    // card down here as well would flash GitHub's native Languages section
    // and fire a duplicate request. External changes (another page, another
    // device, a future settings UI) still take the full remount path.
    if (
      keys.length === 1
      && keys[0] === 'analysisProfile'
      && plan?.settings?.analysisProfile === changes.analysisProfile.newValue
    ) {
      return;
    }
    plan = null;
    scheduleRun();
  }
  if (area === 'local' && Object.keys(changes).some(k => k.startsWith('disabled::'))) {
    plan = null;
    scheduleRun();
  }
});

/* ── popup messaging ─────────────────────────────────────────────────────── */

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
    // Resolve once more so the report describes the page as it is right now,
    // including a fresh per-strategy rejection trace.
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
});

run();
observeRouteChanges();
document.addEventListener('turbo:load', scheduleRun);
document.addEventListener('turbo:render', scheduleRun);
