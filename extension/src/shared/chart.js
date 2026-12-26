import { t } from '../i18n/index.js';
import { formatNumber, formatPercent, escapeHtml } from './format.js';
import { readableOnDark } from './treemap.js';

const LANGUAGE_COLORS = {
  rust: '#CE422B',
  python: '#3572A5',
  javascript: '#F1E05A',
  typescript: '#3178C6',
  go: '#00ADD8',
  ruby: '#701516',
  java: '#B07219',
  c: '#555555',
  'c++': '#F34B7D',
  'c#': '#239120',
  swift: '#F05138',
  kotlin: '#7F52FF',
  scala: '#DC322F',
  php: '#4F5D95',
  html: '#E34C26',
  css: '#563D7C',
  shell: '#89E051',
  r: '#198CE7',
  dart: '#00B4AB',
  lua: '#000080',
  haskell: '#5E5086',
  elixir: '#6E4A7E',
  clojure: '#DB5855',
  perl: '#0298C3',
  vue: '#41B883',
  svelte: '#FF3E00',
  zig: '#EC915C',
  nix: '#7E7EFF',
  ocaml: '#3BE133',
  groovy: '#4298B8',
  powershell: '#012456',
  makefile: '#427819',
  dockerfile: '#384D54',
  json: '#292929',
  yaml: '#CB171E',
  toml: '#9C4221',
  markdown: '#083FA1',
  tex: '#3D6117',
};

const DARK_COLORS  = ['#3fb950','#58a6ff','#d29922','#79c0ff','#d2a8ff','#f85149'];
const LIGHT_COLORS = ['#1a7f37','#0969da','#9a6700','#0550ae','#6639ba','#d1242f'];

export function languageColor(name, theme = 'dark') {
  const canonical = LANGUAGE_COLORS[name.toLowerCase()];
  if (canonical) return theme === 'dark' ? readableOnDark(canonical) : canonical;
  const palette = theme === 'dark' ? DARK_COLORS : LIGHT_COLORS;
  const hash = [...name].reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
  return palette[hash % palette.length];
}

// Repos without any code (docs, data) are ranked by total lines instead.
export function shareMetric(report) {
  return report.languages.some(l => l.stats.code > 0) ? 'code' : 'lines';
}

// Language share bar shared by the card and the drawer: top five by code lines
// (total lines when nothing counts as code) plus "Other".
export function buildStackedBarHTML(report, theme) {
  const metric = shareMetric(report);
  const valueOf = l => l.stats[metric] || 0;
  const unit = t(`card.${metric}`);
  const sorted = [...report.languages].sort((a, b) => valueOf(b) - valueOf(a));
  const items = sorted.slice(0, 5).map(l => ({ label: l.name, value: valueOf(l), color: languageColor(l.name, theme) }));
  const other = sorted.slice(5).reduce((s, l) => s + valueOf(l), 0);
  if (other > 0) items.push({ label: 'Other', value: other, color: '#8b949e' });
  const total = items.reduce((s, i) => s + i.value, 0);
  if (total === 0) {
    return `<div class="oc-bar" aria-hidden="true"><div class="oc-bar-seg" style="flex:1;background:var(--border)"></div></div>`;
  }
  const segs = items.map(item => {
    const tip = `${item.label}: ${formatPercent(item.value, total)} (${formatNumber(item.value)} ${unit})`;
    return `<div class="oc-bar-seg" style="flex:${item.value};background:${item.color}" title="${escapeHtml(tip)}"></div>`;
  }).join('');
  return `<div class="oc-bar" aria-hidden="true">${segs}</div>`;
}
