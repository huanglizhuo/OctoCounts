import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { createContext, runInContext } from 'node:vm';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { build } from 'vite';

const DEFINES = {
  __OCTO_BUILD_TARGET__: '"chrome"',
  __OCTO_STORE_NAME__: '"Chrome"',
  __OCTO_REVIEW_URL__: '""',
  __OCTO_EXTENSION_VERSION__: '"test"',
  __OCTO_RATING_PROMPT_ENABLED__: 'false',
};

async function bundle(entryPath) {
  const { output } = await build({
    configFile: false,
    logLevel: 'silent',
    define: DEFINES,
    build: {
      write: false,
      minify: false,
      rollupOptions: {
        input: new URL(entryPath, import.meta.url).pathname,
        output: { format: 'iife' },
      },
    },
  });
  return output.find(item => item.type === 'chunk').code;
}

const contentCode = await bundle('../src/content/index.js');
const bgCode = await bundle('../src/background/index.js');
const fullFixture = await readFile(new URL('./fixtures/github-sidebar-css-module.html', import.meta.url), 'utf8');

class NoopMutationObserver {
  observe() {}
  disconnect() {}
  takeRecords() { return []; }
}

const report = {
  id: 'r-test',
  total: { code: 42, files: 1, lines: 50, comments: 8, blanks: 0 },
  languages: [{ name: 'JavaScript', stats: { code: 42, files: 1, lines: 50, comments: 8, blanks: 0 } }],
  repository: { owner: 'octo', name: 'demo', htmlUrl: 'https://github.com/octo/demo' },
  commitSha: 'abcdef1234567890',
  refName: 'main',
};

function createContentHarness(html, settings = {}) {
  const { document, window } = parseHTML(html);
  window.location = new URL('https://github.com/octo/demo');
  window.self = window.top = window;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  const requests = [];
  const timers = new Map();
  let clock = 0;
  let nextTimer = 0;
  const storageListeners = [];
  const messageListeners = [];

  const chrome = {
    runtime: {
      onMessage: { addListener(fn) { messageListeners.push(fn); } },
      sendMessage(message) {
        if (message.type === 'GET_SETTINGS') return Promise.resolve({ skipForks: false, showStarHistory: false, ...settings });
        return new Promise(resolve => requests.push({ ...message, resolve }));
      },
    },
    storage: {
      onChanged: { addListener(fn) { storageListeners.push(fn); } },
      local: { async get() { return {}; }, async set() {}, async remove() {} },
    },
  };

  const sandbox = {
    document,
    window,
    location: window.location,
    MutationObserver: NoopMutationObserver,
    chrome,
    URL,
    console,
    navigator: { language: 'en-US' },
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, at: clock + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const context = createContext(sandbox);
  runInContext(contentCode, context);

  async function tick(ms = 100) {
    await setImmediate();
    const end = clock + ms;
    for (;;) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      clock = next[1].at;
      timers.delete(next[0]);
      next[1].callback();
      await setImmediate();
    }
    clock = end;
    await setImmediate();
  }

  return {
    document, window, sandbox, requests, storageListeners, messageListeners, tick,
    card: () => document.querySelector('[data-octocount-card]'),
    runAgain: () => runInContext(contentCode, context),
  };
}

test('first-install migration and analysisProfile sync events never tear down or restart the Standard card', async () => {
  const h = createContentHarness(fullFixture, { analysisProfile: 'production' });
  await h.tick(100);
  assert.equal(h.card() !== null, true, 'initial card mounted');
  assert.equal(h.requests.filter(r => r.type === 'ANALYZE').length, 1, 'card requests Standard analysis');
  h.requests[0].resolve({ type: 'CACHED', report });
  await h.tick(50);

  const firstCard = h.card();
  assert.equal(firstCard.getAttribute('data-state'), 'completed');
  assert.equal(firstCard.shadowRoot.querySelectorAll('.oc-profile-btn').length, 0, 'card has no profile bar');
  assert.equal(firstCard.shadowRoot.querySelector('.oc-scope-tag'), null, 'card shows no Standard scope label');

  for (const listener of h.storageListeners) {
    listener({ skipForksMigratedToDefaultOff: { newValue: true } }, 'sync');
    listener({ analysisProfile: { newValue: 'production' } }, 'sync');
  }
  await h.tick(3000);

  assert.equal(h.card(), firstCard, 'migration and profile storage events never unmount/remount the card');
  assert.equal(firstCard.getAttribute('data-state'), 'completed');
  assert.equal(h.requests.filter(r => r.type === 'ANALYZE').length, 1, 'no duplicate analysis after storage events');

  // Injecting content.js a second time into the same page is a no-op.
  const listenerCount = h.storageListeners.length;
  h.runAgain();
  assert.equal(h.storageListeners.length, listenerCount, 'idempotency guard blocks duplicate listener registration');
  h.apiUnmounted?.();
});

test('pending card mounts from self-paced timer retry even when MutationObserver never fires', async () => {
  const mainMatch = fullFixture.match(/<main[\s\S]*<\/main>/);
  assert.ok(mainMatch, 'fixture contains main sidebar layout');
  const bareHtml = fullFixture.replace(mainMatch[0], '');
  const h = createContentHarness(bareHtml);
  await h.tick(60);
  assert.equal(h.card(), null, 'card waits while sidebar is absent');

  const wrap = parseHTML(`<div>${mainMatch[0]}</div>`).document.querySelector('div');
  while (wrap.firstChild) h.document.body.appendChild(wrap.firstChild);
  // NoopMutationObserver guarantees only the timer retry can discover the sidebar.
  await h.tick(1200);
  assert.ok(h.card(), 'self-paced timer retry mounted card without DOM observer events');
  assert.ok(h.requests.some(r => r.type === 'ANALYZE'));
});

test('early visibility=unknown at document_end recovers via bounded timer retry without DOM mutations', async () => {
  const noEmbedded = fullFixture.replace(/<script type="application\/json" data-target="react-app\.embeddedData">[\s\S]*?<\/script>/, '');
  const unknownVisHtml = noEmbedded.replace('name="octolytics-dimension-repository_is_private" content="false"', 'name="octolytics-dimension-repository_is_private" content=""');
  const h = createContentHarness(unknownVisHtml);
  await h.tick(80);
  assert.equal(h.card(), null, 'card not mounted before visibility is public');
  assert.equal(h.requests.filter(r => r.type === 'ANALYZE').length, 0);

  documentMetaSetContent(h.document, 'false');
  await h.tick(2000);
  assert.ok(h.card(), 'timer-based early retry recovered once visibility resolved');
  assert.ok(h.requests.some(r => r.type === 'ANALYZE'));
});

function documentMetaSetContent(document, value) {
  document.querySelector('meta[name="octolytics-dimension-repository_is_private"]').setAttribute('content', value);
}

function createBackgroundHarness({ fetchImpl } = {}) {
  const onMessageFns = [];
  const onInstalledFns = [];
  const syncStats = { getCalls: 0, setCalls: 0 };
  const tabsState = { queryCalls: [], injected: [] };
  const localData = {};
  const sessionData = {};

  const readKeys = (store, keys) => {
    if (typeof keys === "string") return { [keys]: store[keys] };
    if (Array.isArray(keys)) return Object.fromEntries(keys.map(k => [k, store[k]]).filter(([, v]) => v !== undefined));
    if (keys && typeof keys === "object") return { ...keys, ...Object.fromEntries(Object.keys(keys).filter(k => k in store).map(k => [k, store[k]])) };
    return { ...store };
  };

  const chrome = {
    alarms: { create() {}, onAlarm: { addListener() {} } },
    runtime: {
      onMessage: { addListener(fn) { onMessageFns.push(fn); } },
      onInstalled: { addListener(fn) { onInstalledFns.push(fn); } },
    },
    storage: {
      onChanged: { addListener() {} },
      sync: {
        async get(keys) { syncStats.getCalls++; return readKeys({}, keys); },
        async set() { syncStats.setCalls++; },
      },
      local: {
        async get(keys) { return readKeys(localData, keys); },
        async set(obj) { Object.assign(localData, obj); },
        async remove(keys) { for (const k of (Array.isArray(keys) ? keys : [keys])) delete localData[k]; },
      },
      session: {
        async get(keys) { return readKeys(sessionData, keys); },
        async set(obj) { Object.assign(sessionData, obj); },
        async remove(keys) { for (const k of (Array.isArray(keys) ? keys : [keys])) delete sessionData[k]; },
      },
    },
    tabs: {
      async query(query) {
        tabsState.queryCalls.push(query);
        return [
          { id: 11, url: 'https://github.com/a/b' },
          { id: 22, url: 'https://github.com/e/f', discarded: true },
          { id: 33, url: 'https://github.com/c/d' },
        ];
      },
    },
    scripting: {
      async executeScript(arg) { tabsState.injected.push(arg); return []; },
    },
  };

  const sandbox = {
    chrome,
    console,
    URL,
    navigator: { onLine: true },
    fetch: fetchImpl || (async () => { throw new Error('network disabled in test'); }),
    setTimeout,
    clearTimeout,
    AbortController,
    DOMException,
  };
  runInContext(bgCode, createContext(sandbox));

  const callMessage = msg => new Promise(resolve => {
    onMessageFns[0](msg, {}, resolve);
  });

  return { onInstalledFns, onMessageFns, syncStats, tabsState, callMessage };
}

test('fresh install injects content.js into non-discarded open GitHub tabs only on reason=install', async () => {
  const bg = createBackgroundHarness();
  assert.equal(bg.onInstalledFns.length, 1);
  bg.onInstalledFns[0]({ reason: 'install' });
  for (let i = 0; i < 5; i++) await setImmediate();

  assert.equal(bg.tabsState.queryCalls.length, 1);
  assert.equal(bg.tabsState.queryCalls[0].url, 'https://github.com/*');
  assert.deepEqual(
    bg.tabsState.injected.map(a => `${a.target.tabId}:${a.files.join(',')}`),
    ['11:content.js', '33:content.js'],
  );

  bg.onInstalledFns[0]({ reason: 'update' });
  for (let i = 0; i < 5; i++) await setImmediate();
  assert.equal(bg.tabsState.injected.length, 2, 'extension updates never re-inject existing tabs');
});

test('background GET_SETTINGS caches settings and deduplicates concurrent cold reads', async () => {
  const bg = createBackgroundHarness();
  const [a, b] = await Promise.all([
    bg.callMessage({ type: 'GET_SETTINGS' }),
    bg.callMessage({ type: 'GET_SETTINGS' }),
  ]);
  const c = await bg.callMessage({ type: 'GET_SETTINGS' });
  assert.equal(a.skipForks, false);
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  assert.equal(bg.syncStats.getCalls, 1, 'one storage.sync.get for concurrent cold GET_SETTINGS');
  assert.equal(bg.syncStats.setCalls, 1, 'one-time migration write happens once');
});


test("background caches presetReports from one cached lookup so other profiles load locally with zero network", async () => {
  const stdReport = { ...report, id: "r-std", total: { ...report.total, code: 100 } };
  const prodReport = { ...report, id: "r-prod", total: { ...report.total, code: 60 } };
  const fullReport = { ...report, id: "r-full", total: { ...report.total, code: 140 } };
  const fetchBodies = [];
  const fetchImpl = async (url, init) => {
    fetchBodies.push({ url: String(url), body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      url: String(url),
      headers: { get: () => null },
      text: async () => JSON.stringify({
        kind: "cached",
        report: stdReport,
        presetReports: { standard: stdReport, "full-repo": fullReport, production: prodReport },
      }),
    };
  };
  const bg = createBackgroundHarness({ fetchImpl });
  const r1 = await bg.callMessage({ type: "ANALYZE", owner: "octo", repo: "demo", ref: "main", profile: "standard", forceRefresh: false });
  assert.equal(r1.type, "CACHED");
  assert.equal(r1.report.total.code, 100);
  assert.equal(fetchBodies.length, 1);
  assert.equal(fetchBodies[0].body.refName, "main");

  const r2 = await bg.callMessage({ type: "ANALYZE", owner: "octo", repo: "demo", ref: "main", profile: "production", forceRefresh: false });
  assert.equal(r2.type, "CACHED");
  assert.equal(r2.report.total.code, 60);
  assert.equal(fetchBodies.length, 1, "second profile served from locally cached presetReports with zero extra fetch");
});

test("card idle state explains uncached status and Count button runs forceRefresh analysis", async () => {
  const h = createContentHarness(fullFixture);
  await h.tick(100);
  assert.equal(h.requests.filter(r => r.type === "ANALYZE").length, 1);
  h.requests[0].resolve({ error: { code: "analysis_required", message: "No cached analysis" } });
  await h.tick(80);

  const card = h.card();
  assert.ok(card, "card stays visible in idle state");
  assert.equal(card.getAttribute("data-state"), "idle");
  const countBtn = card.shadowRoot.querySelector(".oc-count-btn");
  assert.ok(countBtn);
  assert.ok(card.shadowRoot.querySelector(".oc-idle-hint")?.textContent.length > 5);

  const prevCount = h.requests.filter(r => r.type === "ANALYZE").length;
  countBtn.click();
  await h.tick(50);
  const analyzeReqs = h.requests.filter(r => r.type === "ANALYZE");
  assert.equal(analyzeReqs.length, prevCount + 1, "clicking Count sent a new analysis request");
  assert.equal(analyzeReqs.at(-1).forceRefresh, true, "explicit Count click uses forceRefresh=true for real analysis");
  analyzeReqs.at(-1).resolve({ type: "CACHED", report });
  await h.tick(80);
  assert.equal(h.card().getAttribute("data-state"), "completed");
});
