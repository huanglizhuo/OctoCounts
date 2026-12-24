import cardCss from '../styles/card.css?inline';
import { t } from '../i18n/index.js';
import { formatNumber, formatCompact, formatPercent, escapeHtml } from '../shared/format.js';
import { buildBarItems, languageColor } from '../shared/chart.js';
import { mountPanel, unmountPanel, isPanelOpen } from './panel.js';
import { getTheme, observeTheme } from './theme.js';
import { getAuthState } from '../shared/github-auth.js';
import { errorMessage } from '../shared/errors.js';
import { ANALYSIS_PROFILES, normalizeProfile } from '../shared/settings.js';
import { buildStarHistoryHTML } from './star-chart.js';

const POLL_TIMEOUT_MS = 5 * 60 * 1000;
const STAR_SUCCESS_COUNT_KEY = 'starPromptSuccessCount';
// Job statuses that mean the backend is still working. Anything else a poll
// answers with is a terminal state this build has no strategy for — polling it
// would spin the card as "analyzing" until the 5-minute deadline, so it is
// treated as a failure instead.
const POLLABLE_JOB_STATUSES = new Set(['queued', 'running', 'pending']);

const SKEL_WIDTHS  = [78, 60, 70, 52, 65, 74, 58, 68];
const SKEL_DEFAULT = 4;
const SKEL_MIN     = 2;
const SKEL_MAX     = 5;

let _pollTimer = null;
let _pollStart = null;
let _lastError = null;
let _analyzing = false;
let _pollOperation = 0;
let _deadlineTimer = null;
let _generation = 0;
let _cardHost = null;
let _pollSettle = null;

// Remove a card host, running any theme-listener cleanup registered on it.
function teardownCardHost(host) {
  if (!host) return;
  host._ocThemeCleanup?.();
  host.remove();
}

export function unmountCard() {
  _generation++;
  stopPolling();
  _analyzing = false;
  _lastError = null;
  restoreGhLanguagesSection();
  teardownCardHost(_cardHost);
  _cardHost = null;
  // querySelectorAll, not querySelector: if a re-render ever leaves a duplicate
  // behind, a single-element teardown could never clean it up again.
  document.querySelectorAll('[data-octocount-card]').forEach(teardownCardHost);
}

/**
 * Insert the card at an already-resolved mount point.
 *
 * `mount` comes from resolveSidebar() in github-dom.js — this module no longer
 * looks for the sidebar itself, and no longer retries on its own. Retrying is
 * the content entry point's job so there is exactly one retry mechanism.
 */
export function mountCard({ mount, owner, repo, ref, autoAnalyze, placement = 'top', replaceGhLanguages = true, forceRefresh = false, silentUntilSuccess = false, cardTitle = '', analysisProfile = 'standard', previousError = null, onProfileChange = null }) {
  if (!mount?.grid) return false;

  unmountCard();
  const gen = _generation;

  const ctx = {
    owner,
    repo,
    ref,
    replaceGhLanguages,
    cardTitle,
    profile: normalizeProfile(analysisProfile),
    onProfileChange,
    languagesSection: mount.languagesSection,
  };
  let root;
  function showCard() {
    if (!root) {
      const view = _createCardDom(mount, placement);
      root = view.root;
      ctx.shadow = view.shadow;
    }
    return root;
  }

  function retry() {
    if (_generation !== gen) return Promise.resolve({ ok: false, cancelled: true });
    _lastError = null;
    renderLoading(showCard(), ctx, 'analyzing', selectProfile);
    return run(true);
  }

  function selectProfile(nextProfile) {
    if (_generation !== gen) return;
    const normalized = normalizeProfile(nextProfile);
    if (normalized === ctx.profile) return;
    ctx.profile = normalized;
    // Keep the content entry point's memoized settings in sync, so the
    // chrome.storage.onChanged listener this write triggers can tell a
    // card-initiated profile switch apart from an external settings change
    // and does not tear the card down to re-run the same analysis.
    ctx.onProfileChange?.(normalized);
    chrome.runtime.sendMessage({ type: 'SET_PROFILE', profile: normalized }).catch(() => {});
    _lastError = null;
    renderLoading(showCard(), ctx, 'analyzing', selectProfile);
    run(false);
  }

  function run(force) {
    _analyzing = !root;
    return startAnalysis({
      owner, repo, ref, profile: ctx.profile, forceRefresh: force,
      onStatus: status => {
        const el = root?.querySelector('.oc-status');
        if (el) el.textContent = t('card.' + status);
      },
      onCompleted: (report, cachedAt) => {
        if (_generation !== gen) return;
        _analyzing = false;
        chrome.storage.local.remove('lastError').catch(() => {});
        renderCompleted(showCard(), report, cachedAt, ctx, retry, selectProfile, gen);
      },
      onError: error => {
        if (_generation !== gen) return;
        _analyzing = false;
        if (error.code === 'analysis_required') {
          renderIdle(showCard(), retry, cardTitle);
          return;
        }
        _lastError = error;
        saveError(error, owner, repo);
        if (root || force) renderError(showCard(), error, ctx, retry, selectProfile);
      },
    }).then(outcome => (_generation !== gen ? { ok: false, cancelled: true } : outcome));
  }

  if (previousError) {
    _lastError = previousError;
    renderError(showCard(), previousError, ctx, retry, selectProfile);
  } else if (autoAnalyze || forceRefresh) {
    if (!silentUntilSuccess) renderLoading(showCard(), ctx, 'analyzing', selectProfile);
    run(forceRefresh);
  } else {
    renderIdle(showCard(), retry, cardTitle);
  }
  return true;
}

function _createCardDom(mount, placement) {
  // Own element and own shadow root: no Primer class names, so nothing here
  // depends on GitHub still shipping CSS for `.BorderGrid-row`/`-cell`.
  const host = document.createElement('section');
  host.dataset.octocountCard = '1';
  host.dataset.strategy = mount.strategy || 'unknown';

  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `<style>${cardCss}</style><div class="oc-inner"></div>`;

  // Store teardown on the host so remounts (SPA navigation) don't leak the
  // documentElement observer and matchMedia listener onto detached shadow roots.
  host._ocThemeCleanup = observeTheme(host);

  if (mount.insertBefore?.parentElement === mount.grid) {
    mount.grid.insertBefore(host, mount.insertBefore);
  } else if (placement === 'bottom') {
    mount.grid.append(host);
  } else {
    mount.grid.prepend(host);
  }

  const root = shadow.querySelector('.oc-inner');
  _cardHost = host;
  return { host, root, shadow };
}

// Why there is legitimately no card on screen right now, so the entry point can
// tell "still working" apart from "we failed to find a mount point".
export function getCardActivity() {
  return { mounted: _cardHost?.isConnected === true, hadCard: !!_cardHost, analyzing: _analyzing, error: _lastError };
}

function header(rightHTML = '', cardTitle = '') {
  const title = cardTitle.trim() || t('card.title');
  return `
    <div class="oc-header">
      <h2 class="oc-title">${escapeHtml(title)}</h2>
      <div class="oc-header-right">${rightHTML}</div>
    </div>`;
}

// Identify a focused card control by stable identity before innerHTML swaps
// replace the node, so keyboard focus survives state transitions.
function captureFocusKey(root) {
  const active = root.getRootNode?.()?.activeElement || document.activeElement;
  if (!active || !root.contains(active)) return null;
  if (active.classList.contains('oc-profile-btn') && active.dataset.profile) {
    return `.oc-profile-btn[data-profile="${active.dataset.profile}"]`;
  }
  for (const cls of ['oc-refresh-btn', 'oc-open-panel-btn', 'oc-err-retry', 'oc-err-details', 'oc-count-btn', 'oc-lang-more']) {
    if (active.classList.contains(cls)) return `.${cls}`;
  }
  return null;
}

function restoreFocusKey(root, focusKey) {
  if (!focusKey || isPanelOpen()) return;
  root.querySelector(focusKey)?.focus?.({ preventScroll: true });
}

// Carries a focused control key across a loading skeleton that does not
// contain that control (e.g. the refresh button while refreshing).
const _pendingFocusKeys = new WeakMap();

function carryOrRestoreFocus(root, focusKey, settlePending) {
  const targetExists = Boolean(focusKey && root.querySelector(focusKey));
  if (settlePending || targetExists || !focusKey) {
    _pendingFocusKeys.delete(root);
    restoreFocusKey(root, focusKey);
  } else {
    _pendingFocusKeys.set(root, focusKey);
  }
}

function renderIdle(root, onCount, cardTitle = '') {
  const focusKey = _pendingFocusKeys.get(root) || captureFocusKey(root);
  _pendingFocusKeys.delete(root);
  root.style.minHeight = '';
  root.innerHTML = `<div class="oc-wrap">
    ${header(`<button class="oc-count-btn">${t('card.countSloc')}</button>`, cardTitle)}
  </div>`;
  root.querySelector('.oc-count-btn').addEventListener('click', onCount);
  restoreFocusKey(root, focusKey);
}

function skelLangRow(nameWidth) {
  return `<div class="oc-lang-row">
    <div class="oc-skel oc-skel--dot"></div>
    <div class="oc-skel oc-skel--lang-name" style="max-width:${nameWidth}%"></div>
    <div class="oc-skel oc-skel--lang-num"></div>
    <div class="oc-skel oc-skel--lang-num"></div>
  </div>`;
}

function skelMoreRow() {
  return `<div class="oc-lang-row oc-lang-more">
    <div class="oc-skel oc-skel--lang-name" style="max-width:45%"></div>
  </div>`;
}

// Skeleton row count, taken from the native Languages section that
// resolveSidebar() already identified — no second, divergent DOM lookup.
function readGhLanguageCount(languagesSection) {
  if (!languagesSection) return null;
  try {
    const n = languagesSection.querySelectorAll('li').length;
    if (n > 0) return Math.min(Math.max(n, SKEL_MIN), SKEL_MAX);
  } catch (_) {}
  return null;
}

// The profile bar renders in loading and error states too, not just on a
// completed card: the layout never jumps between states, and a failing
// profile can be switched out of directly from the error surface.
function renderLoading(root, ctx = {}, status = 'analyzing', onSelectProfile) {
  const cardTitle = ctx.cardTitle || '';
  const focusKey = captureFocusKey(root) || _pendingFocusKeys.get(root);
  const prevHeight = root.getBoundingClientRect?.().height || 0;
  // Hold the previous card height through the skeleton so refresh does not
  // collapse the card and push GitHub's sidebar sections up and back down.
  root.style.minHeight = prevHeight > 0 ? `${Math.round(prevHeight)}px` : '';
  // Keep an already-rendered star-history chart in place during refresh; repos
  // without one keep an empty wrapper (still :empty / display:none).
  const prevStarHistory = root.querySelector('.oc-star-history-wrap')?.innerHTML || '';
  const rawCount = readGhLanguageCount(ctx.languagesSection) ?? SKEL_DEFAULT;
  const count    = Math.min(rawCount, SKEL_MAX);
  const hasMore  = rawCount > SKEL_MAX;
  const langRows = Array.from({ length: count }, (_, i) =>
    skelLangRow(SKEL_WIDTHS[i % SKEL_WIDTHS.length])
  ).join('') + (hasMore ? skelMoreRow() : '');

  root.innerHTML = `<div class="oc-wrap">
    ${header('<div class="oc-skel oc-skel--icon"></div>', cardTitle)}
    ${buildProfileBarHTML(ctx.profile)}
    <div class="oc-stats-grid">
      <div class="oc-sg-cell">
        <div class="oc-skel oc-skel--val" style="width:70%"></div>
        <div class="oc-skel oc-skel--label" style="width:55%"></div>
      </div>
      <div class="oc-sg-cell">
        <div class="oc-skel oc-skel--val" style="width:55%"></div>
        <div class="oc-skel oc-skel--label" style="width:40%"></div>
      </div>
      <div class="oc-sg-cell">
        <div class="oc-skel oc-skel--val" style="width:65%"></div>
        <div class="oc-skel oc-skel--label" style="width:50%"></div>
      </div>
      <div class="oc-sg-cell">
        <div class="oc-skel oc-skel--val" style="width:48%"></div>
        <div class="oc-skel oc-skel--label" style="width:36%"></div>
      </div>
    </div>
    <div class="oc-skel oc-skel--bar"></div>
    <div class="oc-lang-list">${langRows}</div>
    <div class="oc-status" role="status" aria-live="polite">${t('card.' + status)}</div>
  </div>
  <div class="oc-star-history-wrap">${prevStarHistory}</div>`;

  bindProfileBar(root, onSelectProfile);
  carryOrRestoreFocus(root, focusKey, false);
}

function renderCompleted(root, report, cachedAt, ctx, onRefresh, onSelectProfile, gen) {
  const focusKey = _pendingFocusKeys.get(root) || captureFocusKey(root);
  _pendingFocusKeys.delete(root);
  const prevDirs = root.querySelector('.oc-dirs-wrap')?.innerHTML || '';
  const prevStarHistory = root.querySelector('.oc-star-history-wrap')?.innerHTML || '';
  const { owner, repo, ref, shadow, replaceGhLanguages, cardTitle = '', profile = 'standard' } = ctx;
  const theme = getTheme();
  const total = report.total;
  recordSuccessfulRender();
  maybeTriggerStarHistoryBackfill(owner, repo);

  const cachedBadge = report.cached
    ? `<span class="oc-badge" title="${cachedAt ? escapeHtml(t('card.cachedAt', { time: new Date(cachedAt).toLocaleString() })) : t('card.cached')}">${t('card.cached')}</span>`
    : '';
  const headerRight = `${cachedBadge}<button class="oc-icon-btn oc-open-panel-btn" title="${t('card.openPanel')}" aria-label="${t('card.openPanel')}">↗</button><button class="oc-icon-btn oc-refresh-btn" title="${t('card.refreshTitle')}" aria-label="${t('card.refreshTitle')}">↺</button>`;

  const statsHTML = `
    <div class="oc-stats-grid">
      <div class="oc-sg-cell">
        <span class="oc-sg-val accent">${formatCompact(total.code)}</span>
        <span class="oc-sg-label">${t('card.code')}</span>
      </div>
      <div class="oc-sg-cell">
        <span class="oc-sg-val">${formatCompact(total.files)}</span>
        <span class="oc-sg-label">${t('card.files')}</span>
      </div>
      <div class="oc-sg-cell">
        <span class="oc-sg-val">${formatCompact(total.lines)}</span>
        <span class="oc-sg-label">${t('card.lines')}</span>
      </div>
      <div class="oc-sg-cell" title="${t('card.comments')}: ${formatNumber(total.comments)} · ${formatPercent(total.comments, total.lines)}">
        <span class="oc-sg-val"><span aria-hidden="true">${formatCompact(total.comments)}</span><span class="oc-sr-only">${formatNumber(total.comments)}</span></span>
        <span class="oc-sg-label">${t('card.comments')}</span>
      </div>
    </div>`;

  const langListHTML = buildLangListHTML(report, theme, total.code);
  const profileBarHTML = buildProfileBarHTML(profile);

  root.innerHTML = `<div class="oc-wrap">
    ${header(headerRight, cardTitle)}
    ${profileBarHTML}
    ${statsHTML}
    ${buildStackedBarHTML(report, theme)}
    ${langListHTML}
    <div class="oc-dirs-wrap">${prevDirs}</div>
  </div>
  <div class="oc-star-history-wrap">${prevStarHistory}</div>`;
  root.style.minHeight = '';

  maybeRenderTopDirectories(root, report, ctx, gen);
  maybeRenderStarHistory(root, owner, repo, gen);

  bindProfileBar(root, onSelectProfile);

  const onForceRefresh = () => {
    return Promise.resolve()
      .then(() => onRefresh?.())
      .then(result => {
        if (result?.ok && result.report) return result.report;
        if (result?.cancelled) return null;
        unmountPanel();
        return null;
      });
  };
  const openPanel = () => mountPanel({ report, owner, repo, theme: getTheme(), onForceRefresh });

  root.querySelector('.oc-open-panel-btn').addEventListener('click', e => {
    e.stopPropagation();
    openPanel();
  });

  root.querySelector('.oc-refresh-btn').addEventListener('click', e => {
    e.stopPropagation();
    onRefresh();
  });

  root.querySelectorAll('.oc-lang-clickable').forEach(row => {
    row.addEventListener('click', e => {
      e.stopPropagation();
      triggerGhLanguageFilter(row.dataset.lang, owner, repo);
    });
  });

  root.querySelector('.oc-lang-more')?.addEventListener('click', e => {
    e.stopPropagation();
    mountPanel({ report, owner, repo, theme: getTheme(), onForceRefresh });
  });

  const cardHost = shadow.host.closest('[data-octocount-card]');
  cardHost.setAttribute('data-state', 'completed');
  cardHost.setAttribute('role', 'region');
  cardHost.setAttribute('aria-label', t('card.openPanel'));
  cardHost.removeAttribute('tabindex');
  if (cardHost._ocListener) cardHost.removeEventListener('click', cardHost._ocListener);
  const onCardClick = e => {
    const origin = e.composedPath?.()?.[0] || e.target;
    if (origin?.closest?.('button, a, input, select, textarea')) return;
    if (typeof window !== 'undefined' && window.getSelection?.()?.toString()?.trim()) return;
    openPanel();
  };
  cardHost._ocListener = onCardClick;
  cardHost.addEventListener('click', onCardClick);

  restoreFocusKey(root, focusKey);
  if (replaceGhLanguages) hideGhLanguagesSection(ctx.languagesSection);
}

// Inline error state: the card stays in place with a retry action instead of
// silently disappearing from the sidebar.
function renderError(root, error, ctx, onRetry, onSelectProfile) {
  const focusKey = _pendingFocusKeys.get(root) || captureFocusKey(root);
  _pendingFocusKeys.delete(root);
  const { cardTitle = '', shadow, profile = 'standard' } = ctx;
  const code = error?.code || 'unknown';
  const message = errorMessage(error);

  const detailLines = [];
  if (error?.status)  detailLines.push(`HTTP status: ${error.status}`);
  if (code)           detailLines.push(`Code: ${code}`);
  if (error?.message) detailLines.push(`Message: ${error.message}`);
  if (error?.detail)  detailLines.push('', String(error.detail).trim());
  const detailText = detailLines.join('\n').trim() || t('card.error.noDetails');

  // Refresh errors can replace a completed card. Clear the previous report
  // opener so the error surface cannot navigate to stale data.
  // `root` is the .oc-inner div, so the host has to come from the shadow root.
  const cardHost = shadow.host.closest('[data-octocount-card]');
  cardHost.setAttribute('data-state', 'error');
  cardHost.style.cursor = '';
  cardHost.setAttribute('role', 'region');
  cardHost.setAttribute('aria-label', t('card.error.title'));
  cardHost.removeAttribute('tabindex');
  if (cardHost._ocListener) cardHost.removeEventListener('click', cardHost._ocListener);
  cardHost._ocListener = null;

  root.innerHTML = `<div class="oc-wrap">
    ${header('', cardTitle)}
    ${buildProfileBarHTML(profile)}
    <div class="oc-err-text" role="alert">${escapeHtml(t('card.error.title'))}</div>
    <div class="oc-err-msg">${escapeHtml(message)}</div>
    <div class="oc-err-actions">
      <button type="button" class="oc-link-btn oc-err-retry">${t('card.error.tryAgain')}</button>
      <button type="button" class="oc-link-btn oc-err-details" aria-expanded="false" aria-controls="oc-error-detail">${t('card.error.clickDetails')}</button>
    </div>
    <pre id="oc-error-detail" class="oc-error-detail" hidden>${escapeHtml(detailText)}</pre>
  </div>`;

  bindProfileBar(root, onSelectProfile);

  root.querySelector('.oc-err-retry')?.addEventListener('click', e => {
    e.stopPropagation();
    onRetry();
  });
  const detailsBtn = root.querySelector('.oc-err-details');
  const detailEl = root.querySelector('.oc-error-detail');
  detailsBtn.addEventListener('click', e => {
    e.stopPropagation();
    const show = detailEl.hidden;
    detailEl.hidden = !show;
    detailsBtn.setAttribute('aria-expanded', String(show));
    detailsBtn.textContent = show ? t('card.error.hideDetails') : t('card.error.clickDetails');
  });

  root.style.minHeight = '';
  restoreFocusKey(root, focusKey);
}

async function recordSuccessfulRender() {
  try {
    const state = await chrome.storage.local.get({ [STAR_SUCCESS_COUNT_KEY]: 0 });
    const next = Math.min(Number(state[STAR_SUCCESS_COUNT_KEY] || 0) + 1, 1000);
    await chrome.storage.local.set({ [STAR_SUCCESS_COUNT_KEY]: next });
  } catch (_) {}
}

// Shared gate for both the backfill trigger and the star-history render
// below: only ever for the logged-in GitHub account's own repos, and only
// while the setting is on.
async function isStarHistoryEnabledFor(owner) {
  const settings = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
  if (settings?.showStarHistory === false) return false;
  const { loggedIn, login } = await getAuthState();
  return Boolean(loggedIn && login && login.toLowerCase() === String(owner).toLowerCase());
}

// Fire-and-forget: once per repo, if the logged-in GitHub account owns it and
// the setting is on, ask the backend to verify+backfill its real star
// history. The backend's own claim-then-spawn logic already makes a repeat
// call for an already-backfilled repo a cheap no-op, but this local flag
// avoids re-sending the request on every single card render regardless.
async function maybeTriggerStarHistoryBackfill(owner, repo) {
  try {
    if (!(await isStarHistoryEnabledFor(owner))) return;

    const key = `starBackfillTriggered::${owner}/${repo}`;
    const stored = await chrome.storage.local.get(key);
    if (stored[key]) return;
    await chrome.storage.local.set({ [key]: true });
    await chrome.runtime.sendMessage({ type: 'CONNECT_STAR_HISTORY', owner, repo });
  } catch (_) {}
}

// Renders the star-history block directly under the OctoCounts card on the
// GitHub page itself (not gated behind opening the panel) — styled with the
// same GitHub-native tokens as the rest of the card via the shared shadow
// root, so light/dark mode is inherited automatically.
async function maybeRenderStarHistory(root, owner, repo, gen) {
  try {
    if (!(await isStarHistoryEnabledFor(owner))) return;

    const history = await chrome.runtime.sendMessage({ type: 'FETCH_STAR_HISTORY', owner, repo });
    if (_generation !== gen) return;
    const points = history?.starPoints ?? [];
    if (points.length < 2) return;

    const wrap = root.querySelector('.oc-star-history-wrap');
    if (wrap && wrap.isConnected !== false) wrap.innerHTML = buildStarHistoryHTML(points);
  } catch (_) {
    // Best-effort: the card already rendered everything else successfully,
    // so a star-history failure should not surface as a visible error.
  }
}

function buildStackedBarHTML(report, theme) {
  const items = buildBarItems(report, theme);
  const total = items.reduce((s, i) => s + i.value, 0);
  if (total === 0) {
    return `<div class="oc-bar" aria-hidden="true"><div class="oc-bar-seg" style="flex:1;background:var(--border)"></div></div>`;
  }
  const segs = items.map(item => {
    const tip = `${item.label}: ${formatPercent(item.value, total)} (${formatNumber(item.value)} ${t('card.code')})`;
    return `<div class="oc-bar-seg" style="flex:${item.value};background:${item.color}" title="${escapeHtml(tip)}"></div>`;
  }).join('');
  return `<div class="oc-bar" aria-hidden="true">${segs}</div>`;
}

function buildLangListHTML(report, theme, totalCode) {
  const sorted = [...report.languages].sort((a, b) => b.stats.code - a.stats.code);
  const top5 = sorted.slice(0, 5);
  const extraCount = Math.max(0, sorted.length - 5);

  const rows = top5.map(lang => {
    const color = languageColor(lang.name, theme);
    const pct = formatPercent(lang.stats.code, totalCode);
    const tip = `${lang.name}: ${formatNumber(lang.stats.code)} ${t('card.code')}, ${formatNumber(lang.stats.lines)} ${t('card.lines')}, ${formatNumber(lang.stats.files)} ${t('card.files')}`;
    return `<button type="button" class="oc-lang-row oc-lang-clickable" data-lang="${escapeHtml(lang.name)}" title="${escapeHtml(tip)}">
      <span class="oc-lang-dot" style="background:${color}"></span>
      <span class="oc-lang-name">${escapeHtml(lang.name)}</span>
      <span class="oc-lang-pct">${pct}</span>
      <span class="oc-lang-code">${formatCompact(lang.stats.code)}</span>
    </button>`;
  }).join('');

  const moreRow = extraCount > 0
    ? `<button type="button" class="oc-lang-row oc-lang-more">${t('card.moreLanguages', { count: extraCount })}</button>`
    : '';

  return `<div class="oc-lang-list">${rows}${moreRow}</div>`;
}

function triggerGhLanguageFilter(langName, owner, repo) {
  const links = document.querySelectorAll('a[href*="?l="]');
  for (const a of links) {
    try {
      const url = new URL(a.href, location.href);
      const l = url.searchParams.get('l');
      if (l && l.toLowerCase() === langName.toLowerCase()) {
        a.click();
        return;
      }
    } catch (_) { }
  }
  // No native language link matched. The old fallback pushed `?l=` onto the
  // repo root, which polluted history without ever applying a filter —
  // GitHub only honors the parameter on its search view.
  const searchUrl = `/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/search?l=${encodeURIComponent(langName)}`;
  if (typeof location?.assign === 'function') {
    location.assign(searchUrl);
  } else {
    location.href = searchUrl;
  }
}

// display:none rather than remove(): triggerGhLanguageFilter() clicks GitHub's
// own `?l=` links to apply the language filter, and those links have to stay in
// the document for that to work.
function hideGhLanguagesSection(languagesSection) {
  if (!languagesSection || languagesSection.dataset.octocountCard) return;
  languagesSection.style.display = 'none';
  languagesSection.dataset.octocountHidden = '1';
}

function restoreGhLanguagesSection() {
  document.querySelectorAll('[data-octocount-hidden]').forEach(row => {
    row.style.display = '';
    delete row.dataset.octocountHidden;
  });
}

async function saveError(error, owner, repo) {
  const errorInfo = {
    owner,
    repo,
    code: error?.code || 'unknown',
    message: error?.message || t('card.error.title'),
    status: error?.status || null,
    retryAfterMs: error?.retryAfterMs ?? null,
    detail: error?.detail || '',
    timestamp: Date.now(),
  };
  try {
    await chrome.storage.local.set({ lastError: errorInfo });
  } catch (_) {}
}

function stopPolling() {
  _pollOperation++;
  if (_deadlineTimer) { clearTimeout(_deadlineTimer); _deadlineTimer = null; }
  if (_pollTimer) { clearTimeout(_pollTimer); _pollTimer = null; }
  _pollStart = null;
  const settle = _pollSettle;
  _pollSettle = null;
  settle?.({ ok: false, cancelled: true });
}

function pollingInterval(elapsedMs) {
  if (elapsedMs < 5_000) return 1_200;
  if (elapsedMs < 30_000) return 2_500;
  return 5_000;
}

function buildProfileBarHTML(activeProfile) {
  const buttons = ANALYSIS_PROFILES.map(id => {
    const active = id === activeProfile;
    return `<button type="button" class="oc-profile-btn${active ? ' active' : ''}" data-profile="${id}" aria-pressed="${active}" title="${escapeHtml(t(`card.profiles.${id}.title`))}">${escapeHtml(t(`card.profiles.${id}.label`))}</button>`;
  }).join('');
  return `<div class="oc-profile-bar" role="group" aria-label="${escapeHtml(t('card.profilesAria'))}">${buttons}</div>`;
}

function bindProfileBar(root, onSelectProfile) {
  root.querySelectorAll('.oc-profile-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      onSelectProfile?.(btn.dataset.profile);
    });
  });
}

function treemapWebUrl(report, owner, repo, profile) {
  const base = `https://octocounts.com/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  if (profile && profile !== 'standard' && report?.id) {
    return `${base}?reportId=${encodeURIComponent(report.id)}#directory-structure`;
  }
  return `${base}#directory-structure`;
}

function githubDirUrl(owner, repo, ref, path) {
  const encodedRef = encodeURIComponent(ref || 'HEAD');
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tree/${encodedRef}/${encodedPath}`;
}

async function maybeRenderTopDirectories(root, report, ctx, gen) {
  const container = root?.querySelector('.oc-dirs-wrap');
  if (!container || !report?.id) return;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'FETCH_REPORT_TREE', reportId: report.id });
    if (_generation !== gen || container.isConnected === false) return;
    const tree = res?.tree;
    const children = (tree?.root?.children || []).filter(node => !node.isOther && node.path && node.stats?.code > 0);
    if (children.length === 0) return;

    const top = children.slice(0, 5);
    const totalCode = Math.max(tree.root.stats?.code || report.total?.code || 1, 1);
    const theme = getTheme();
    const ref = report.refName || ctx.ref || 'HEAD';
    const webTreemap = treemapWebUrl(report, ctx.owner, ctx.repo, ctx.profile);

    const rowsHTML = top.map(dir => {
      const color = languageColor(dir.primaryLanguage || '', theme);
      const pctNum = Math.min(100, Math.max(2, (dir.stats.code / totalCode) * 100));
      const pct = formatPercent(dir.stats.code, totalCode);
      const href = githubDirUrl(ctx.owner, ctx.repo, ref, dir.path);
      return `<a class="oc-dir-row" href="${href}" title="${escapeHtml(dir.path)} · ${formatNumber(dir.stats.code)} ${t('card.code')} (${pct})">
        <div class="oc-dir-head">
          <span class="oc-lang-dot" style="background:${color}"></span>
          <span class="oc-dir-name">${escapeHtml(dir.name)}/</span>
          <span class="oc-dir-pct">${pct}</span>
          <span class="oc-dir-code">${formatCompact(dir.stats.code)}</span>
        </div>
        <div class="oc-dir-bar"><span style="width:${pctNum}%;background:${color}"></span></div>
      </a>`;
    }).join('');

    container.innerHTML = `<div class="oc-dirs">
      <div class="oc-dirs-header">
        <span class="oc-dirs-title">${escapeHtml(t('card.topDirs'))}</span>
        <a class="oc-treemap-link" href="${webTreemap}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('card.openTreemap'))}</a>
      </div>
      <div class="oc-dir-list">${rowsHTML}</div>
    </div>`;
  } catch (_) {}
}

function startAnalysis({ owner, repo, ref, profile = 'standard', forceRefresh, onCompleted, onError, onStatus }) {
  stopPolling();
  const operation = _pollOperation;
  _pollStart = Date.now();
  let jobId;
  const profileField = profile && profile !== 'standard' ? { profile } : {};

  // Resolves (never rejects) when analysis finishes, fails, or is superseded
  // so in-place modal refresh callers can always settle their UI state.
  return new Promise(resolve => {
    let settled = false;
    const settle = outcome => {
      if (settled) return;
      settled = true;
      if (_pollSettle === settle) _pollSettle = null;
      resolve(outcome);
    };
    _pollSettle = settle;

    const handleError = (error) => {
      if (settled) return;
      if (operation !== _pollOperation) { settle({ ok: false, cancelled: true }); return; }
      const errObj = error || { code: 'unknown', message: t('card.error.title') };
      const detail = [errObj.detail || errObj.message || '', jobId ? `Job ${jobId}: GET /api/jobs/${encodeURIComponent(jobId)}` : '', errObj.retryAfterMs !== undefined ? `Retry after ${Math.ceil(errObj.retryAfterMs / 1000)} seconds.` : ''].filter(Boolean).join('\n');
      const enriched = { ...errObj, detail };
      settle({ ok: false, error: enriched });
      stopPolling();
      onError(enriched);
    };
    const handleCompleted = (report, cachedAt) => {
      if (settled) return;
      settle({ ok: true, report, cachedAt });
      stopPolling();
      onCompleted(report, cachedAt);
    };

    _deadlineTimer = setTimeout(() => handleError({ code: 'timeout', message: t('card.error.timedOut') }), POLL_TIMEOUT_MS);

    (async () => {
      try {
        const res = await chrome.runtime.sendMessage({ type: 'ANALYZE', owner, repo, ref, forceRefresh, ...profileField });
        if (operation !== _pollOperation) { settle({ ok: false, cancelled: true }); return; }
        if (res?.error) { handleError(res.error); return; }
        if (res?.type === 'CACHED') {
          handleCompleted(res.report, res.cachedAt);
          return;
        }
        if (res?.type !== 'JOB' || !res.jobId) { handleError({ code: 'unknown', message: t('card.error.title') }); return; }
        jobId = res.jobId;
        onStatus?.('queued');

        const pollUntilDone = async () => {
          if (operation !== _pollOperation) { settle({ ok: false, cancelled: true }); return; }
          let poll;
          try {
            poll = await chrome.runtime.sendMessage({ type: 'POLL', jobId, owner, repo, ref, ...profileField });
          } catch (_) {
            if (operation === _pollOperation && !settled) _pollTimer = setTimeout(pollUntilDone, pollingInterval(Date.now() - _pollStart));
            else settle({ ok: false, cancelled: true });
            return;
          }
          if (operation !== _pollOperation || settled) { settle({ ok: false, cancelled: true }); return; }
          if (!poll || poll.error) { handleError(poll?.error || { code: 'unknown', message: t('card.error.title') }); return; }
          if (poll.type === 'PENDING') {
            if (!POLLABLE_JOB_STATUSES.has(poll.status)) {
              handleError({ code: 'unknown', message: t('card.error.title') });
              return;
            }
            onStatus?.(poll.status === 'queued' ? 'queued' : 'running');
            _pollTimer = setTimeout(pollUntilDone, pollingInterval(Date.now() - _pollStart));
          } else if (poll.type === 'FAILED') {
            handleError(poll.error || { code: 'unknown', message: t('card.error.title') });
          } else if (poll.type === 'COMPLETED') {
            handleCompleted(poll.report, null);
          } else {
            handleError({ code: 'unknown', message: t('card.error.title') });
          }
        };
        _pollTimer = setTimeout(pollUntilDone, pollingInterval(0));
      } catch (err) {
        handleError({ code: 'unknown', message: err.message || t('card.error.title') });
      }
    })();
  });
}
