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

function openPopup(chrome, window = {}) {
  const { document } = parseHTML(html);
  for (const select of document.querySelectorAll('select')) {
    Object.defineProperty(select, 'value', { writable: true, value: '' });
  }
  runInNewContext(output.find(item => item.type === 'chunk').code, {
    document, chrome, window, console, URL, navigator: { language: 'en', userAgent: 'OctoCounts tests' },
    setTimeout: () => 1, clearTimeout() {},
  });
  return id => document.getElementById(id);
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
