import { icon } from './octicons.js';
import panelCss from '../styles/panel.css?inline';
import { t } from '../i18n/index.js';
import { formatNumber, formatCompact, formatPercent, textReport, escapeHtml } from '../shared/format.js';
import { languageColor } from '../shared/chart.js';
import { sortRows } from '../shared/sort.js';
import { BUILD_INFO } from '../shared/buildInfo.js';
import { ANALYSIS_PROFILES } from '../shared/settings.js';
import { errorMessage } from '../shared/errors.js';
import { layoutTreemap, findTrail, nodeMetric, canDrill, nodeKey, inkForColor } from '../shared/treemap.js';
import { observeTheme } from './theme.js';
import { loadTree, getCachedTree } from './tree-cache.js';
import { pollDelay } from '../shared/poll.js';

let _panelHost = null;
let _prevFocus = null;
let _themeCleanup = null;
let _prevDocOverflow = null;
let _openRafs = [];
let _closing = false;
let _closeTimer = null;
let _closeEl = null;
let _closeEnd = null;
let _session = null;

// Dismissible star nudge shown in the panel footer. It stays until the user
// interacts with it once (clicks the link or the × close).
const STAR_REPO_URL = 'https://github.com/huanglizhuo/OctoCounts';
const STAR_SUCCESS_COUNT_KEY = 'starPromptSuccessCount';
const STAR_PROMPT_MIN_SUCCESSES = 4;
const RATING_PROMPT_MIN_SUCCESSES = 8;
const TABLE_COLS = ['name', 'files', 'lines', 'code', 'comments', 'blanks'];
const PANEL_PROFILE_TIMEOUT_MS = 5 * 60 * 1000;
const PANEL_POLLABLE_STATUSES = new Set(['queued', 'running', 'pending']);

const _raf = fn => typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 16);
const _caf = id => typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame(id) : clearTimeout(id);

function _cancelOpenRafs() {
  for (const id of _openRafs) _caf(id);
  _openRafs = [];
}

function _clearCloseWait() {
  if (_closeTimer !== null) { clearTimeout(_closeTimer); _closeTimer = null; }
  if (_closeEl && _closeEnd) _closeEl.removeEventListener('transitionend', _closeEnd);
  _closeEl = null;
  _closeEnd = null;
}

function _disposeSession() {
  if (!_session) return;
  _session.disposed = true;
  if (_session.pollTimer !== null) clearTimeout(_session.pollTimer);
  _session.pollTimer = null;
  _session.pollWake?.();
  _session.pollWake = null;
  _session = null;
}

function _releaseModalState() {
  _disposeSession();
  if (_themeCleanup) { _themeCleanup(); _themeCleanup = null; }
  if (_prevDocOverflow !== null) {
    document.documentElement.style.overflow = _prevDocOverflow;
    _prevDocOverflow = null;
  }
  document.removeEventListener('keydown', _escHandler, { capture: true });
  document.removeEventListener('keydown', _trapHandler, { capture: true });
  if (_prevFocus) {
    const prev = _prevFocus;
    _prevFocus = null;
    if (prev.isConnected !== false) prev.focus?.({ preventScroll: true });
  }
}

export function unmountPanel() {
  _closing = false;
  _cancelOpenRafs();
  _clearCloseWait();
  const host = _panelHost;
  _panelHost = null;
  if (host) host.remove();
  _releaseModalState();
}

function closePanel() {
  if (!_panelHost || _closing) return;
  const host = _panelHost;
  _closing = true;
  _cancelOpenRafs();
  _releaseModalState();

  const shadow = host.shadowRoot;
  const backdrop = shadow?.querySelector('.oc-backdrop');
  const panel = shadow?.querySelector('.oc-panel');
  if (!panel?.classList.contains('open')) {
    unmountPanel();
    return;
  }

  backdrop?.classList.remove('open');
  backdrop?.classList.add('closing');
  panel.classList.remove('open');

  _closeEnd = e => {
    if (e.target !== panel) return;
    if (e.propertyName && e.propertyName !== 'transform' && e.propertyName !== 'opacity') return;
    unmountPanel();
  };
  _closeEl = panel;
  panel.addEventListener('transitionend', _closeEnd);
  _closeTimer = setTimeout(unmountPanel, 280);
}

export function isPanelOpen() {
  return Boolean(_panelHost?.isConnected && !_closing);
}

function _escHandler(e) {
  if (e.key !== 'Escape' || _closing || !_panelHost) return;
  e.preventDefault();
  e.stopPropagation();
  closePanel();
}

function getDeepActiveElement() {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el ?? null;
}

function _trapHandler(e) {
  if (e.key !== 'Tab' || _closing || !_panelHost?.shadowRoot) return;
  const shadow = _panelHost.shadowRoot;
  const focusables = shadow.querySelectorAll('button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])');
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = shadow.activeElement;
  if (e.shiftKey) {
    if (!active || active === first) {
      e.preventDefault();
      last.focus({ preventScroll: true });
    }
  } else if (!active || active === last) {
    e.preventDefault();
    first.focus({ preventScroll: true });
  }
}

export function mountPanel({ report, owner, repo, ref = '', theme }) {
  unmountPanel();

  _prevFocus = getDeepActiveElement();
  const session = {
    host: null,
    shadow: null,
    owner,
    repo,
    ref: ref || report.refName || '',
    currentReport: report,
    currentTheme: theme,
    currentProfile: 'standard',
    standardCode: report.total?.code || 0,
    sortState: { key: 'code', dir: 'desc' },
    view: 'languages',
    loading: false,
    loadingProfile: '',
    loadError: '',
    loadSeq: 0,
    pollTimer: null,
    pollWake: null,
    disposed: false,
    structure: {
      reportId: '',
      tree: null,
      status: 'idle',
      activePath: '',
      metric: 'code',
      seq: 0,
    },
  };
  _session = session;

  _prevDocOverflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = 'hidden';

  const host = document.createElement('div');
  session.host = host;
  _panelHost = host;
  const shadow = host.attachShadow({ mode: 'open' });
  session.shadow = shadow;
  host.setAttribute('data-theme', theme);

  shadow.innerHTML = `<style>${panelCss}</style>${buildPanelHTML(report, theme)}`;
  document.body.appendChild(host);

  shadow.querySelector('.oc-pclose')?.focus({ preventScroll: true });

  const raf1 = _raf(() => {
    _openRafs = _openRafs.filter(id => id !== raf1);
    if (_panelHost !== host || !host.isConnected || _closing) return;
    const raf2 = _raf(() => {
      _openRafs = _openRafs.filter(id => id !== raf2);
      if (_panelHost !== host || !host.isConnected || _closing) return;
      shadow.querySelector('.oc-panel')?.classList.add('open');
      shadow.querySelector('.oc-backdrop')?.classList.add('open');
    });
    _openRafs.push(raf2);
  });
  _openRafs.push(raf1);

  _themeCleanup = observeTheme(host, nextTheme => {
    session.currentTheme = nextTheme;
    const donutWrap = shadow.querySelector('.oc-donut-wrap');
    if (donutWrap) {
      donutWrap.innerHTML = buildDonutHTML(session.currentReport, nextTheme);
      bindDonut(donutWrap);
    }
    if (session.view === 'structure') renderStructure(session);
  });
  bindDonut(shadow.querySelector('.oc-donut-wrap'));

  shadow.querySelector('.oc-pclose').addEventListener('click', closePanel);
  shadow.querySelector('.oc-backdrop').addEventListener('click', e => {
    if (!_closing && e.target === shadow.querySelector('.oc-backdrop')) closePanel();
  });
  document.addEventListener('keydown', _escHandler, { capture: true });
  document.addEventListener('keydown', _trapHandler, { capture: true });

  bindCopyBtn(shadow.querySelector('.oc-btn-txt'), () => textReport(session.currentReport), t('panel.txt'));
  bindCopyBtn(shadow.querySelector('.oc-btn-json'), () => JSON.stringify(session.currentReport, null, 2), t('panel.json'));
  bindCopyBtn(shadow.querySelector('.oc-btn-badge'), () => badgeMarkdown(session.currentReport), t('panel.badge'));

  shadow.querySelector('.oc-btn-refresh')?.addEventListener('click', () => {
    loadPanelReport(session, session.currentProfile, { forceRefresh: true });
  });

  shadow.querySelectorAll('.oc-pp-btn').forEach(btn => {
    btn.addEventListener('click', () => loadPanelReport(session, btn.dataset.profile));
  });

  shadow.querySelectorAll('.oc-view-btn').forEach(btn => {
    btn.addEventListener('click', () => applyView(session, btn.dataset.view));
  });

  shadow.querySelectorAll('.oc-metric-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      session.structure.metric = btn.dataset.metric === 'files' ? 'files' : 'code';
      renderStructure(session);
    });
  });

  const structureRoot = shadow.querySelector('.oc-structure');
  structureRoot?.addEventListener('keydown', e => {
    if (e.key !== 'Backspace' || session.view !== 'structure' || !session.structure.activePath) return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
    e.preventDefault();
    navigateUp(session);
  });

  bindTableSort(shadow, session.sortState, () => session.currentReport, () => session.currentTheme);
  renderProfileChrome(session);
  applyView(session, session.view);

  maybeShowGrowthNudge(shadow);
}

function isSessionAlive(session, seq) {
  return !session.disposed
    && _panelHost === session.host
    && session.host.isConnected
    && seq === session.loadSeq;
}

function renderProfileChrome(session) {
  const shadow = session.shadow;
  const displayedProfile = session.currentProfile;
  shadow.querySelectorAll('.oc-pp-btn').forEach(btn => {
    const id = btn.dataset.profile;
    btn.disabled = session.loading;
    btn.classList.toggle('active', id === displayedProfile);
    btn.classList.toggle('pending', session.loading && id === session.loadingProfile);
    btn.setAttribute('aria-pressed', String(id === displayedProfile));
  });

  const desc = shadow.querySelector('.oc-pp-desc');
  if (desc) desc.textContent = t(`card.profiles.${displayedProfile}.title`);

  const deltaEl = shadow.querySelector('.oc-pp-delta');
  if (deltaEl) {
    const code = session.currentReport?.total?.code;
    if (displayedProfile !== 'standard' && session.standardCode > 0 && typeof code === 'number') {
      const pct = ((code - session.standardCode) / session.standardCode) * 100;
      deltaEl.textContent = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}% ${t('panel.vsStandard')}`;
    } else {
      deltaEl.textContent = '';
    }
  }

  const status = shadow.querySelector('.oc-pp-status');
  if (status) {
    status.textContent = session.loadError || (session.loading ? t('panel.refreshing') : '');
    status.classList.toggle('error', Boolean(session.loadError));
  }

  const refreshBtn = shadow.querySelector('.oc-btn-refresh');
  if (refreshBtn) {
    refreshBtn.disabled = session.loading;
    refreshBtn.textContent = session.loading ? t('panel.refreshing') : t('panel.refresh');
  }

  shadow.querySelector('.oc-panel')?.classList.toggle('loading', session.loading);
}

async function sendAnalyze(session, profile, forceRefresh) {
  return chrome.runtime.sendMessage({
    type: 'ANALYZE',
    owner: session.owner,
    repo: session.repo,
    ref: session.ref,
    forceRefresh,
    profile,
  });
}

async function requestPanelReport(session, profile, forceRefresh, isAlive) {
  let first;
  if (!forceRefresh) {
    first = await sendAnalyze(session, profile, false);
    if (!isAlive()) return null;
    // Panel profile switch is an explicit user request: on a lookup cache miss
    // automatically promote to a real analysis instead of leaving a 404 state.
    if (first?.error?.code === 'analysis_required') {
      first = await sendAnalyze(session, profile, true);
    } else if (first?.error) {
      throw first.error;
    }
  } else {
    first = await sendAnalyze(session, profile, true);
  }
  if (!isAlive()) return null;
  if (first?.error) throw first.error;
  if (first?.type === 'CACHED' && first.report) return first.report;
  if (!first?.jobId) throw { message: t('card.error.title') };

  const jobId = first.jobId;
  const startedAt = Date.now();
  let lastStatus;
  while (isAlive() && Date.now() - startedAt < PANEL_PROFILE_TIMEOUT_MS) {
    const sentAt = Date.now();
    const poll = await chrome.runtime.sendMessage({
      type: 'POLL',
      jobId,
      owner: session.owner,
      repo: session.repo,
      ref: session.ref,
      profile,
    });
    if (!isAlive()) return null;
    if (poll?.error) throw poll.error;
    if (poll?.type === 'COMPLETED' && poll.report) return poll.report;
    if (poll?.type === 'FAILED') throw poll.error || { message: t('card.error.title') };
    if (poll?.type !== 'PENDING' || !PANEL_POLLABLE_STATUSES.has(poll.status)) {
      throw { message: t('card.error.title') };
    }

    const delay = pollDelay(Date.now() - startedAt, Date.now() - sentAt, poll.status !== lastStatus);
    lastStatus = poll.status;
    await new Promise(resolve => {
      session.pollTimer = setTimeout(() => {
        session.pollTimer = null;
        session.pollWake = null;
        resolve();
      }, delay);
      session.pollWake = resolve;
    });
  }
  if (!isAlive()) return null;
  throw { code: 'timeout', message: t('card.error.timedOut') };
}

async function loadPanelReport(session, profile, { forceRefresh = false } = {}) {
  if (!ANALYSIS_PROFILES.includes(profile) || session.disposed || session.loading) return;
  if (!forceRefresh && profile === session.currentProfile) return;

  const seq = ++session.loadSeq;
  session.loading = true;
  session.loadingProfile = profile;
  session.loadError = '';
  renderProfileChrome(session);
  const shadow = session.shadow;
  const isAlive = () => isSessionAlive(session, seq);

  try {
    const report = await requestPanelReport(session, profile, forceRefresh, isAlive);
    if (!isAlive() || !report) return;
    session.currentReport = report;
    if (profile === 'standard') session.standardCode = report.total?.code || session.standardCode;
    session.currentProfile = profile;
    applyReportUpdate(shadow, report, session.currentTheme, session.sortState);

    session.structure.activePath = '';
    session.structure.tree = null;
    session.structure.reportId = '';
    session.structure.status = 'idle';
    session.structure.seq++;
    if (session.view === 'structure') ensureTreeLoaded(session);
  } catch (error) {
    if (!isAlive()) return;
    session.loadError = errorMessage(error);
  } finally {
    if (isAlive()) {
      session.loading = false;
      session.loadingProfile = '';
      renderProfileChrome(session);
    }
  }
}

function applyView(session, view) {
  session.view = view === 'structure' ? 'structure' : 'languages';
  const shadow = session.shadow;
  const charts = shadow.querySelector('.oc-charts');
  const structure = shadow.querySelector('.oc-structure');
  if (charts) charts.hidden = session.view !== 'languages';
  if (structure) structure.hidden = session.view !== 'structure';
  shadow.querySelectorAll('.oc-view-btn').forEach(btn => {
    const active = btn.dataset.view === session.view;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  if (session.view === 'structure') ensureTreeLoaded(session);
}

function ensureTreeLoaded(session, forceReload = false) {
  const st = session.structure;
  const reportId = session.currentReport?.id;
  if (!reportId) {
    st.tree = null;
    st.reportId = '';
    st.status = 'unavailable';
    renderStructure(session);
    return;
  }

  if (!forceReload && st.reportId === reportId && (st.status === 'ready' || st.status === 'unavailable')) {
    renderStructure(session);
    return;
  }

  const cached = !forceReload ? getCachedTree(reportId) : null;
  if (cached?.root) {
    st.reportId = reportId;
    st.tree = cached;
    st.status = 'ready';
    renderStructure(session);
    return;
  }

  const seq = ++st.seq;
  st.reportId = reportId;
  st.status = 'loading';
  renderStructure(session);
  loadTree(reportId)
    .then(tree => {
      if (session.disposed || st.seq !== seq || session.currentReport?.id !== reportId) return;
      st.tree = tree;
      st.status = tree?.root ? 'ready' : 'unavailable';
      renderStructure(session);
    })
    .catch(() => {
      if (session.disposed || st.seq !== seq || session.currentReport?.id !== reportId) return;
      st.status = 'error';
      renderStructure(session);
    });
}

function repoDirUrl(session, dirPath) {
  const base = String(session.currentReport?.repository?.htmlUrl || `https://github.com/${session.owner}/${session.repo}`).replace(/\/+$/, '');
  const ref = encodeURIComponent(session.currentReport?.refName || session.ref || session.currentReport?.commitSha || 'HEAD');
  if (!dirPath) return `${base}/tree/${ref}`;
  return `${base}/tree/${ref}/${String(dirPath).split('/').map(encodeURIComponent).join('/')}`;
}

function treeInspectorHTML(session, node, viewTotal, metricLabel) {
  const st = session.structure;
  const metricValue = nodeMetric(node, st.metric);
  const share = formatPercent(metricValue, viewTotal);
  const langs = (node.languages || []).slice(0, 3);
  const langBits = langs.map(l => `<span class="oc-tree-lang">${escapeHtml(l.name)} ${formatPercent(l.code || 0, Math.max(node.stats?.code || 0, 1))}</span>`).join('');
  return `<div class="oc-ti-top">
      <code class="oc-ti-path" title="${escapeHtml(node.path || node.name)}">${escapeHtml(node.path || node.name)}</code>
      <span class="oc-ti-val">${formatNumber(metricValue)} ${escapeHtml(metricLabel)} · ${share}</span>
    </div>
    ${langBits ? `<div class="oc-ti-langs">${langBits}</div>` : ''}`;
}

function renderStructure(session) {
  const shadow = session.shadow;
  const st = session.structure;
  const rootEl = shadow.querySelector('.oc-structure');
  if (!rootEl || rootEl.hidden) return;

  shadow.querySelectorAll('.oc-metric-btn').forEach(btn => {
    const active = btn.dataset.metric === st.metric;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  const crumbs = shadow.querySelector('.oc-tree-crumbs');
  const note = shadow.querySelector('.oc-tree-note');
  const canvas = shadow.querySelector('.oc-tree-canvas');
  const inspector = shadow.querySelector('.oc-tree-inspector');
  const list = shadow.querySelector('.oc-tree-list');
  if (!crumbs || !canvas || !inspector || !list || !note) return;

  if (st.status !== 'ready' || !st.tree?.root) {
    crumbs.innerHTML = `<span class="oc-crumb-current">${escapeHtml(`${session.owner}/${session.repo}`)}</span>`;
    note.textContent = st.status === 'loading'
      ? t('panel.structureLoading')
      : st.status === 'error'
        ? t('panel.structureError')
        : t('panel.structureUnavailable');
    note.classList.toggle('error', st.status === 'error');
    canvas.innerHTML = st.status === 'error'
      ? `<button type="button" class="oc-tree-retry">${escapeHtml(t('card.error.tryAgain'))}</button>`
      : '';
    canvas.querySelector('.oc-tree-retry')?.addEventListener('click', () => ensureTreeLoaded(session, true));
    inspector.innerHTML = '';
    list.innerHTML = '';
    return;
  }

  note.classList.remove('error');
  const trail = findTrail(st.tree.root, st.activePath);
  const currentNode = trail[trail.length - 1] || st.tree.root;
  const parentNode = trail.length > 1 ? trail[trail.length - 2] : null;
  const metricLabel = st.metric === 'files' ? t('card.files') : t('card.code');
  const viewTotal = Math.max(nodeMetric(currentNode, st.metric), 1);

  const upHTML = parentNode
    ? `<button type="button" class="oc-tree-up" title="${escapeHtml(t('panel.upLabel'))}">${escapeHtml(t('panel.upLabel'))}</button>`
    : '';
  const crumbHTML = trail.map((node, idx) => {
    const isLast = idx === trail.length - 1;
    const sep = idx > 0 ? '<span class="oc-crumb-sep" aria-hidden="true">/</span>' : '';
    const name = idx === 0 ? (node.name || session.owner + '/' + session.repo) : node.name;
    return `${sep}<button type="button" class="oc-crumb-btn${isLast ? ' current' : ''}" data-path="${escapeHtml(node.path || '')}"${isLast ? ' disabled' : ''}>${escapeHtml(name)}</button>`;
  }).join('');
  crumbs.innerHTML = `${upHTML}${crumbHTML}<a class="oc-crumb-gh" href="${escapeHtml(repoDirUrl(session, currentNode.path || ''))}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(t('panel.open'))}" aria-label="${escapeHtml(t('panel.open'))}">${icon('link-external')}</a>`;

  const goTo = path => drillStructureTo(session, path);

  crumbs.querySelector('.oc-tree-up')?.addEventListener('click', () => goTo(parentNode?.path || ''));
  crumbs.querySelectorAll('.oc-crumb-btn:not(.current)').forEach(btn => {
    btn.addEventListener('click', () => goTo(btn.dataset.path || ''));
  });

  note.textContent = st.tree.truncated ? t('panel.structureTruncated') : '';

  const rawChildren = currentNode.children?.length ? currentNode.children : [currentNode];
  const entries = rawChildren.map((node, index) => ({
    node,
    key: nodeKey(node, index),
    value: nodeMetric(node, st.metric),
    color: node.isOther
      ? (session.currentTheme === 'light' ? '#8c959f' : '#6e7681')
      : languageColor(node.primaryLanguage || '', session.currentTheme),
  }));
  for (const e of entries) e.ink = inkForColor(e.color);

  const rects = layoutTreemap(entries);
  const rectByKey = new Map(rects.map(r => [r.key, r]));
  const entryByKey = new Map(entries.map(e => [e.key, e]));

  const tilesHTML = rects.map(rect => {
    const drillable = canDrill(rect.node);
    const share = formatPercent(rect.value, viewTotal);
    const aria = `${rect.node.path || rect.node.name} — ${formatNumber(rect.value)} ${metricLabel} (${share})`;
    const showTitle = rect.w >= 11 && rect.h >= 12;
    const showMeta = rect.w >= 15 && rect.h >= 22;
    const inner = `${showTitle ? `<span class="oc-tile-label">${escapeHtml(rect.node.name)}${drillable ? '<span class="oc-tile-mark">▸</span>' : ''}</span>` : ''}${showMeta ? `<span class="oc-tile-meta">${formatCompact(rect.value)} · ${share}</span>` : ''}`;
    const style = `left:${rect.x.toFixed(3)}%;top:${rect.y.toFixed(3)}%;width:${rect.w.toFixed(3)}%;height:${rect.h.toFixed(3)}%;background-color:${rect.color};color:${rect.ink}`;
    return drillable
      ? `<button type="button" class="oc-tile drillable" data-key="${escapeHtml(rect.key)}" style="${style}" aria-label="${escapeHtml(aria)}">${inner}</button>`
      : `<div class="oc-tile" data-key="${escapeHtml(rect.key)}" style="${style}" aria-hidden="true">${inner}</div>`;
  }).join('');
  canvas.innerHTML = tilesHTML;

  const listEntries = [...entries].sort((a, b) => b.value - a.value);
  const rowsHTML = listEntries.map(entry => {
    const drillable = canDrill(entry.node);
    const pct = formatPercent(entry.value, viewTotal);
    const nameInner = `<span class="oc-trow-dot" style="background:${entry.color}"></span><span class="oc-trow-label">${escapeHtml(entry.node.name)}${drillable ? ' ›' : ''}</span>`;
    const nameHTML = drillable
      ? `<button type="button" class="oc-trow-btn" data-key="${escapeHtml(entry.key)}">${nameInner}</button>`
      : `<span class="oc-trow-leaf">${nameInner}</span>`;
    return `<div class="oc-trow" data-key="${escapeHtml(entry.key)}">
      <div class="oc-trow-main">${nameHTML}<span class="oc-trow-vals">${formatCompact(entry.value)} · ${pct}</span></div>
      <span class="oc-trow-bar"><i style="width:${Math.min(100, Math.max(2, (entry.value / viewTotal) * 100)).toFixed(2)}%;background:${entry.color}"></i></span>
    </div>`;
  }).join('');
  list.innerHTML = rowsHTML;

  const defaultInspector = () => { inspector.innerHTML = treeInspectorHTML(session, currentNode, viewTotal, metricLabel); };
  const highlight = key => {
    canvas.querySelectorAll('.oc-tile').forEach(tile => {
      const on = tile.dataset.key === key;
      tile.classList.toggle('hovered', on);
      tile.classList.toggle('dim', !on);
    });
    list.querySelectorAll('.oc-trow').forEach(row => {
      row.classList.toggle('active', row.dataset.key === key);
    });
    const entry = entryByKey.get(key);
    if (entry) inspector.innerHTML = treeInspectorHTML(session, entry.node, viewTotal, metricLabel);
  };
  const clearHighlight = () => {
    canvas.querySelectorAll('.oc-tile').forEach(tile => {
      tile.classList.remove('hovered', 'dim');
    });
    list.querySelectorAll('.oc-trow.active').forEach(row => row.classList.remove('active'));
    defaultInspector();
  };

  canvas.querySelectorAll('.oc-tile').forEach(tile => {
    const key = tile.dataset.key;
    tile.addEventListener('mouseenter', () => highlight(key));
    tile.addEventListener('focus', () => highlight(key));
    tile.addEventListener('mouseleave', clearHighlight);
    tile.addEventListener('blur', clearHighlight);
    if (rectByKey.get(key)?.node && canDrill(entryByKey.get(key)?.node)) {
      tile.addEventListener('click', () => goTo(entryByKey.get(key).node.path || ''));
    }
  });

  list.querySelectorAll('.oc-trow').forEach(row => {
    const key = row.dataset.key;
    row.addEventListener('mouseenter', () => highlight(key));
    row.addEventListener('mouseleave', clearHighlight);
  });
  list.querySelectorAll('.oc-trow-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const entry = entryByKey.get(btn.dataset.key);
      if (entry) goTo(entry.node.path || '');
    });
  });

  defaultInspector();
}

function drillStructureTo(session, path) {
  session.structure.activePath = path || '';
  renderStructure(session);
  const shadow = session.shadow;
  const listEl = shadow.querySelector('.oc-tree-list');
  if (listEl) listEl.scrollTop = 0;
  (shadow.querySelector('.oc-tree-up') || shadow.querySelector('.oc-view-btn[data-view="structure"]'))?.focus({ preventScroll: true });
}

function navigateUp(session) {
  if (!session.structure.tree?.root) return;
  const trail = findTrail(session.structure.tree.root, session.structure.activePath);
  const parent = trail.length > 1 ? trail[trail.length - 2] : null;
  drillStructureTo(session, parent?.path || '');
}

function applyReportUpdate(shadow, report, theme, sortState) {
  if (!TABLE_COLS.includes(sortState.key)) {
    sortState.key = 'code';
    sortState.dir = 'desc';
  }

  const summary = shadow.querySelector('.oc-summary');
  if (summary) summary.innerHTML = buildSummaryHTML(report);

  const donutWrap = shadow.querySelector('.oc-donut-wrap');
  if (donutWrap) {
    donutWrap.innerHTML = buildDonutHTML(report, theme);
    bindDonut(donutWrap);
  }

  const wrap = shadow.querySelector('.oc-table-wrap');
  if (wrap) {
    const top = wrap.scrollTop, left = wrap.scrollLeft;
    wrap.innerHTML = buildTableHTML(report, theme, sortState.key, sortState.dir);
    wrap.scrollTop = top;
    wrap.scrollLeft = left;
  }

  const sha = String(report.commitSha || '').slice(0, 12);
  const webUrl = reportUrl(report);
  const prepo = shadow.querySelector('.oc-prepo');
  if (prepo) prepo.textContent = `${report.repository.owner}/${report.repository.name} @ ${sha}`;
  const compareLink = shadow.querySelector('.oc-popen-compare');
  if (compareLink) compareLink.href = `https://octocounts.com/compare?left=${encodeURIComponent(report.repository.htmlUrl)}`;
  const openLink = shadow.querySelector('.oc-popen-open');
  if (openLink) openLink.href = webUrl;
  const footerRight = shadow.querySelector('.oc-pfooter .right');
  if (footerRight) footerRight.textContent = `${report.cached ? t('panel.cached') : t('panel.fresh')} · ${report.refName} → ${sha}`;
}

async function maybeShowGrowthNudge(shadow) {
  let state;
  try {
    state = await chrome.storage.local.get({
      starPromptDismissed: false,
      ratingPromptDismissed: false,
      [STAR_SUCCESS_COUNT_KEY]: 0,
    });
  } catch (_) {
    return;
  }

  const successCount = Number(state[STAR_SUCCESS_COUNT_KEY] || 0);
  const panel = shadow.querySelector('.oc-panel');
  if (!panel || !panel.isConnected || panel.querySelector('.oc-growth-prompt')) return;

  if (!state.starPromptDismissed && successCount >= STAR_PROMPT_MIN_SUCCESSES) {
    appendGrowthPrompt(panel, {
      className: 'oc-star-prompt',
      linkClassName: 'oc-star-link',
      closeClassName: 'oc-star-close',
      href: STAR_REPO_URL,
      text: t('panel.starPrompt'),
      dismissLabel: t('panel.starDismiss'),
      storageKey: 'starPromptDismissed',
    });
    return;
  }

  if (!BUILD_INFO.ratingPromptEnabled) return;
  if (state.ratingPromptDismissed) return;
  if (successCount < RATING_PROMPT_MIN_SUCCESSES) return;

  appendGrowthPrompt(panel, {
    className: 'oc-rating-prompt',
    linkClassName: 'oc-rating-link',
    closeClassName: 'oc-rating-close',
    href: BUILD_INFO.reviewUrl,
    text: t('panel.ratingPrompt', { storeName: BUILD_INFO.storeName }),
    dismissLabel: t('panel.ratingDismiss'),
    storageKey: 'ratingPromptDismissed',
  });
}

function appendGrowthPrompt(panel, { className, linkClassName, closeClassName, href, text, dismissLabel, storageKey }) {
  const el = document.createElement('div');
  el.className = `oc-growth-prompt ${className}`;

  const link = document.createElement('a');
  link.className = `oc-growth-link ${linkClassName}`;
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = text;
  link.addEventListener('click', () => {
    chrome.storage.local.set({ [storageKey]: true }).catch(() => {});
  });

  const close = document.createElement('button');
  close.className = `oc-growth-close ${closeClassName}`;
  close.type = 'button';
  close.setAttribute('aria-label', dismissLabel);
  close.innerHTML = icon('x');
  close.addEventListener('click', () => {
    chrome.storage.local.set({ [storageKey]: true }).catch(() => {});
    el.remove();
  });

  el.appendChild(link);
  el.appendChild(close);
  panel.appendChild(el);
}

function bindCopyBtn(btn, getData, origLabel) {
  if (!btn) return;
  let resetTimer = null;
  btn.addEventListener('click', () => {
    const data = getData();
    if (!data || !navigator.clipboard?.writeText) return;
    navigator.clipboard.writeText(data).then(() => {
      if (resetTimer !== null) clearTimeout(resetTimer);
      btn.textContent = t('panel.copied');
      resetTimer = setTimeout(() => {
        resetTimer = null;
        if (btn.isConnected !== false) btn.textContent = origLabel;
      }, 1500);
    }).catch(() => {
      if (resetTimer !== null) { clearTimeout(resetTimer); resetTimer = null; }
      if (btn.isConnected !== false) btn.textContent = origLabel;
    });
  });
}

function buildSummaryHTML(report) {
  const total = report.total;
  return ['files', 'lines', 'code', 'comments', 'blanks'].map(k => `
    <div class="oc-sum-cell">
      <span class="oc-sum-val">${formatNumber(total[k])}</span>
      <span class="oc-sum-label">${t('panel.table.' + k)}</span>
    </div>`).join('');
}

function buildPanelHTML(report, theme) {
  const sha = String(report.commitSha || '').slice(0, 12);
  const webUrl = reportUrl(report);
  const cacheInfo = report.cached ? t('panel.cached') : t('panel.fresh');
  const logoUrl = chrome.runtime.getURL('icons/icon128.png');
  const pills = ANALYSIS_PROFILES.map(id => {
    const active = id === 'standard';
    return `<button type="button" class="oc-pp-btn${active ? ' active' : ''}" data-profile="${id}" data-text="${escapeHtml(t(`card.profiles.${id}.label`))}" aria-pressed="${active}">${escapeHtml(t(`card.profiles.${id}.label`))}</button>`;
  }).join('');

  return `
  <div class="oc-backdrop">
    <div class="oc-panel" role="dialog" aria-modal="true" aria-label="${t('panel.title')}">
      <div class="oc-pheader">
        <div class="oc-pheader-brand">
          <img class="oc-plogo-img" src="${logoUrl}" alt="">
          <div class="oc-pheader-titles">
            <span class="oc-plogo-text">${t('panel.title')}</span>
            <span class="oc-prepo">${escapeHtml(report.repository.owner)}/${escapeHtml(report.repository.name)} @ ${sha}</span>
          </div>
        </div>
        <div class="oc-pheader-right">
          <a class="oc-popen oc-popen-compare" href="https://octocounts.com/compare?left=${encodeURIComponent(report.repository.htmlUrl)}" target="_blank" rel="noopener noreferrer">${t('panel.compare')}${icon('link-external')}</a>
          <a class="oc-popen oc-popen-open" href="${webUrl}" target="_blank" rel="noopener noreferrer">${t('panel.open')}${icon('link-external')}</a>
          <button class="oc-pclose" title="${t('panel.closeTitle')}" aria-label="${t('panel.closeTitle')}">${icon('x')}</button>
        </div>
      </div>

      <div class="oc-panel-profiles">
        <div class="oc-pp-top">
          <div class="oc-pp-pills" role="group" aria-label="${escapeHtml(t('card.profilesAria'))}">${pills}</div>
          <span class="oc-pp-delta"></span>
        </div>
        <div class="oc-pp-desc">${escapeHtml(t('card.profiles.standard.title'))}</div>
        <div class="oc-pp-status" role="status" aria-live="polite"></div>
      </div>

      <div class="oc-summary">${buildSummaryHTML(report)}</div>

      <div class="oc-view-bar" role="group" aria-label="${escapeHtml(t('panel.viewsAria'))}">
        <button type="button" class="oc-view-btn active" data-view="languages" data-text="${escapeHtml(t('panel.viewLanguages'))}" aria-pressed="true">${escapeHtml(t('panel.viewLanguages'))}</button>
        <button type="button" class="oc-view-btn" data-view="structure" data-text="${escapeHtml(t('panel.viewStructure'))}" aria-pressed="false">${escapeHtml(t('panel.viewStructure'))}</button>
      </div>

      <div class="oc-charts">
        <div class="oc-donut-wrap">
          ${buildDonutHTML(report, theme)}
        </div>
        <div class="oc-table-wrap">
          ${buildTableHTML(report, theme, 'code', 'desc')}
        </div>
      </div>

      <div class="oc-structure" hidden>
        <div class="oc-tree-toolbar">
          <nav class="oc-tree-crumbs" aria-label="${escapeHtml(t('panel.viewStructure'))}"></nav>
          <div class="oc-tree-metric" role="group" aria-label="${escapeHtml(t('card.code'))}">
            <button type="button" class="oc-metric-btn active" data-metric="code" data-text="${escapeHtml(t('card.code'))}" aria-pressed="true">${escapeHtml(t('card.code'))}</button>
            <button type="button" class="oc-metric-btn" data-metric="files" data-text="${escapeHtml(t('card.files'))}" aria-pressed="false">${escapeHtml(t('card.files'))}</button>
          </div>
        </div>
        <div class="oc-tree-note"></div>
        <div class="oc-tree-canvas" role="group" aria-label="${escapeHtml(t('panel.viewStructure'))}"></div>
        <div class="oc-tree-inspector"></div>
        <div class="oc-tree-list"></div>
      </div>

      <div class="oc-pfooter">
        <div class="left">
          <button class="oc-export-btn oc-btn-txt">${t('panel.txt')}</button>
          <button class="oc-export-btn oc-btn-json">${t('panel.json')}</button>
          ${isGitHubReport(report) ? `<button class="oc-export-btn oc-btn-badge">${t('panel.badge')}</button>` : ''}
          <button class="oc-export-btn oc-btn-refresh">${t('panel.refresh')}</button>
        </div>
        <div class="right">
          ${cacheInfo} · ${escapeHtml(report.refName)} → ${sha}
        </div>
      </div>
    </div>
  </div>`;
}

function isGitHubReport(report) {
  const provider = String(report.repository.provider || '').toLowerCase();
  return provider === 'github' || report.repository.htmlUrl.includes('github.com/');
}

function reportUrl(report) {
  if (!isGitHubReport(report)) {
    return `https://octocounts.com/?url=${encodeURIComponent(report.repository.htmlUrl)}`;
  }
  const base = `https://octocounts.com/github/${encodeURIComponent(report.repository.owner)}/${encodeURIComponent(report.repository.name)}`;
  const ref = String(report.refName || '').trim();
  if (!ref) return base;
  const marker = looksLikeCommit(ref) ? 'commit' : 'tree';
  return `${base}/${marker}/${encodeRefPath(ref)}`;
}

function badgeMarkdown(report) {
  if (!isGitHubReport(report)) return '';
  const owner = encodeURIComponent(report.repository.owner);
  const repo = encodeURIComponent(report.repository.name);
  const ref = String(report.refName || '').trim();
  const refPath = ref ? `/${looksLikeCommit(ref) ? 'commit' : 'branch'}/${encodeRefPath(ref)}` : '';
  const badgeUrl = `https://api.octocounts.com/badge/${owner}/${repo}${refPath}`;
  return `[![OctoCounts](${badgeUrl})](${reportUrl(report)})`;
}

function encodeRefPath(ref) {
  return ref.trim().split('/').map(encodeURIComponent).join('/');
}

function looksLikeCommit(ref) {
  return /^[a-f0-9]{7,40}$/i.test(ref.trim());
}

function buildDonutHTML(report, theme) {
  const codeTotal = report.languages.reduce((s, l) => s + (l.stats.code || 0), 0);
  const useCode = codeTotal > 0;
  const valueOf = lang => (useCode ? (lang.stats.code || 0) : (lang.stats.lines || 0));
  const sorted = [...report.languages].sort((a, b) => valueOf(b) - valueOf(a));
  const total = sorted.reduce((s, l) => s + valueOf(l), 0);
  const metricLabel = useCode ? t('panel.table.code') : t('panel.lines');
  const r = 40, cx = 60, cy = 60, strokeW = 22;
  const circ = 2 * Math.PI * r;

  let offset = 0;
  const arcs = sorted.map((lang, idx) => {
    const color = languageColor(lang.name, theme);
    const value = valueOf(lang);
    const frac = total > 0 ? value / total : 0;
    const dash = frac * circ;
    const tip = `${lang.name}: ${formatPercent(value, total)} (${formatNumber(value)} ${metricLabel})`;
    const svg = `<circle class="oc-donut-arc" data-idx="${idx}" cx="${cx}" cy="${cy}" r="${r}" fill="none"
      stroke="${color}" stroke-width="${strokeW}" tabindex="0" role="img" aria-label="${escapeHtml(tip)}"
      stroke-dasharray="${dash.toFixed(2)} ${(circ - dash).toFixed(2)}"
      stroke-dashoffset="${(-offset).toFixed(2)}"
      transform="rotate(-90 ${cx} ${cy})"><title>${escapeHtml(tip)}</title></circle>`;
    offset += dash;
    return svg;
  });

  const legend = sorted.map((lang, idx) => {
    const color = languageColor(lang.name, theme);
    const pct = formatPercent(valueOf(lang), total);
    return `<div class="oc-legend-row" data-idx="${idx}" tabindex="0">
      <span class="oc-legend-dot" style="background:${color}"></span>
      <span class="oc-legend-name">${escapeHtml(lang.name)}</span>
      <span class="oc-legend-pct">${pct}</span>
    </div>`;
  }).join('');

  return `
    <svg class="oc-donut-svg" viewBox="0 0 120 120">
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--border)" stroke-width="${strokeW}"/>
      ${arcs.join('')}
      <text x="${cx}" y="${cy - 6}" text-anchor="middle" dominant-baseline="middle"
        class="oc-donut-num" fill="currentColor" font-size="14" font-weight="600">${formatCompact(total)}</text>
      <text x="${cx}" y="${cy + 10}" text-anchor="middle" dominant-baseline="middle"
        class="oc-donut-sub" fill="currentColor" font-size="12">${metricLabel}</text>
    </svg>
    <div class="oc-donut-readout">&nbsp;</div>
    <div class="oc-legend">${legend}</div>`;
}

function bindDonut(wrap) {
  if (!wrap) return;
  const arcs = [...wrap.querySelectorAll('.oc-donut-arc')];
  const rows = [...wrap.querySelectorAll('.oc-legend-row')];
  const readout = wrap.querySelector('.oc-donut-readout');

  const highlight = idx => {
    const key = String(idx);
    for (const arc of arcs) arc.classList.toggle('oc-dimmed', arc.dataset.idx !== key);
    for (const row of rows) row.classList.toggle('oc-active', row.dataset.idx === key);
    const label = arcs.find(arc => arc.dataset.idx === key)?.getAttribute('aria-label');
    if (readout) readout.textContent = label || '\u00a0';
  };
  const clear = () => {
    for (const arc of arcs) arc.classList.remove('oc-dimmed');
    for (const row of rows) row.classList.remove('oc-active');
    if (readout) readout.innerHTML = '&nbsp;';
  };

  for (const el of [...arcs, ...rows]) {
    const idx = el.dataset.idx;
    el.addEventListener('mouseenter', () => highlight(idx));
    el.addEventListener('mouseleave', clear);
    el.addEventListener('focus', () => highlight(idx));
    el.addEventListener('blur', clear);
  }
}

function buildTableHTML(report, theme, sortKey, sortDir) {
  const cols   = TABLE_COLS;
  const sorted = sortRows(report.languages, sortKey, sortDir);

  const headers = cols.map(c => {
    const active = c === sortKey ? ' active' : '';
    // Unsorted columns preview the direction a click would apply (CSS shows it on hover/focus).
    const up     = c === sortKey ? sortDir === 'asc' : c === 'name';
    const label  = c === 'name' ? t('panel.table.language') : t('panel.table.' + c);
    const ariaSort = c === sortKey ? ` aria-sort="${sortDir === 'asc' ? 'ascending' : 'descending'}"` : '';
    return `<th class="col-${c}${active}" data-col="${c}"${ariaSort}><button type="button" class="oc-th-btn">${label}${icon(up ? 'triangle-up' : 'triangle-down', 12)}</button></th>`;
  }).join('');

  const rows = sorted.map(lang => `
    <tr>
      <td>${escapeHtml(lang.name)}</td>
      ${['files', 'lines', 'code', 'comments', 'blanks'].map(k =>
        `<td>${formatNumber(lang.stats[k])}</td>`
      ).join('')}
    </tr>`).join('');

  const totals = report.total;
  const totalsRow = `
    <tr class="totals">
      <td>${t('panel.table.total')}</td>
      ${['files', 'lines', 'code', 'comments', 'blanks'].map(k =>
        `<td>${formatNumber(totals[k])}</td>`
      ).join('')}
    </tr>`;

  return `
    <table class="oc-table" data-sort-key="${sortKey}" data-sort-dir="${sortDir}">
      <thead><tr>${headers}</tr></thead>
      <tbody>${rows}${totalsRow}</tbody>
    </table>`;
}

function bindTableSort(shadow, sortState, getReport, getTheme) {
  const wrap = shadow.querySelector('.oc-table-wrap');
  if (!wrap || wrap._ocSortBound) return;
  wrap._ocSortBound = true;

  wrap.addEventListener('click', e => {
    const btn = e.target.closest('.oc-th-btn');
    if (!btn) return;
    const th = btn.closest('th[data-col]');
    if (!th || !wrap.contains(th)) return;
    const col = th.dataset.col;
    if (col === sortState.key) {
      sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc';
    } else {
      sortState.key = col;
      sortState.dir = col === 'name' ? 'asc' : 'desc';
    }
    const top = wrap.scrollTop, left = wrap.scrollLeft;
    wrap.innerHTML = buildTableHTML(getReport(), getTheme(), sortState.key, sortState.dir);
    wrap.scrollTop = top;
    wrap.scrollLeft = left;
    wrap.querySelector(`th[data-col="${col}"] .oc-th-btn`)?.focus({ preventScroll: true });
  });
}
