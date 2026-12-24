import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { build } from 'vite';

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
  build: {
    write: false,
    rollupOptions: { input: new URL('../src/popup/index.js', import.meta.url).pathname, output: { format: 'iife' } },
  },
});
const html = await readFile(new URL('../src/popup/index.html', import.meta.url), 'utf8');

function openPopup(chrome, window = {}, extras = {}) {
  const { document } = parseHTML(html);
  for (const select of document.querySelectorAll('select')) {
    Object.defineProperty(select, 'value', { writable: true, value: '' });
  }
  runInNewContext(output.find(item => item.type === 'chunk').code, {
    document, chrome, window, console, URL,
    navigator: { language: 'en', userAgent: 'OctoCounts tests', clipboard: extras.clipboard },
    setTimeout: extras.setTimeout ?? (() => 1),
    clearTimeout: extras.clearTimeout ?? (() => {}),
  });
  const el = id => document.getElementById(id);
  el.document = document;
  return el;
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function fakeTimers() {
  let nextId = 1;
  const pending = new Map();
  const cleared = [];
  return {
    pending, cleared,
    setTimeout(fn) { const id = nextId++; pending.set(id, fn); return id; },
    clearTimeout(id) { if (id != null) { cleared.push(id); pending.delete(id); } },
  };
}

test('popup reports failed login and clear-cache replies and lets the user retry', async () => {
  let fail = true;
  let account = {};
  const chrome = {
    storage: {
      local: { get: async () => account },
      sync: { get: async () => ({}), set: async () => {} },
    },
    runtime: {
      getURL: p => p,
      async sendMessage({ type }) {
        if (type === 'COUNT_CACHE') return { count: 3 };
        if (fail) return { error: { code: 'unknown' } };
        if (type === 'GITHUB_LOGIN') { account = { githubLogin: 'octo', githubToken: 'fixture' }; return { login: 'octo' }; }
        return { cleared: 3 };
      },
    },
    tabs: { query: async () => [] },
    identity: { launchWebAuthFlow() {} },
  };
  const el = openPopup(chrome);
  await setImmediate();
  for (const attempt of ['failure', 'success']) {
    fail = attempt === 'failure';
    el('githubLoginBtn').click();
    el('clearCache').click();
    await setImmediate();
    assert.match(el('githubAccountStatus').textContent, fail ? /login failed/i : /octo/);
    assert.equal(el('clearCacheStatus').className, 'cache-status cache-status--' + (fail ? 'err' : 'ok'));
    assert.match(el('clearCacheStatus').textContent, fail ? /fail/i : /3/);
    assert.equal(el('clearCache').disabled, false);
  }
});

const repoTab = { id: 7, url: 'https://github.com/octo/demo' };

function repoPopupChrome(tabs, get = async () => ({})) {
  return {
    storage: {
      local: { get, set: async () => {} },
      sync: { get: async () => ({}), set: async () => {} },
    },
    runtime: { getURL: path => path, sendMessage: async () => ({ count: 0 }) },
    tabs: { query: async () => [repoTab], ...tabs },
    identity: { launchWebAuthFlow() {} },
  };
}

test('a missing page receiver offers reload and GitHub site access guidance', async () => {
  const reloaded = [];
  const chrome = repoPopupChrome({
    sendMessage: async () => { throw new Error('Receiving end does not exist.'); },
    reload: async id => { reloaded.push(id); },
  });
  let closed = false;
  const el = openPopup(chrome, { close() { closed = true; } });
  await setImmediate();
  assert.equal(el('pageConnectionSection')?.hidden, false);
  assert.match(el('pageConnectionText').textContent, /site access/i);
  assert.equal(el('mountFailSection').hidden, true);
  el('pageConnectionReload').click();
  await setImmediate();
  assert.deepEqual(reloaded, [repoTab.id]);
  assert.equal(closed, true);
});

test('a repository settings read failure leaves the successful page reply intact', async () => {
  const chrome = repoPopupChrome({
    sendMessage: async () => ({
      isRepoPage: true, owner: 'octo', repo: 'demo', mountState: 'mounted',
    }),
  }, async key => {
    if (key === 'disabled::octo/demo') throw new Error('storage read failed');
    return {};
  });
  const el = openPopup(chrome);
  await setImmediate();
  assert.equal(el('tabStatus').className, 'status-pill status-pill--active');
  assert.equal(el('mountFailSection').hidden, true);
  assert.equal(el('pageConnectionSection').hidden, true);
});

test('popup sets html lang, localized dismiss label and accessible error detail toggle', async () => {
  const lastError = {
    owner: 'octo', repo: 'demo', code: 'rate_limited', message: 'Too many requests',
    status: 429, timestamp: 1700000000000, detail: 'retry later',
  };
  const chrome = {
    storage: {
      local: { get: async key => (key === 'lastError' ? { lastError } : {}), set: async () => {}, remove: async () => {} },
      sync: { get: async () => ({}), set: async () => {} },
    },
    runtime: { getURL: p => p, sendMessage: async () => ({ count: 0 }) },
    tabs: { query: async () => [] },
    identity: { launchWebAuthFlow() {} },
  };
  const el = openPopup(chrome);
  assert.equal(el('errorSection').hidden, true);
  await setImmediate();

  assert.equal(el.document.documentElement.lang, 'en');
  assert.equal(el.document.documentElement.getAttribute('lang'), 'en');
  assert.equal(el('errorDismiss').getAttribute('aria-label'), 'Dismiss error');
  assert.equal(el('errorSection').hidden, false);

  const toggle = el('errorToggleDetail');
  assert.equal(toggle.getAttribute('aria-controls'), 'errorDetail');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toggle.hidden, false);
  assert.equal(el('errorDetail').hidden, true);

  toggle.click();
  assert.equal(el('errorDetail').hidden, false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');

  toggle.click();
  assert.equal(el('errorDetail').hidden, true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
});

test('initial error card and page banner reveal together after slow checks settle', async () => {
  const gate = deferred();
  const chrome = repoPopupChrome({
    sendMessage: async (_tabId, { type }) => {
      if (type === 'GET_PAGE_STATUS') return gate.promise;
      return { count: 0 };
    },
  });
  chrome.storage.local.get = async key => key === 'lastError'
    ? { lastError: { owner: 'octo', repo: 'demo', message: 'boom' } }
    : {};
  chrome.storage.local.remove = async () => {};

  const el = openPopup(chrome);
  await setImmediate();
  assert.equal(el('errorSection').hidden, true, 'error card waits for the batch commit');
  assert.equal(el('noticeSection').hidden, true);

  gate.resolve({ isRepoPage: true, owner: 'octo', repo: 'demo', mountState: 'api_error' });
  await setImmediate();
  assert.equal(el('errorSection').hidden, false);
  assert.equal(el('noticeSection').hidden, false);
});

test('mount failure toggle syncs aria-expanded and copy timer clears previous timer', async () => {
  const timers = fakeTimers();
  const chrome = repoPopupChrome({
    sendMessage: async (_tabId, { type }) => {
      if (type === 'GET_PAGE_STATUS') {
        return { isRepoPage: true, owner: 'octo', repo: 'demo', mountState: 'mount_failed' };
      }
      if (type === 'GET_MOUNT_DIAGNOSTICS') return { fingerprint: null, hash: 'abc123' };
      return { count: 0 };
    },
  });
  const el = openPopup(chrome, {}, {
    clipboard: { writeText: async () => {} },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  await setImmediate();

  assert.equal(el('mountFailSection').hidden, false);
  const toggle = el('mountFailToggle');
  assert.equal(toggle.getAttribute('aria-controls'), 'mountFailDetail');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  toggle.click();
  assert.equal(el('mountFailDetail').hidden, false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');

  const copy = el('mountFailCopy');
  const idleLabel = copy.textContent;
  copy.click();
  await setImmediate();
  assert.notEqual(copy.textContent, idleLabel);
  assert.equal(timers.pending.size, 1);
  const [firstTimerId] = timers.pending.keys();

  copy.click();
  await setImmediate();
  assert.ok(timers.cleared.includes(firstTimerId), 'second click clears first reset timer');
  assert.equal(timers.pending.size, 1, 'only one reset timer remains pending');
});

test('cardTitle typed before settings load is kept and flushed on pagehide', async () => {
  const settingsGate = deferred();
  const syncSets = [];
  const timers = fakeTimers();
  const chrome = repoPopupChrome({}, async key => {
    if (Array.isArray(key)) return settingsGate.promise;
    return {};
  });
  chrome.tabs.query = async () => [];
  chrome.storage.sync.get = () => settingsGate.promise;
  chrome.storage.sync.set = async obj => { syncSets.push(obj); };

  const el = openPopup(chrome, {}, { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout });
  const input = el('cardTitle');
  input.value = 'Draft title';
  input.dispatchEvent(new el.document.defaultView.Event('input'));

  settingsGate.resolve({ cardTitle: 'Stored title', skipForksMigratedToDefaultOff: true });
  await setImmediate();
  assert.equal(input.value, 'Draft title', 'late getSettings does not clobber user input');
  assert.equal(syncSets.length, 0, 'debounced save has not fired yet');

  el.document.dispatchEvent(new el.document.defaultView.Event('pagehide'));
  await setImmediate();
  assert.equal(timers.pending.size, 0, 'pending debounce timer cleared on pagehide');
  assert.equal(timers.cleared.length, 1);
  assert.equal(syncSets.length, 1);
  assert.equal(syncSets[0].cardTitle, 'Draft title');
});
