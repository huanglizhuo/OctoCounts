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
let _prevDocOverflow = '';

// Dismissible star nudge shown in the panel footer. It stays until the user
// interacts with it once (clicks the link or the × close).
const STAR_REPO_URL = 'https://github.com/huanglizhuo/OctoCounts';
const STAR_SUCCESS_COUNT_KEY = 'starPromptSuccessCount';
const STAR_PROMPT_MIN_SUCCESSES = 4;
const RATING_PROMPT_MIN_SUCCESSES = 8;

export function unmountPanel() {
  if (_panelHost) {
    _panelHost.remove();
    _panelHost = null;
  }
  _themeCleanup?.();
  _themeCleanup = null;
  // Release the page scroll lock taken in mountPanel().
  document.documentElement.style.overflow = _prevDocOverflow;
  _prevDocOverflow = '';
  document.removeEventListener('keydown', _escHandler);
  document.removeEventListener('keydown', _trapHandler);
  _prevFocus?.focus();
  _prevFocus = null;
}

function _escHandler(e) {
  if (e.key !== 'Escape') return;
  // Consume the keystroke: GitHub registers its own Escape handlers (native
  // dialogs, command palette) and they must not fire simultaneously.
  e.preventDefault();
  e.stopPropagation();
  unmountPanel();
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
  if (e.key !== 'Tab' || !_panelHost?.shadowRoot) return;
  const shadow = _panelHost.shadowRoot;
  const focusables = shadow.querySelectorAll('button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])');
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = shadow.activeElement;
  if (e.shiftKey) {
    if (!active || active === first) {
      e.preventDefault();
      last.focus();
    }
  } else if (!active || active === last) {
    e.preventDefault();
    first.focus();
  }
}

export function mountPanel({ report, owner, repo, theme, onForceRefresh }) {
  unmountPanel();

  _prevFocus = getDeepActiveElement();

  // Modal scroll lock: the page behind the panel must not scroll while the
  // dialog is open. The previous value is saved so GitHub's own inline
  // styling (if any) is restored intact on close.
  _prevDocOverflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = 'hidden';

  _panelHost = document.createElement('div');
  const shadow = _panelHost.attachShadow({ mode: 'open' });
  _panelHost.setAttribute('data-theme', theme);

  shadow.innerHTML = `<style>${panelCss}</style>${buildPanelHTML(report, theme)}`;
  document.body.appendChild(_panelHost);

  // Follow GitHub theme switches while the panel is open. Donut arc and
  // legend colors are baked into the markup at build time, so the chart
  // region is rebuilt with the new palette; the rest lives in CSS tokens
  // and updates via the data-theme attribute alone.
  _themeCleanup = observeTheme(_panelHost, nextTheme => {
    const donutWrap = shadow.querySelector('.oc-donut-wrap');
    if (donutWrap) donutWrap.innerHTML = buildDonutHTML(report, nextTheme);
  });

  // Animate open
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      shadow.querySelector('.oc-panel')?.classList.add('open');
      // Focus close button after animation settles
      shadow.querySelector('.oc-pclose')?.focus();
    });
  });

  // Close handlers
  shadow.querySelector('.oc-pclose').addEventListener('click', unmountPanel);
  shadow.querySelector('.oc-backdrop').addEventListener('click', e => {
    if (e.target === shadow.querySelector('.oc-backdrop')) unmountPanel();
  });
  document.addEventListener('keydown', _escHandler);
  document.addEventListener('keydown', _trapHandler);

  // Export with copy feedback
  bindCopyBtn(shadow.querySelector('.oc-btn-txt'), textReport(report), t('panel.txt'));
  bindCopyBtn(shadow.querySelector('.oc-btn-json'), JSON.stringify(report, null, 2), t('panel.json'));
  bindCopyBtn(shadow.querySelector('.oc-btn-badge'), badgeMarkdown(report), t('panel.badge'));

  // Force refresh
  const refreshBtn = shadow.querySelector('.oc-btn-refresh');
  refreshBtn?.addEventListener('click', () => {
    refreshBtn.disabled = true;
    refreshBtn.textContent = t('panel.refreshing');
    onForceRefresh?.();
  });

  // Sortable table
  bindTableSort(shadow, report, theme, 'code', 'desc');

  // One-time growth nudge shown after repeated successful use.
  maybeShowGrowthNudge(shadow);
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
  if (!panel || panel.querySelector('.oc-growth-prompt')) return;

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

function bindCopyBtn(btn, data, origLabel) {
  if (!btn || !data) return;
  btn.addEventListener('click', () => {
    navigator.clipboard.writeText(data).then(() => {
      btn.textContent = t('panel.copied');
      setTimeout(() => { btn.textContent = origLabel; }, 1500);
    }).catch(() => {});
  });
}

function buildPanelHTML(report, theme) {
  const total   = report.total;
  const sha = report.commitSha.slice(0, 12);
  const webUrl = reportUrl(report);

  const summaryHTML = ['files', 'lines', 'code', 'comments', 'blanks'].map(k => `
    <div class="oc-sum-cell">
      <span class="oc-sum-val${k === 'code' ? ' accent' : ''}">${formatNumber(total[k])}</span>
      <span class="oc-sum-label">${t('panel.table.' + k)}</span>
    </div>`).join('');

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
          <a class="oc-popen" href="${webUrl}#directory-structure" target="_blank" rel="noopener noreferrer">${t('panel.treemap')}</a>
          <a class="oc-popen" href="https://octocounts.com/compare?left=${encodeURIComponent(report.repository.htmlUrl)}" target="_blank" rel="noopener noreferrer">${t('panel.compare')}</a>
          <a class="oc-popen" href="${webUrl}" target="_blank" rel="noopener noreferrer">${t('panel.open')}</a>
          <button class="oc-pclose" title="${t('panel.closeTitle')}" aria-label="${t('panel.closeTitle')}">×</button>
        </div>
      </div>

      <div class="oc-summary">${summaryHTML}</div>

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
  const arcs = sorted.map(lang => {
    const color = languageColor(lang.name, theme);
    const value = valueOf(lang);
    const frac = total > 0 ? value / total : 0;
    const dash = frac * circ;
    const tip = `${lang.name}: ${formatPercent(value, total)} (${formatNumber(value)} ${metricLabel})`;
    const svg = `<circle class="oc-donut-arc" cx="${cx}" cy="${cy}" r="${r}" fill="none"
      stroke="${color}" stroke-width="${strokeW}"
      stroke-dasharray="${dash.toFixed(2)} ${(circ - dash).toFixed(2)}"
      stroke-dashoffset="${(-offset).toFixed(2)}"
      transform="rotate(-90 ${cx} ${cy})"><title>${escapeHtml(tip)}</title></circle>`;
    offset += dash;
    return svg;
  });

  const legend = sorted.map(lang => {
    const color = languageColor(lang.name, theme);
    const pct = formatPercent(valueOf(lang), total);
    return `<div class="oc-legend-row">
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
    <div class="oc-legend">${legend}</div>`;
}

function buildTableHTML(report, theme, sortKey, sortDir) {
  const cols   = ['name', 'files', 'lines', 'code', 'comments', 'blanks'];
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

function bindTableSort(shadow, report, theme, initKey, initDir) {
  let key = initKey, dir = initDir;

  const onHeaderClick = e => {
    const th = e.target.closest('th[data-col]');
    if (!th) return;
    const col = th.dataset.col;
    if (col === key) {
      dir = dir === 'asc' ? 'desc' : 'asc';
    } else {
      key = col;
      dir = col === 'name' ? 'asc' : 'desc';
    }
    const wrap = shadow.querySelector('.oc-table-wrap');
    wrap.innerHTML = buildTableHTML(report, theme, key, dir);
    wrap.querySelector('.oc-table thead').addEventListener('click', onHeaderClick);
    // Re-rendering just replaced the focused header button; put focus back on
    // the new one so keyboard users are not dropped onto <body>.
    wrap.querySelector(`th[data-col="${col}"] .oc-th-btn`)?.focus();
  };

  shadow.querySelector('.oc-table thead')?.addEventListener('click', onHeaderClick);
}
