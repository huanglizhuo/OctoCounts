import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { build } from 'vite';
import en from '../src/locales/en.json' with { type: 'json' };

const ROOT = new URL('../src/content/', import.meta.url).pathname;
const VIRTUAL_ID = 'virtual:panel-card-ui-test';

const { output } = await build({
  configFile: false,
  logLevel: 'silent',
  define: {
    __OCTO_BUILD_TARGET__: '"chrome"',
    __OCTO_STORE_NAME__: '"Chrome"',
    __OCTO_REVIEW_URL__: '""',
    __OCTO_EXTENSION_VERSION__: '"test"',
    __OCTO_RATING_PROMPT_ENABLED__: 'false',
  },
  plugins: [{
    name: 'panel-card-ui-entry',
    resolveId(id) {
      if (id === VIRTUAL_ID) return `\0${VIRTUAL_ID}`;
      return null;
    },
    load(id) {
      if (id === `\0${VIRTUAL_ID}`) {
        return [
          `import * as panel from ${JSON.stringify(`${ROOT}panel.js`)};`,
          `import * as card from ${JSON.stringify(`${ROOT}card.js`)};`,
          `import { formatPercent } from ${JSON.stringify(`${ROOT}../shared/format.js`)};`,
          `import { shareMetric, buildStackedBarHTML } from ${JSON.stringify(`${ROOT}../shared/chart.js`)};`,
          'globalThis.__panelCardTest = { ...panel, ...card, formatPercent, shareMetric, buildStackedBarHTML };',
        ].join('\n');
      }
      return null;
    },
  }],
  build: {
    write: false,
    minify: false,
    rollupOptions: {
      input: VIRTUAL_ID,
      output: { format: 'iife', name: 'PanelCardTest' },
    },
  },
});
const code = output.find(item => item.type === 'chunk').code;

function makeReport(overrides = {}) {
  return {
    commitSha: 'abcdef1234567890',
    refName: 'main',
    cached: false,
    repository: { owner: 'octo', name: 'demo', htmlUrl: 'https://github.com/octo/demo', provider: 'github' },
    total: { code: 120, files: 4, lines: 160, comments: 25, blanks: 15 },
    languages: [
      { name: 'JavaScript', stats: { code: 100, files: 3, lines: 130, comments: 20, blanks: 10 } },
      { name: 'TypeScript', stats: { code: 20, files: 1, lines: 30, comments: 5, blanks: 5 } },
    ],
    ...overrides,
  };
}

function createHarness({ writeText } = {}) {
  const { document, window, MutationObserver, Event } = parseHTML(
    '<!doctype html><html><body><div id="grid"><div id="native-langs"><ul><li>a</li><li>b</li></ul></div></div></body></html>',
  );
  document.documentElement.dataset.colorMode = 'dark';
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  let selectionText = '';
  window.getSelection = () => ({ toString: () => selectionText });

  const focusLog = [];
  const shadows = new Set();
  // Track every shadow root so focus polyfill clears activeElement on blur-away roots like browsers do.
  let elProto = Object.getPrototypeOf(document.createElement('div'));
  while (elProto && !Object.prototype.hasOwnProperty.call(elProto, 'attachShadow')) elProto = Object.getPrototypeOf(elProto);
  const nativeAttach = elProto.attachShadow;
  elProto.attachShadow = function (opts) {
    const sh = nativeAttach.call(this, opts);
    shadows.add(sh);
    sh.activeElement = null;
    return sh;
  };
  document.activeElement = null;
  let proto = Object.getPrototypeOf(document.createElement('button'));
  while (proto && !Object.prototype.hasOwnProperty.call(proto, 'focus')) proto = Object.getPrototypeOf(proto);
  proto.focus = function (opts) {
    focusLog.push({ el: this, opts });
    const root = this.getRootNode();
    for (const sh of shadows) sh.activeElement = sh === root ? this : null;
    document.activeElement = root?.host ? root.host : this;
    this.dispatchEvent(new Event('focus'));
  };

  let clock = 0;
  let nextTimerId = 0;
  const timers = new Map();
  const fakeSetTimeout = (cb, ms = 0) => {
    const id = ++nextTimerId;
    timers.set(id, { cb, at: clock + Number(ms || 0) });
    return id;
  };
  const fakeClearTimeout = id => { timers.delete(id); };

  let nextRafId = 0;
  const rafs = new Map();
  const fakeRaf = cb => { const id = ++nextRafId; rafs.set(id, cb); return id; };
  const fakeCancelRaf = id => { rafs.delete(id); };

  const messages = [];
  const clipboardWrites = [];
  let clipboardImpl = writeText || (async () => {});
  const messageHandler = { fn: null };
  const chrome = {
    i18n: { getUILanguage: () => 'en' },
    runtime: {
      getURL: p => `chrome-extension://test/${p}`,
      sendMessage(message) {
        messages.push(message);
        return Promise.resolve(messageHandler.fn ? messageHandler.fn(message) : {});
      },
    },
    storage: {
      local: {
        async get(defaults) { return defaults && typeof defaults === 'object' ? defaults : {}; },
        async set() {},
        async remove() {},
      },
      sync: {
        writes: [],
        async get() { return {}; },
        async set(obj) { this.writes.push(obj); },
        async remove() {},
      },
      onChanged: { addListener() {} },
    },
  };

  const location = new URL('https://github.com/octo/demo');
  const sandbox = {
    document,
    window,
    location,
    MutationObserver,
    chrome,
    URL,
    console,
    navigator: {
      language: 'en-US',
      clipboard: {
        writeText(text) {
          clipboardWrites.push(text);
          return clipboardImpl(text);
        },
      },
    },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    requestAnimationFrame: fakeRaf,
    cancelAnimationFrame: fakeCancelRaf,
  };
  runInNewContext(code, sandbox);
  const api = sandbox.__panelCardTest;

  async function tick(ms = 0) {
    await setImmediate();
    const end = clock + ms;
      for (;;) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      clock = next[1].at;
      timers.delete(next[0]);
      next[1].cb();
      await setImmediate();
    }
    clock = end;
    await setImmediate();
  }

  function flushRafs() {
    const batch = [...rafs.values()];
    rafs.clear();
    for (const cb of batch) cb();
  }

  function keydown(key, target = document) {
    const e = new Event('keydown', { bubbles: true, cancelable: true });
    e.key = key;
    target.dispatchEvent(e);
    return e;
  }

  return {
    document, window, Event, chrome, api, focusLog, messages, clipboardWrites, rafs,
    syncWrites: chrome.storage.sync.writes,
    tick, flushRafs, keydown,
    setSelection: text => { selectionText = text; },
    setWriteText: fn => { clipboardImpl = fn; },
    setMessageHandler: fn => { messageHandler.fn = fn; },
  };
}

const panelShadow = h => {
  const hosts = [...documentHosts(h.document)];
  const host = hosts.find(n => n.shadowRoot?.querySelector('.oc-panel'));
  return host ? { host, shadow: host.shadowRoot } : { host: null, shadow: null };
};
function documentHosts(doc) {
  return [...doc.body.childNodes].filter(n => n.nodeType === 1);
}

test('panel focuses close immediately, cancels rAFs on early close, and animates close once', async () => {
  const h = createHarness();
  const outside = h.document.createElement('button');
  h.document.body.appendChild(outside);
  outside.focus({ preventScroll: true });
  h.focusLog.length = 0;

  const report = makeReport();
  h.api.mountPanel({ report, owner: 'octo', repo: 'demo', theme: 'dark', onForceRefresh: async () => null });
  const { host, shadow } = panelShadow(h);
  assert.ok(host?.isConnected);
  assert.equal(h.document.documentElement.style.overflow, 'hidden');
  assert.equal(shadow.querySelector('.oc-panel').classList.contains('open'), false);
  assert.equal(h.focusLog.length, 1, 'close button focused synchronously on mount');
  assert.equal(h.focusLog[0].el, shadow.querySelector('.oc-pclose'));
  assert.equal(h.focusLog[0].opts?.preventScroll, true);

  // Escape before rAFs run: cancel pending frames and restore focus once.
  const esc = h.keydown('Escape');
  assert.equal(esc.defaultPrevented, true);
  assert.equal(host.isConnected, false, 'panel that never opened is removed immediately');
  assert.equal(h.document.documentElement.style.overflow, '');
  assert.equal(h.rafs.size, 0, 'pending open rAFs cancelled');
  const focusesAfterClose = h.focusLog.filter(f => f.el === outside).length;
  assert.equal(focusesAfterClose, 1);
  h.flushRafs();
  assert.ok(h.focusLog.at(-1).el === outside, 'no late rAF callback re-focuses detached close button')

  // Normal open + animated close via Escape (capture-registered on document).
  h.api.mountPanel({ report, owner: 'octo', repo: 'demo', theme: 'dark' });
  const second = panelShadow(h);
  h.flushRafs();
  h.flushRafs();
  assert.equal(second.shadow.querySelector('.oc-panel').classList.contains('open'), true);
  assert.equal(second.shadow.querySelector('.oc-backdrop').classList.contains('open'), true);
  const restoreBefore = h.focusLog.filter(f => f.el === outside).length;

  h.keydown('Escape');
  assert.equal(second.host.isConnected, true, 'closing keeps host for exit transition');
  assert.equal(second.shadow.querySelector('.oc-panel').classList.contains('open'), false);
  assert.equal(second.shadow.querySelector('.oc-backdrop').classList.contains('closing'), true);
  assert.equal(h.api.isPanelOpen(), false);
  assert.equal(h.document.documentElement.style.overflow, '');
  assert.equal(h.focusLog.filter(f => f.el === outside).length, restoreBefore + 1, 'focus restored at close start');

  // Double Escape during closing is idempotent; transitionend finishes teardown early.
  h.keydown('Escape');
  assert.equal(second.host.isConnected, true);
  const te = new h.Event('transitionend');
  te.propertyName = 'transform';
  second.shadow.querySelector('.oc-panel').dispatchEvent(te);
  assert.equal(second.host.isConnected, false);
  assert.equal(h.focusLog.filter(f => f.el === outside).length, restoreBefore + 1, 'focus not restored twice at removal');
  await h.tick(500);
  assert.equal(second.host.isConnected, false);

  // Fallback timer removes host when transitionend never fires.
  h.api.mountPanel({ report, owner: 'octo', repo: 'demo', theme: 'dark' });
  const third = panelShadow(h);
  h.flushRafs();
  h.flushRafs();
  third.shadow.querySelector('.oc-pclose').click();
  assert.equal(third.host.isConnected, true);
  assert.equal(third.shadow.querySelector('.oc-backdrop').classList.contains('closing'), true);
  await h.tick(300);
  assert.equal(third.host.isConnected, false);
  h.api.unmountPanel();
});

test('panel sort targets buttons with preventScroll, refreshes in place, updates the table and copy', async () => {
  const h = createHarness();
  const report = makeReport();
  const headerBefore = [];
  h.api.mountPanel({
    report, owner: 'octo', repo: 'demo', theme: 'dark',
    onForceRefresh: null,
  });
  h.flushRafs();
  h.flushRafs();
  const { host, shadow } = panelShadow(h);
  headerBefore.push(shadow.querySelector('.oc-pheader'));

  // Clicking th outside the button does not sort; clicking .oc-th-btn does.
  shadow.querySelector('th[data-col="name"]').click();
  assert.ok(shadow.querySelector('.oc-table').dataset.sortKey === 'code');
  shadow.querySelector('.oc-table-wrap').scrollTop = 40;
  const nameBtn = shadow.querySelector('th[data-col="name"] .oc-th-btn');
  nameBtn.click();
  assert.equal(shadow.querySelector('.oc-table').dataset.sortKey, 'name')
  assert.ok(shadow.querySelector('.oc-table').dataset.sortDir === 'asc');
  assert.equal(shadow.querySelector('th[data-col="name"]').getAttribute('aria-sort'), 'ascending')
  assert.equal(shadow.querySelector('.oc-table-wrap').scrollTop, 40);
  const focusedSort = h.focusLog.at(-1);
  assert.equal(focusedSort.el, shadow.querySelector('th[data-col="name"] .oc-th-btn'));
  assert.equal(focusedSort.opts?.preventScroll, true);

  // Copy timer race + rejection fallback.
  const copyBtn = shadow.querySelector('.oc-btn-txt');
  copyBtn.click();
  await h.tick();
  assert.equal(copyBtn.textContent, en.panel.copied);
  await h.tick(1000);
  copyBtn.click();
  await h.tick();
  await h.tick(600);
  assert.equal(copyBtn.textContent, en.panel.copied, 'old timer cleared so label stays Copied');
  await h.tick(950);
  assert.equal(copyBtn.textContent, en.panel.txt);

  h.setWriteText(async () => { throw new Error('denied'); });
  copyBtn.click();
  await h.tick();
  assert.equal(copyBtn.textContent, en.panel.txt, 'rejected clipboard write never sticks on Copied');
  h.setWriteText(async () => {});

  // The table carries the colour dots and shares; no legend, no totals row.
  assert.deepEqual([...shadow.querySelectorAll('.oc-table th')].map(th => th.textContent.trim()),
    ['Language', '%', en.panel.table.code, en.panel.table.files, en.panel.table.lines, en.panel.table.comments, en.panel.table.blanks]);
  assert.equal(shadow.querySelectorAll('.oc-table tbody tr').length, 2);
  assert.equal(shadow.querySelectorAll('.oc-legend, .totals').length, 0);
  assert.equal(shadow.querySelectorAll('.oc-table .col-name .oc-trow-dot').length, 2);
  assert.deepEqual([...shadow.querySelectorAll('td.col-share')].map(el => el.textContent), ['83.3%', '16.7%']);
  const arcs = shadow.querySelectorAll('.oc-donut-arc');
  assert.equal(arcs.length, 2);
  const hover = el => el.dispatchEvent(new h.Event('mouseover', { bubbles: true }));
  const dimmed = () => [...arcs].map(a => a.classList.contains('oc-dimmed'));
  const activeRows = () => [...shadow.querySelectorAll('tr.oc-active')].map(r => r.dataset.lang);
  hover(shadow.querySelector('tr[data-lang="JavaScript"] td'));
  assert.deepEqual(dimmed(), [false, true]);
  assert.equal(shadow.querySelector('.oc-donut-readout').textContent, 'JavaScript: 83.3% (100 code)');
  hover(arcs[1]);
  assert.deepEqual(activeRows(), ['TypeScript']);
  shadow.querySelector('.oc-charts').dispatchEvent(new h.Event('mouseleave'));
  assert.equal(shadow.querySelectorAll('.oc-dimmed, .oc-active').length, 0);
  assert.equal(shadow.querySelector('.oc-donut-readout').textContent, '');
  // Matching is by name, so it still works after a re-sort re-renders the rows.
  shadow.querySelector('th[data-col="name"] .oc-th-btn').click();
  assert.equal(shadow.querySelector('tbody tr').dataset.lang, 'TypeScript');
  hover(arcs[0]);
  assert.deepEqual(activeRows(), ['JavaScript']);
  shadow.querySelector('th[data-col="code"] .oc-th-btn').click();
  assert.equal(shadow.querySelector('.oc-prepo').textContent, `main @ abcdef123456 · ${en.panel.fresh}`);
  assert.equal(shadow.querySelector('.oc-pp-status').textContent, en.card.profiles.standard.title);

  // In-place refresh keeps header chrome, updates regions, preserves sort, settles button.
  const nextReport = makeReport({
    commitSha: '999999999999abcdef',
    refName: 'dev/feature',
    cached: true,
    total: { code: 500, files: 8, lines: 600, comments: 40, blanks: 60 },
    languages: [
      { name: 'Rust', stats: { code: 300, files: 5, lines: 360, comments: 30, blanks: 30 } },
      { name: 'Go', stats: { code: 200, files: 3, lines: 240, comments: 10, blanks: 30 } },
    ],
  });
  h.setMessageHandler(msg => (msg.type === 'ANALYZE' ? { type: 'CACHED', report: nextReport } : {}));
  h.api.unmountPanel();
  h.api.mountPanel({ report, owner: 'octo', repo: 'demo', ref: 'main', theme: 'dark' });
  h.flushRafs();
  h.flushRafs();
  const panel = panelShadow(h);
  const pHeader = panel.shadow.querySelector('.oc-pheader');
  const refreshBtn = panel.shadow.querySelector('.oc-btn-refresh');
  refreshBtn.click();
  assert.equal(refreshBtn.disabled, true);
  assert.equal(panel.shadow.querySelector('.oc-pp-status').textContent, en.panel.refreshing);
  assert.ok(panel.host.isConnected);

  await h.tick();

  assert.equal(panel.host.isConnected, true, 'refresh keeps modal open');
  assert.ok(panel.shadow.querySelector('.oc-pheader') === pHeader, 'header not rebuilt');
  assert.ok(panel.shadow.querySelector('.oc-btn-refresh') === refreshBtn, 'refresh button not rebuilt');
  assert.equal(refreshBtn.disabled, false);
  assert.equal(panel.shadow.querySelector('.oc-pp-status').textContent, en.card.profiles.standard.title);
  assert.match(panel.shadow.querySelector('.oc-summary').textContent.replace(/[^0-9]/g, ''), /500/);
  assert.match(panel.shadow.querySelector('.oc-table-wrap').textContent, /Rust/);
  assert.equal(panel.shadow.querySelector('.oc-prepo').textContent, `dev/feature @ 999999999999 · ${en.panel.cached}`);
  assert.match(panel.shadow.querySelector('.oc-popen-open').getAttribute('href'), /dev/);

  assert.match(panel.shadow.querySelector('.oc-table tbody').textContent, /Rust\s*60%/, 'shares re-rendered');

  // Copy uses refreshed report.
  panel.shadow.querySelector('.oc-btn-json').click();
  await h.tick();
  assert.match(h.clipboardWrites.at(-1), /999999999999abcdef/);

  // Escape during an in-flight refresh is safe; late resolution does not touch a closed modal.
  let lateResolve;
  h.setMessageHandler(msg => (msg.type === 'ANALYZE' ? new Promise(resolve => { lateResolve = resolve; }) : {}));
  h.api.mountPanel({ report, owner: 'octo', repo: 'demo', ref: 'main', theme: 'dark' });
  h.flushRafs();
  h.flushRafs();
  const openPanel = panelShadow(h);
  openPanel.shadow.querySelector('.oc-btn-refresh').click();
  await h.tick();
  h.keydown('Escape');
  assert.equal(h.api.isPanelOpen(), false);
  lateResolve({ type: 'CACHED', report: nextReport });
  await h.tick(400);
  assert.equal(openPanel.host.isConnected, false);
});

test('card locks Standard, guards selection clicks, and preserves inner focus only', async () => {
  const h = createHarness();
  const grid = h.document.getElementById('grid');
  const nativeLangs = h.document.getElementById('native-langs');
  const reportA = makeReport({ id: 'r1' });
  let nextAnalyze = async () => ({ type: 'CACHED', report: reportA });
  const cardAnalyzeMessages = [];
  h.setMessageHandler(msg => {
    if (msg.type === 'GET_SETTINGS') return { showStarHistory: false, analysisProfile: 'production' };
    if (msg.type === 'ANALYZE') { cardAnalyzeMessages.push(msg); return nextAnalyze(msg); }
    if (msg.type === 'FETCH_REPORT_TREE') return { tree: null };
    return {};
  });

  const mounted = h.api.mountCard({
    mount: { grid, languagesSection: nativeLangs, insertBefore: null, strategy: 'test' },
    owner: 'octo', repo: 'demo', ref: 'main', autoAnalyze: true, replaceGhLanguages: false,
    analysisProfile: 'production',
  });
  assert.ok(mounted === true);
  await h.tick();

  const cardHost = h.document.querySelector('[data-octocount-card]');
  assert.equal(cardHost.getAttribute('data-state'), 'completed');
  assert.ok(cardHost.style.cursor === '');
  const shadow = cardHost.shadowRoot;
  assert.equal(shadow.querySelectorAll('.oc-profile-btn').length, 0, 'card no longer renders profile switcher buttons');
  assert.equal(shadow.querySelector('.oc-scope-tag'), null, 'sidebar card does not show a Standard scope label');
  assert.ok(cardAnalyzeMessages.every(m => !m.profile || m.profile === 'standard'), 'card always analyzes Standard scope');

  assert.equal(shadow.querySelector('.oc-bar').getAttribute('aria-hidden'), 'true');
  assert.match(shadow.querySelector('.oc-bar-seg').getAttribute('title'), new RegExp('\\(100 ' + en.card.code + '\\)'));
  assert.ok(shadow.querySelector('.oc-sr-only').textContent.includes('25'));
  assert.deepEqual([...shadow.querySelectorAll('.oc-sg-label')].map(n => n.textContent),
    [en.card.code, en.card.files, en.card.lines, en.card.comments]);
  const titleBtn = shadow.querySelector('.oc-title .oc-open-panel-btn');
  assert.equal(titleBtn.textContent, en.card.title);
  assert.ok(titleBtn.getAttribute('aria-label').includes(en.card.title));
  assert.equal(shadow.querySelectorAll('.oc-header-right button').length, 1, 'refresh is the only header icon');

  // Whole-card click ignored while text is selected.
  h.setSelection('some selected code');
  cardHost.dispatchEvent(new h.Event('click', { bubbles: true, composed: true }));
  assert.equal(h.api.isPanelOpen(), false, 'selected text suppresses whole-card open');
  h.setSelection('');
  cardHost.dispatchEvent(new h.Event('click', { bubbles: true, composed: true }));
  assert.equal(h.api.isPanelOpen(), true, 'plain card body click opens panel');
  h.api.unmountPanel();

  // Focus on refresh button survives loading skeleton -> completed replacement.
  const refreshBtn = shadow.querySelector('.oc-refresh-btn');
  refreshBtn.focus({ preventScroll: true });
  refreshBtn.click();
  await h.tick();
  assert.equal(cardHost.getAttribute('data-state'), 'completed');
  assert.ok(shadow.activeElement?.classList.contains('oc-refresh-btn') === true, 'completed restores refresh button focus');

  // Focus outside card is never stolen.
  const outside = h.document.createElement('button');
  h.document.body.appendChild(outside);
  outside.focus({ preventScroll: true });
  shadow.querySelector('.oc-refresh-btn').click();
  await h.tick();
  assert.ok(h.document.activeElement === outside, 'completed does not steal external focus');
  assert.equal(cardHost.getAttribute('data-state'), 'completed');

  // Panel refresh updates only the panel and keeps card Standard data intact.
  shadow.querySelector('.oc-open-panel-btn').click();
  assert.equal(h.api.isPanelOpen(), true);
  const panel = panelShadow(h);
  const nextData = makeReport({
    commitSha: 'cccccccccccc2222',
    total: { code: 777, files: 9, lines: 900, comments: 70, blanks: 53 },
    languages: [{ name: 'Go', stats: { code: 777, files: 9, lines: 900, comments: 70, blanks: 53 } }],
  });
  nextAnalyze = async () => ({ type: 'CACHED', report: nextData });
  panel.shadow.querySelector('.oc-btn-refresh').click();
  assert.equal(panel.host.isConnected, true);
  assert.equal(panel.shadow.querySelector('.oc-btn-refresh').disabled, true);
  await h.tick();

  assert.equal(h.api.isPanelOpen(), true, 'successful panel refresh keeps modal open');
  assert.equal(panel.shadow.querySelector('.oc-btn-refresh').disabled, false);
  assert.match(panel.shadow.querySelector('.oc-summary').textContent, /777/);
  assert.equal(cardHost.getAttribute('data-state'), 'completed');
  assert.match(cardHost.shadowRoot.querySelector('.oc-summary, .oc-stats-grid').textContent, /120/, 'card keeps its Standard totals');

  // Failed panel refresh shows inline error, re-enables button, and never closes modal or breaks card.
  nextAnalyze = async () => ({ error: { code: 'unknown', message: 'boom' } });
  panel.shadow.querySelector('.oc-btn-refresh').click();
  await h.tick();
  assert.equal(h.api.isPanelOpen(), true, 'failed panel refresh does not close modal');
  assert.equal(panel.shadow.querySelector('.oc-btn-refresh').disabled, false);
  assert.ok(panel.shadow.querySelector('.oc-pp-status.error').textContent.length > 0);
  assert.notEqual(panel.shadow.querySelector('.oc-pp-status').textContent, en.card.profiles.standard.title);
  assert.equal(cardHost.getAttribute('data-state'), 'completed');

  h.api.unmountCard();
  h.api.unmountPanel();
});

function treeFixture() {
  const stats = (code, files) => ({ code, files, lines: Math.round(code * 1.4), comments: 10, blanks: 5 });
  return {
    totalDirs: 4,
    maxDepth: 2,
    truncated: false,
    root: {
      name: 'demo', path: '', stats: stats(1000, 20), primaryLanguage: 'JavaScript',
      languages: [{ name: 'JavaScript', code: 800 }, { name: 'TypeScript', code: 200 }],
      children: [
        {
          name: 'src', path: 'src', stats: stats(700, 12), primaryLanguage: 'JavaScript',
          languages: [{ name: 'JavaScript', code: 700 }],
          children: [
            { name: 'ui', path: 'src/ui', stats: stats(400, 7), primaryLanguage: 'TypeScript', children: [{ name: 'components', path: 'src/ui/components', stats: stats(250, 4), primaryLanguage: 'TypeScript' }] },
            { name: 'core', path: 'src/core', stats: stats(300, 5), primaryLanguage: 'JavaScript' },
          ],
        },
        { name: 'scripts', path: 'scripts', stats: stats(200, 5), primaryLanguage: 'Shell', children: [
          { name: 'build', path: 'scripts/build', stats: stats(120, 3), primaryLanguage: 'Shell' },
          { name: 'ci', path: 'scripts/ci', stats: stats(80, 2), primaryLanguage: 'Shell' },
        ] },
        { name: '(files)', path: '', isOther: true, stats: stats(100, 3), primaryLanguage: '' },
        { name: 'licenses', path: 'licenses', stats: { code: 0, files: 2, lines: 674 }, primaryLanguage: '', children: [
          { name: 'MIT', path: 'licenses/MIT', stats: { code: 0, files: 1, lines: 600 }, primaryLanguage: '' },
          { name: 'BSD', path: 'licenses/BSD', stats: { code: 0, files: 1, lines: 74 }, primaryLanguage: '' },
        ] },
      ],
    },
  };
}

test('panel switches profiles locally with delta, and renders cached tree in Structure view', async () => {
  const h = createHarness();
  const stdReport = makeReport({ id: 'r-std', total: { code: 200, files: 4, lines: 300, comments: 60, blanks: 40 } });
  const prodReport = makeReport({
    id: 'r-prod',
    total: { code: 150, files: 3, lines: 200, comments: 30, blanks: 20 },
    languages: [{ name: 'TypeScript', stats: { code: 150, files: 3, lines: 200, comments: 30, blanks: 20 } }],
  });
  const analyzeProfiles = [];
  const treeRequests = [];
  h.setMessageHandler(msg => {
    if (msg.type === 'GET_SETTINGS') return { showStarHistory: false };
    if (msg.type === 'ANALYZE') {
      analyzeProfiles.push(msg.profile || 'standard');
      return { type: 'CACHED', report: msg.profile === 'production' ? prodReport : stdReport };
    }
    if (msg.type === 'FETCH_REPORT_TREE') {
      treeRequests.push(msg.reportId);
      return { tree: treeFixture() };
    }
    return {};
  });

  const grid = h.document.getElementById('grid');
  h.api.mountCard({
    mount: { grid, languagesSection: h.document.getElementById('native-langs'), strategy: 'test' },
    owner: 'octo', repo: 'demo', ref: 'main', autoAnalyze: true, replaceGhLanguages: false,
  });
  await h.tick();
  await h.tick(50);
  assert.equal(treeRequests.length, 0, 'rendering the card requests no tree');
  assert.equal(h.api.getCardActivity().mounted, true);
  const doneCard = h.document.querySelector('[data-octocount-card]').shadowRoot;
  assert.equal(doneCard.querySelector('.oc-dirs, .oc-dirs-wrap, .oc-treemap-link'), null, 'card has no directory block');

  // The drawer is the only treemap entry; the tree loads when the drawer opens.
  doneCard.querySelector('.oc-open-panel-btn').dispatchEvent(new h.Event('click', { bubbles: true, cancelable: true }));
  assert.equal(h.api.isPanelOpen(), true);
  const { shadow } = panelShadow(h);
  assert.equal(shadow.querySelector('.oc-popen-structure'), null);
  assert.ok(shadow.querySelector('.oc-charts ~ .oc-structure'), 'treemap sits below the languages');
  await h.tick();
  assert.equal(treeRequests.length, 1, 'opening the drawer fetches the tree once');

  const drillTiles = shadow.querySelectorAll('button.oc-tile.drillable');
  assert.ok(drillTiles.length >= 2, 'treemap renders drillable tiles');
  assert.equal(shadow.querySelectorAll('div.oc-tile[tabindex]').length, 0, 'non-drillable tiles are not tab stops');
  assert.equal(shadow.querySelector('.oc-tree-inspector').hasAttribute('aria-live'), false);

  // Hover/focus updates inspector and dims siblings; blur/mouseleave clears.
  const firstTile = drillTiles[0];
  const inspector = shadow.querySelector('.oc-tree-inspector');
  assert.equal(inspector.textContent, '', 'top level repeats nothing by default');
  firstTile.dispatchEvent(new h.Event('mouseenter'));
  assert.ok(shadow.querySelectorAll('.oc-tile.dim').length > 0);
  assert.notEqual(inspector.textContent, '');
  firstTile.dispatchEvent(new h.Event('mouseleave'));
  assert.equal(inspector.textContent, '');
  const rowBtn = shadow.querySelector('.oc-trow-btn');
  rowBtn.dispatchEvent(new h.Event('focus'));
  assert.notEqual(inspector.textContent, '', 'focusing a list row fills the line');
  rowBtn.dispatchEvent(new h.Event('blur'));

  // Everything here counts files; there is no code view to switch to.
  assert.equal(shadow.querySelector('.oc-structure [aria-pressed]'), null);
  assert.equal(shadow.querySelector('.oc-tree-unit').textContent, en.card.files);
  const licenses = [...shadow.querySelectorAll('.oc-trow')].find(r => r.textContent.includes('licenses'));
  assert.equal(licenses.querySelector('.oc-trow-vals').textContent, '2');
  licenses.querySelector('.oc-trow-btn').click();
  assert.match(shadow.querySelector('.oc-tree-inspector').textContent, new RegExp(`2 ${en.card.files} · 100`));
  assert.equal(shadow.querySelectorAll('.oc-tile').length, 2, 'treemap is not empty');
  assert.match(shadow.querySelector('.oc-tile').getAttribute('data-key'), /MIT/);
  shadow.querySelector('.oc-tree-up').click();
  assert.equal(shadow.querySelectorAll('.oc-tile.dim').length, 0);

  assert.equal(shadow.querySelector('.oc-tree-crumbs').textContent, '', 'no path at the top level');

  // Drill into src -> Up / Backspace climbs back.
  const srcTile = [...shadow.querySelectorAll('button.oc-tile.drillable')].find(t => t.getAttribute('aria-label').startsWith('src '));
  assert.ok(srcTile);
  srcTile.click();
  assert.ok(shadow.querySelector('.oc-tree-up'), 'drill-down shows Up button');
  const backspace = new h.Event('keydown', { bubbles: true, cancelable: true });
  backspace.key = 'Backspace';
  shadow.querySelector('.oc-structure').dispatchEvent(backspace);
  assert.equal(backspace.defaultPrevented, true);
  assert.equal(shadow.querySelector('.oc-tree-up'), null, 'Backspace returns to root level');

  // Profile switch inside panel updates panel only and never writes sync storage.
  shadow.querySelector('.oc-pp-btn[data-profile="production"]').click();
  assert.equal(shadow.querySelector('.oc-pp-btn[data-profile="production"]').disabled, true);
  await h.tick();

  assert.deepEqual(analyzeProfiles.at(-1), 'production');
  assert.equal(shadow.querySelector('.oc-pp-btn[data-profile="production"]').getAttribute('aria-pressed'), 'true');
  assert.equal(shadow.querySelector('.oc-pp-status').textContent, en.card.profiles.production.title);
  assert.match(shadow.querySelector('.oc-pp-delta').textContent, /-25\.0%.*Standard/);
  assert.match(shadow.querySelector('.oc-summary').textContent, /150/);
  assert.deepEqual(h.syncWrites, [], 'panel profile switching never writes chrome.storage.sync');

  // Structure tree for the new report id is loaded and shown for production.
  await h.tick();
  assert.deepEqual(treeRequests, ['r-std', 'r-prod'], 'switching scope loads tree for the new report id');

  // Card behind modal still displays its Standard data and Standard scope tag.
  const cardShadow = h.document.querySelector('[data-octocount-card]').shadowRoot;
  assert.equal(cardShadow.querySelector('.oc-scope-tag'), null, 'card still has no scope label');
  assert.match(cardShadow.querySelector('.oc-stats-grid').textContent, /200/);
  assert.equal(analyzeProfiles.filter(p => p === 'production').length, 1);

  h.api.unmountPanel();
  h.api.unmountCard();
});

test("panel profile switch auto-promotes analysis_required to a real forceRefresh job and polls to completion", async () => {
  const h = createHarness();
  const stdReport = makeReport({ id: "p-std", total: { code: 200, files: 4, lines: 300, comments: 50, blanks: 50 } });
  const prodReport = makeReport({ id: "p-prod", total: { code: 140, files: 3, lines: 190, comments: 30, blanks: 20 } });
  const analyzeFlags = [];
  h.setMessageHandler(msg => {
    if (msg.type === "ANALYZE") {
      analyzeFlags.push({ profile: msg.profile || "standard", forceRefresh: msg.forceRefresh });
      if (msg.profile === "production") {
        if (!msg.forceRefresh) return { error: { code: "analysis_required", message: "miss" } };
        return { type: "JOB", jobId: "prod-job" };
      }
      return { type: "CACHED", report: stdReport };
    }
    if (msg.type === "POLL") return { type: "COMPLETED", report: prodReport };
    return {};
  });

  h.api.mountPanel({ report: stdReport, owner: "octo", repo: "demo", ref: "main", theme: "dark" });
  h.flushRafs();
  h.flushRafs();
  const { shadow } = panelShadow(h);
  shadow.querySelector(".oc-pp-btn[data-profile=production]").click();
  await h.tick(50);
  await h.tick(2000);

  assert.deepEqual(analyzeFlags.filter(a => a.profile === "production"), [
    { profile: "production", forceRefresh: false },
    { profile: "production", forceRefresh: true },
  ]);
  assert.equal(shadow.querySelector(".oc-pp-btn[data-profile=production]").getAttribute("aria-pressed"), "true");
  assert.equal(shadow.querySelector(".oc-pp-btn[data-profile=production]").disabled, false);
  assert.match(shadow.querySelector(".oc-summary").textContent, /140/);
  assert.equal(shadow.querySelector(".oc-pp-status.error") ? false : true, true);
  h.api.unmountPanel();
});

test("panel polling backs off when the server does not hold the request", async () => {
  const h = createHarness();
  let polls = 0;
  h.setMessageHandler(msg => {
    if (msg.type === "ANALYZE") return { type: "JOB", jobId: "slow" };
    if (msg.type === "POLL") { polls++; return { type: "PENDING", status: "running" }; }
    return {};
  });
  h.api.mountPanel({ report: makeReport({ id: "p-std" }), owner: "octo", repo: "demo", ref: "main", theme: "dark" });
  h.flushRafs();
  h.flushRafs();
  panelShadow(h).shadow.querySelector(".oc-pp-btn[data-profile=production]").click();
  await h.tick(10_000);
  assert.ok(polls >= 4 && polls <= 10, `${polls} polls in 10 s`);
  h.api.unmountPanel();
});

test('language shares show 0% for no code and rank code-free repos by lines', () => {
  const { api } = createHarness();
  assert.equal(api.formatPercent(0, 100), '0%');
  assert.equal(api.formatPercent(1, 100_000), '<0.1%');

  const docsOnly = makeReport({
    languages: [
      { name: 'Plain Text', stats: { code: 0, files: 1, lines: 10, comments: 10, blanks: 0 } },
      { name: 'Markdown', stats: { code: 0, files: 2, lines: 30, comments: 20, blanks: 10 } },
    ],
  });
  assert.equal(api.shareMetric(makeReport()), 'code');
  assert.equal(api.shareMetric(docsOnly), 'lines');
  assert.match(api.buildStackedBarHTML(docsOnly, 'light'), /Markdown: 75% \(30 lines\).*Plain Text: 25%/s);
});
