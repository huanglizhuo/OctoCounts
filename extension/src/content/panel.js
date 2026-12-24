import panelCss from '../styles/panel.css?inline';
import { t } from '../i18n/index.js';
import { formatNumber, formatCompact, formatPercent, textReport, escapeHtml } from '../shared/format.js';
import { languageColor } from '../shared/chart.js';
import { sortRows } from '../shared/sort.js';
import { BUILD_INFO } from '../shared/buildInfo.js';
import { observeTheme } from './theme.js';

let _panelHost = null;
let _prevFocus = null;
let _themeCleanup = null;
let _prevDocOverflow = null;
let _openRafs = [];
let _closing = false;
let _closeTimer = null;
let _closeEl = null;
let _closeEnd = null;

// Dismissible star nudge shown in the panel footer. It stays until the user
// interacts with it once (clicks the link or the × close).
const STAR_REPO_URL = 'https://github.com/huanglizhuo/OctoCounts';
const STAR_SUCCESS_COUNT_KEY = 'starPromptSuccessCount';
const STAR_PROMPT_MIN_SUCCESSES = 4;
const RATING_PROMPT_MIN_SUCCESSES = 8;
const TABLE_COLS = ['name', 'files', 'lines', 'code', 'comments', 'blanks'];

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

function _releaseModalState() {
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
  // Consume the keystroke: GitHub registers its own Escape handlers (native
  // dialogs, command palette) and they must not fire simultaneously.
  e.preventDefault();
  e.stopPropagation();
  closePanel();
}

// The panel can open from a button inside the card's Shadow DOM, so the
// plain document.activeElement is the *host* — pierce into the shadow tree
// to find the actual button focus should return to on close.
function getDeepActiveElement() {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el ?? null;
}

// Keep Tab/Shift+Tab cycling inside the panel's shadow root while it is open:
// the panel claims aria-modal, so focus must not escape into the page.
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

export function mountPanel({ report, owner, repo, theme, onForceRefresh }) {
  unmountPanel();

  _prevFocus = getDeepActiveElement();
  let currentReport = report;
  let currentTheme = theme;
  const sortState = { key: 'code', dir: 'desc' };

  // Modal scroll lock: the page behind the panel must not scroll while the
  // dialog is open. The previous value is saved so GitHub's own inline
  // styling (if any) is restored intact on close.
  _prevDocOverflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = 'hidden';

  const host = document.createElement('div');
  _panelHost = host;
  const shadow = host.attachShadow({ mode: 'open' });
  host.setAttribute('data-theme', theme);

  shadow.innerHTML = `<style>${panelCss}</style>${buildPanelHTML(report, theme)}`;
  document.body.appendChild(host);

  // Focus is usable immediately; .open is added on the next frames so the
  // slide transition starts from the off-screen position. Every frame checks
  // the host is still the live panel so a fast close cannot refocus a detached
  // button after _prevFocus was restored.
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

  // Follow GitHub theme switches while the panel is open. Donut arc and
  // legend colors are baked into the markup at build time, so the chart
  // region is rebuilt with the new palette; the rest lives in CSS tokens
  // and updates via the data-theme attribute alone.
  _themeCleanup = observeTheme(host, nextTheme => {
    currentTheme = nextTheme;
    const donutWrap = shadow.querySelector('.oc-donut-wrap');
    if (donutWrap) {
      donutWrap.innerHTML = buildDonutHTML(currentReport, nextTheme);
      bindDonut(donutWrap);
    }
  });
  bindDonut(shadow.querySelector('.oc-donut-wrap'));

  // Close handlers
  shadow.querySelector('.oc-pclose').addEventListener('click', closePanel);
  shadow.querySelector('.oc-backdrop').addEventListener('click', e => {
    if (!_closing && e.target === shadow.querySelector('.oc-backdrop')) closePanel();
  });
  document.addEventListener('keydown', _escHandler, { capture: true });
  document.addEventListener('keydown', _trapHandler, { capture: true });

  // Export with copy feedback (read currentReport lazily so refreshed data is copied)
  bindCopyBtn(shadow.querySelector('.oc-btn-txt'), () => textReport(currentReport), t('panel.txt'));
  bindCopyBtn(shadow.querySelector('.oc-btn-json'), () => JSON.stringify(currentReport, null, 2), t('panel.json'));
  bindCopyBtn(shadow.querySelector('.oc-btn-badge'), () => badgeMarkdown(currentReport), t('panel.badge'));

  // Force refresh in place: keep header/footer chrome (and focus on the
  // refresh button) while swapping only the data regions.
  const refreshBtn = shadow.querySelector('.oc-btn-refresh');
  refreshBtn?.addEventListener('click', () => {
    if (refreshBtn.disabled || _closing || _panelHost !== host) return;
    refreshBtn.disabled = true;
    refreshBtn.textContent = t('panel.refreshing');
    Promise.resolve()
      .then(() => onForceRefresh?.())
      .then(nextReport => {
        if (!nextReport || _panelHost !== host || !host.isConnected || _closing) return;
        currentReport = nextReport;
        applyReportUpdate(shadow, currentReport, currentTheme, sortState);
      })
      .catch(() => {})
      .finally(() => {
        if (_panelHost !== host || !host.isConnected || !refreshBtn.isConnected) return;
        refreshBtn.disabled = false;
        refreshBtn.textContent = t('panel.refresh');
      });
  });

  // Sortable table
  bindTableSort(shadow, sortState, () => currentReport, () => currentTheme);

  // One-time growth nudge shown after repeated successful use.
  maybeShowGrowthNudge(shadow);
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
  const treemapLink = shadow.querySelector('.oc-popen-treemap');
  if (treemapLink) treemapLink.href = `${webUrl}#directory-structure`;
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
  close.textContent = '×';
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
      <span class="oc-sum-val${k === 'code' ? ' accent' : ''}">${formatNumber(total[k])}</span>
      <span class="oc-sum-label">${t('panel.table.' + k)}</span>
    </div>`).join('');
}

function buildPanelHTML(report, theme) {
  const sha = String(report.commitSha || '').slice(0, 12);
  const webUrl = reportUrl(report);
  const cacheInfo = report.cached ? t('panel.cached') : t('panel.fresh');

  const logoUrl = chrome.runtime.getURL('icons/icon128.png');

  return `
  <div class="oc-backdrop">
    <div class="oc-panel" role="dialog" aria-modal="true" aria-label="${t('panel.title')}">
      <div class="oc-pheader">
        <div class="oc-pheader-brand">
          <img class="oc-plogo-img" src="${logoUrl}" alt="">
          <span class="oc-plogo-text">${t('panel.title')}</span>
        </div>
        <div class="oc-pheader-right">
          <span class="oc-prepo">${escapeHtml(report.repository.owner)}/${escapeHtml(report.repository.name)} @ ${sha}</span>
          <a class="oc-popen oc-popen-treemap" href="${webUrl}#directory-structure" target="_blank" rel="noopener noreferrer">${t('panel.treemap')}</a>
          <a class="oc-popen oc-popen-compare" href="https://octocounts.com/compare?left=${encodeURIComponent(report.repository.htmlUrl)}" target="_blank" rel="noopener noreferrer">${t('panel.compare')}</a>
          <a class="oc-popen oc-popen-open" href="${webUrl}" target="_blank" rel="noopener noreferrer">${t('panel.open')}</a>
          <button class="oc-pclose" title="${t('panel.closeTitle')}" aria-label="${t('panel.closeTitle')}">×</button>
        </div>
      </div>

      <div class="oc-summary">${buildSummaryHTML(report)}</div>

      <div class="oc-charts">
        <div class="oc-donut-wrap">
          ${buildDonutHTML(report, theme)}
        </div>
        <div class="oc-table-wrap">
          ${buildTableHTML(report, theme, 'code', 'desc')}
        </div>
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
  // Slices follow stats.code — the same metric as the sidebar card's stacked
  // bar and the table's default sort — so all three views agree. stats.lines
  // is only a fallback for reports whose code totals are all zero.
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
      <text x="${cx}" y="${cy - 4}" text-anchor="middle" dominant-baseline="middle"
        class="oc-donut-num" fill="currentColor" font-size="11">${formatCompact(total)}</text>
      <text x="${cx}" y="${cy + 9}" text-anchor="middle" dominant-baseline="middle"
        class="oc-donut-sub" fill="currentColor" font-size="9">${metricLabel}</text>
    </svg>
    <div class="oc-donut-readout">&nbsp;</div>
    <div class="oc-legend">${legend}</div>`;
}

function bindDonut(wrap) {
  if (!wrap || wrap._ocDonutBound) return;
  wrap._ocDonutBound = true;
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
    const arrow  = c === sortKey ? (sortDir === 'asc' ? ' ↑' : ' ↓') : '';
    const label  = c === 'name' ? t('panel.table.language') : t('panel.table.' + c);
    const ariaSort = c === sortKey ? ` aria-sort="${sortDir === 'asc' ? 'ascending' : 'descending'}"` : '';
    return `<th class="col-${c}${active}" data-col="${c}"${ariaSort}><button type="button" class="oc-th-btn">${label}${arrow}</button></th>`;
  }).join('');

  const rows = sorted.map(lang => `
    <tr>
      <td>${escapeHtml(lang.name)}</td>
      ${['files', 'lines', 'code', 'comments', 'blanks'].map(k =>
        `<td${k === 'code' ? ' class="accent"' : ''}>${formatNumber(lang.stats[k])}</td>`
      ).join('')}
    </tr>`).join('');

  const totals = report.total;
  const totalsRow = `
    <tr class="totals">
      <td>${t('panel.table.total')}</td>
      ${['files', 'lines', 'code', 'comments', 'blanks'].map(k =>
        `<td${k === 'code' ? ' class="accent"' : ''}>${formatNumber(totals[k])}</td>`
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
    // Re-rendering just replaced the focused header button; put focus back on
    // the new one without scrolling the table container back to the top.
    wrap.querySelector(`th[data-col="${col}"] .oc-th-btn`)?.focus({ preventScroll: true });
  });
}
