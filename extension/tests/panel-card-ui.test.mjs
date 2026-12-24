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
          'globalThis.__panelCardTest = { ...panel, ...card };',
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

test('panel sort targets buttons with preventScroll, refreshes in place, links donut and copy', async () => {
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

  // Donut linkage on initial render.
  const rows = shadow.querySelectorAll('.oc-legend-row');
  const arcs = shadow.querySelectorAll('.oc-donut-arc');
  assert.equal(arcs[0].getAttribute('tabindex'), '0');
  assert.equal(arcs[0].getAttribute('role'), 'img');
  assert.ok(arcs[0].getAttribute('aria-label'));
  rows[0].dispatchEvent(new h.Event('mouseenter'));
  assert.equal(arcs[0].classList.contains('oc-dimmed'), false);
  assert.equal(arcs[1].classList.contains('oc-dimmed'), true);
  assert.equal(shadow.querySelector('.oc-donut-readout').textContent, arcs[0].getAttribute('aria-label'));
  rows[0].dispatchEvent(new h.Event('mouseleave'));
  assert.equal(arcs[1].classList.contains('oc-dimmed'), false);
  arcs[1].dispatchEvent(new h.Event('focus'));
  assert.equal(arcs[0].classList.contains('oc-dimmed'), true);
  assert.equal(shadow.querySelector('.oc-donut-readout').textContent, arcs[1].getAttribute('aria-label'));
  arcs[1].dispatchEvent(new h.Event('blur'));
  assert.equal(arcs[0].classList.contains('oc-dimmed'), false);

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
  let releaseRefresh;
  h.api.unmountPanel();
  h.api.mountPanel({
    report, owner: 'octo', repo: 'demo', theme: 'dark',
    onForceRefresh: () => new Promise(resolve => { releaseRefresh = resolve; }),
  });
  h.flushRafs();
  h.flushRafs();
  const panel = panelShadow(h);
  const pHeader = panel.shadow.querySelector('.oc-pheader');
  const refreshBtn = panel.shadow.querySelector('.oc-btn-refresh');
  refreshBtn.click();
  assert.equal(refreshBtn.disabled, true);
  assert.equal(refreshBtn.textContent, en.panel.refreshing);
  assert.ok(panel.host.isConnected);
  await h.tick();

  releaseRefresh(nextReport);
  await h.tick();

  assert.equal(panel.host.isConnected, true, 'refresh keeps modal open');
  assert.ok(panel.shadow.querySelector('.oc-pheader') === pHeader, 'header not rebuilt')
  assert.ok(panel.shadow.querySelector('.oc-btn-refresh') === refreshBtn, 'refresh button not rebuilt')
  assert.equal(refreshBtn.disabled, false);
  assert.equal(refreshBtn.textContent, en.panel.refresh);
  assert.match(panel.shadow.querySelector('.oc-summary').textContent.replace(/[^0-9]/g, ''), /500/);
  assert.match(panel.shadow.querySelector('.oc-table-wrap').textContent, /Rust/);
  assert.match(panel.shadow.querySelector('.oc-pfooter .right').textContent, /dev\/feature → 999999999999/);
  assert.match(panel.shadow.querySelector('.oc-popen-open').getAttribute('href'), /dev/);

  // Copy uses refreshed report.
  panel.shadow.querySelector('.oc-btn-json').click();
  await h.tick();
  assert.match(h.clipboardWrites.at(-1), /999999999999abcdef/);

  // Escape during an in-flight refresh is safe; late resolution does not touch a closed modal.
  let lateResolve;
  h.api.mountPanel({
    report, owner: 'octo', repo: 'demo', theme: 'dark',
    onForceRefresh: () => new Promise(resolve => { lateResolve = resolve; }),
  });
  h.flushRafs();
  h.flushRafs();
  const openPanel = panelShadow(h);
  openPanel.shadow.querySelector('.oc-btn-refresh').click();
  await h.tick();
  h.keydown('Escape');
  assert.equal(h.api.isPanelOpen(), false);
  lateResolve(nextReport);
  await h.tick(400);
  assert.equal(openPanel.host.isConnected, false);
});

test('card guards selection clicks, restores inner focus only, and refreshes modal without closing it', async () => {
  const h = createHarness();
  const grid = h.document.getElementById('grid');
  const nativeLangs = h.document.getElementById('native-langs');
  const reportA = makeReport({ id: 'r1' });
  const reportB = makeReport({
    commitSha: 'bbbbbbbbbbbb1111',
    total: { code: 321, files: 5, lines: 400, comments: 60, blanks: 19 },
    languages: [{ name: 'Python', stats: { code: 321, files: 5, lines: 400, comments: 60, blanks: 19 } }],
  });
  let analyzeCount = 0;
  let nextAnalyze = async () => ({ type: 'CACHED', report: reportA });
  h.setMessageHandler(msg => {
    if (msg.type === 'GET_SETTINGS') return { showStarHistory: false };
    if (msg.type === 'ANALYZE') { analyzeCount++; return nextAnalyze(msg); }
    return {};
  });

  const mounted = h.api.mountCard({
    mount: { grid, languagesSection: nativeLangs, insertBefore: null, strategy: 'test' },
    owner: 'octo', repo: 'demo', ref: 'main', autoAnalyze: true, replaceGhLanguages: false,
  });
  assert.ok(mounted === true);
  await h.tick();

  const cardHost = h.document.querySelector('[data-octocount-card]');
  assert.equal(cardHost.getAttribute('data-state'), 'completed')
  assert.ok(cardHost.style.cursor === '');
  const shadow = cardHost.shadowRoot;
  assert.equal(shadow.querySelector('.oc-bar').getAttribute('aria-hidden'), 'true')
  assert.match(shadow.querySelector('.oc-bar-seg').getAttribute('title'), new RegExp('\\(100 ' + en.card.code + '\\)'));
  assert.ok(shadow.querySelector('.oc-sr-only').textContent.includes('25'));

  // Whole-card click ignored while text is selected.
  h.setSelection('some selected code');
  cardHost.dispatchEvent(new h.Event('click', { bubbles: true, composed: true }));
  assert.equal(h.api.isPanelOpen(), false, 'selected text suppresses whole-card open');
  h.setSelection('');
  cardHost.dispatchEvent(new h.Event('click', { bubbles: true, composed: true }));
  assert.equal(h.api.isPanelOpen(), true, 'plain card body click opens panel');
  h.api.unmountPanel();

  // Focus inside card survives profile-triggered loading -> completed transitions.
  const profileBtn = shadow.querySelector('.oc-profile-btn:not(.active)');
  profileBtn.focus({ preventScroll: true });
  profileBtn.click();
  await h.tick();
  assert.ok(shadow.activeElement?.classList.contains('oc-profile-btn') === true, 'loading restores profile focus')
  assert.ok(shadow.activeElement.dataset.profile === profileBtn.dataset.profile);
  await h.tick(1500);
  assert.equal(cardHost.getAttribute('data-state'), 'completed')
  assert.ok(shadow.activeElement?.classList.contains('oc-profile-btn') === true, 'completed restores profile focus')

  // Focus outside card is never stolen.
  const outside = h.document.createElement('button');
  h.document.body.appendChild(outside);
  outside.focus({ preventScroll: true });
  shadow.querySelector('.oc-refresh-btn').click();
  assert.ok(h.document.activeElement === outside, 'loading does not steal external focus')
  await h.tick();
  assert.ok(h.document.activeElement === outside, 'completed does not steal external focus')
  assert.equal(cardHost.getAttribute('data-state'), 'completed');

  // In-place modal refresh via real card onForceRefresh.
  h.api.unmountPanel();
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

  assert.equal(h.api.isPanelOpen(), true, 'successful card refresh leaves modal open');
  assert.equal(panel.host.isConnected, true);
  assert.equal(panel.shadow.querySelector('.oc-btn-refresh').disabled, false);
  assert.equal(panel.shadow.querySelector('.oc-btn-refresh').textContent, en.panel.refresh);
  assert.match(panel.shadow.querySelector('.oc-summary').textContent, /777/);
  assert.equal(cardHost.getAttribute('data-state'), 'completed');
  assert.equal(analyzeCount >= 4, true);

  // Failed refresh switches card to error and closes modal without stuck button.
  nextAnalyze = async () => ({ error: { code: 'api_error', message: 'boom' } });
  panel.shadow.querySelector('.oc-btn-refresh').click();
  await h.tick();
  assert.equal(cardHost.getAttribute('data-state'), 'error');
  assert.equal(h.api.isPanelOpen(), false);
  assert.equal(panel.host.isConnected, false);

  h.api.unmountCard();
  h.api.unmountPanel();
});
