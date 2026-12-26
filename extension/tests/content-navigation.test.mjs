import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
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
    minify: false,
    rollupOptions: {
      input: new URL('../src/content/index.js', import.meta.url).pathname,
      output: { format: 'iife' },
    },
  },
});
const source = output.find(item => item.type === 'chunk').code;
const fixture = await readFile(new URL('./fixtures/github-sidebar-css-module.html', import.meta.url), 'utf8');
const report = {
  total: { code: 42, files: 1, lines: 50, comments: 8, blanks: 0 },
  languages: [{ name: 'JavaScript', stats: { code: 42, files: 1, lines: 50, comments: 8, blanks: 0 } }],
};

async function harness(settings = {}) {
  const { document, MutationObserver, Event } = parseHTML(fixture);
  const location = new URL('https://github.com/octo/demo');
  const window = { location, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) };
  window.self = window.top = window;
  const requests = [];
  const timers = new Map();
  const messageListeners = [];
  let clock = 0;
  let nextTimer = 0;
  const chrome = {
    runtime: {
      onMessage: { addListener(fn) { messageListeners.push(fn); } },
      sendMessage(message) {
        if (message.type === 'GET_SETTINGS') return Promise.resolve({ showStarHistory: false, ...settings });
        return new Promise(resolve => requests.push({ ...message, resolve }));
      },
    },
    storage: {
      onChanged: { addListener() {} },
      local: { async get() { return {}; }, async set() {}, async remove() {} },
    },
  };
  runInNewContext(source, {
    document, window, location, MutationObserver, chrome, URL, console,
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, at: clock + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  async function tick(ms = 500) {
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
  }
  await tick();
  return {
    document, location, requests, tick,
    card: () => document.querySelector('[data-octocount-card]'),
    turbo: () => document.dispatchEvent(new Event('turbo:render')),
    replaceBody() { document.body.replaceWith(parseHTML(fixture).document.body); },
    pageStatus() {
      let response = null;
      for (const listener of messageListeners) {
        listener({ type: 'GET_PAGE_STATUS' }, {}, r => { response = r; });
      }
      return response;
    },
  };
}

test('continues observing sidebar changes after Turbo replaces the body', async () => {
  const h = await harness();
  h.replaceBody();
  h.turbo();
  await h.tick();
  assert.ok(h.card());
  h.card().remove();
  await h.tick();
  assert.ok(h.card(), 'a React sidebar update in the new body must remount the card');
  h.requests.at(-1).resolve({ type: 'CACHED', report });
  await h.tick();
  assert.equal(h.card().getAttribute('data-state'), 'completed');
});

test('replaces a restored loading card whose analysis belongs to an old mount', async () => {
  const h = await harness();
  const stale = h.card();
  stale.remove();
  await h.tick();
  const current = h.card();
  assert.notEqual(current, stale);
  current.replaceWith(stale);
  h.turbo();
  await h.tick();
  h.requests.at(-1).resolve({ type: 'CACHED', report });
  await h.tick();
  assert.equal(h.card().getAttribute('data-state'), 'completed', 'restored skeleton must have a live analysis');
});

test('replaces cloned card markup without a shadow root', async () => {
  const h = await harness();
  h.card().replaceWith(h.card().cloneNode(true));
  h.turbo();
  await h.tick();
  h.requests.at(-1).resolve({ type: 'CACHED', report });
  await h.tick();
  assert.equal(h.card().getAttribute('data-state'), 'completed');
  assert.ok(h.card().shadowRoot);
});

test('leaving and returning to a repo ignores the old response and finishes polling', async () => {
  const h = await harness();
  const oldRequest = h.requests[0];
  h.location.pathname = '/octo/demo/issues';
  h.turbo();
  await h.tick();
  assert.equal(h.card(), null);
  h.location.pathname = '/octo/demo';
  h.turbo();
  await h.tick();
  const current = h.card();
  oldRequest.resolve({ type: 'CACHED', report });
  await h.tick();
  assert.ok(current.shadowRoot.querySelector('.oc-status'));
  h.requests.at(-1).resolve({ type: 'JOB', jobId: 'new-job' });
  await h.tick(1500);
  assert.equal(h.requests.at(-1).type, 'POLL');
  assert.equal(h.requests.at(-1).jobId, 'new-job');
  h.requests.at(-1).resolve({ type: 'COMPLETED', report });
  await h.tick();
  assert.equal(h.card(), current);
  assert.equal(current.getAttribute('data-state'), 'completed');
  assert.equal(h.document.querySelectorAll('[data-octocount-card]').length, 1);
  h.turbo();
  await h.tick();
  assert.equal(h.requests.length, 3, 'a healthy card must not restart analysis');
});

test('silent mode waits for success before mounting', async () => {
  const h = await harness({ silentUntilSuccess: true });
  assert.equal(h.card(), null);
  h.turbo();
  await h.tick();
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve({ type: 'CACHED', report });
  await h.tick();
  assert.equal(h.card().getAttribute('data-state'), 'completed');
});

test('a mounted card in its error state reports api_error, not mounted', async () => {
  const h = await harness();
  h.requests[0].resolve({ error: { code: 'rate_limited', message: 'rate limited' } });
  await h.tick();
  assert.equal(h.card().getAttribute('data-state'), 'error');
  h.turbo();
  await h.tick();
  assert.equal(h.pageStatus().mountState, 'api_error');
  assert.equal(h.requests.length, 1, 'an errored card must not restart analysis on DOM activity');
});

test('an unrecognized job status is terminal, not an endless analyzing spinner', async () => {
  const h = await harness();
  h.requests[0].resolve({ type: 'JOB', jobId: 'job-1' });
  await h.tick(1500);
  assert.equal(h.requests.at(-1).type, 'POLL');
  h.requests.at(-1).resolve({ type: 'PENDING', status: 'cancelled' });
  await h.tick(5000);
  assert.equal(h.card().getAttribute('data-state'), 'error');
  assert.equal(h.requests.filter(r => r.type === 'POLL').length, 1,
    'a status outside queued/running/pending must not be polled again');
});

test('polls at once, and backs off when the server does not hold the request', async () => {
  const h = await harness();
  h.requests[0].resolve({ type: 'JOB', jobId: 'job-1' });
  await h.tick(0);
  const polls = () => h.requests.filter(r => r.type === 'POLL');
  assert.equal(polls().length, 1, 'the first poll waits for no timer');

  // Ten seconds of immediate, unchanged answers (a backend ignoring `wait`).
  for (let elapsed = 0; elapsed < 10_000; elapsed += 250) {
    polls().at(-1).resolve({ type: 'PENDING', status: 'running' });
    await h.tick(250);
  }
  // Real time barely moves here, so the gap stays at the first step, 1.2 s.
  assert.ok(polls().length <= 10, `tight loop: ${polls().length} polls in 10 s`);
  assert.ok(polls().length >= 4, 'polling must continue');
});

test('a running job keeps polling to completion', async () => {
  const h = await harness();
  h.requests[0].resolve({ type: 'JOB', jobId: 'job-1' });
  await h.tick(1500);
  assert.equal(h.requests.at(-1).type, 'POLL');
  h.requests.at(-1).resolve({ type: 'PENDING', status: 'running' });
  await h.tick(3000);
  assert.equal(h.requests.filter(r => r.type === 'POLL').length, 2, 'running must keep polling');
  h.requests.at(-1).resolve({ type: 'COMPLETED', report });
  await h.tick();
  assert.equal(h.card().getAttribute('data-state'), 'completed');
});

test('both display modes turn a lookup miss into an explicit count that finishes', async () => {
  for (const silentUntilSuccess of [true, false]) {
    const h = await harness({ silentUntilSuccess });
    h.requests[0].resolve({ error: { code: 'analysis_required', status: 404 } });
    await h.tick();
    h.turbo();
    await h.tick();
    assert.equal(h.pageStatus().mountState, 'mounted');
    assert.equal(h.requests.length, 1);
    h.card().shadowRoot.querySelector('.oc-count-btn').click();
    assert.equal(h.requests.at(-1).forceRefresh, true);
    h.requests.at(-1).resolve({ type: 'JOB', jobId: 'count' });
    await h.tick(1500);
    h.requests.at(-1).resolve({ type: 'PENDING', status: 'queued' });
    await h.tick();
    assert.equal(h.card().shadowRoot.querySelector('.oc-status').textContent, 'Queued…');
    await h.tick(3000);
    assert.equal(h.requests.at(-1).jobId, 'count');
    h.requests.at(-1).resolve({ type: 'COMPLETED', report });
    await h.tick();
    assert.equal(h.card().getAttribute('data-state'), 'completed');
  }
});

test('sidebar replacement restores a retryable error without submitting a second request', async () => {
  const h = await harness();
  h.requests[0].resolve({ error: { code: 'queue_full', retryAfterMs: 30000 } });
  await h.tick();
  h.replaceBody();
  h.turbo();
  await h.tick();
  const card = h.card();
  assert.ok(card);
  assert.equal(card.getAttribute('data-state'), 'error');
  assert.match(card.shadowRoot.querySelector('.oc-err-msg').textContent, /queue.*30/i);
  assert.equal(h.requests.length, 1);
  card.shadowRoot.querySelector('.oc-err-retry').click();
  assert.equal(h.requests.at(-1).forceRefresh, true);
  h.requests.at(-1).resolve({ type: 'CACHED', report });
  await h.tick();
  h.turbo();
  await h.tick();
  assert.equal(h.card().getAttribute('data-state'), 'completed');
  assert.equal(h.pageStatus().mountState, 'mounted');
});

test('a status change polls again at once, an unchanged one backs off', async () => {
  const { pollDelay } = await import('../src/shared/poll.js');
  assert.equal(pollDelay(0, 0, true), 0);
  assert.ok(pollDelay(0, 0, false) >= 250);
});
