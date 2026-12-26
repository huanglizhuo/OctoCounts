import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutTreemap, findTrail, nodeMetric, canDrill, inkForColor, readableOnDark } from '../src/shared/treemap.js';
import { createTreeCache } from '../src/content/tree-cache.js';

test('layoutTreemap produces non-overlapping percentage rects covering the full area', () => {
  const items = [50, 30, 20, 10, 5, 0].map((value, i) => ({ key: `k${i}`, value, color: '#123456', ink: '#fff', node: { name: `d${i}` } }));
  const rects = layoutTreemap(items);
  assert.equal(rects.length, 5, 'zero-value items excluded');
  const areaSum = rects.reduce((s, r) => s + r.w * r.h, 0);
  assert.ok(Math.abs(areaSum - 10000) < 1e-6, `area sum ${areaSum}`);

  for (const r of rects) {
    assert.ok(r.x >= -1e-6 && r.y >= -1e-6 && r.x + r.w <= 100 + 1e-6 && r.y + r.h <= 100 + 1e-6);
    assert.ok(r.w > 0 && r.h > 0);
  }
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const overlapW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const overlapH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      const overlap = Math.max(0, overlapW) * Math.max(0, overlapH);
      assert.ok(overlap < 1e-6, `rects ${i} and ${j} overlap by ${overlap}`);
    }
  }
  assert.deepEqual(layoutTreemap([]), []);
});

test('treemap tree helpers respect paths, Other buckets and readable ink colors', () => {
  const root = {
    name: 'root', path: '',
    children: [
      { name: 'src', path: 'src', stats: { code: 100, files: 5, lines: 120 }, children: [
        { name: 'ui', path: 'src/ui', stats: { code: 60, files: 3, lines: 80 } },
      ] },
      { name: '(files)', path: '', isOther: true, stats: { code: 40, files: 2, lines: 50 } },
    ],
  };
  assert.deepEqual(findTrail(root, 'src/ui').map(n => n.name), ['root', 'src', 'ui']);
  assert.equal(findTrail(root, '').length, 1);
  assert.equal(canDrill(root.children[0]), true);
  assert.equal(canDrill(root.children[1]), false, 'Other bucket cannot be drilled');
  assert.equal(nodeMetric(root.children[0], 'files'), 5);
  assert.equal(inkForColor('#f8e81d'), '#0b110d');
  assert.equal(inkForColor('#0b2545'), '#f8fafc');
});

test('createTreeCache deduplicates concurrent fetches, caches results, and retries failures', async () => {
  let calls = 0;
  let failNext = false;
  const cache = createTreeCache(async id => {
    calls++;
    if (failNext) throw new Error('network down');
    return { id };
  });

  const [a, b] = await Promise.all([cache.loadTree('r1'), cache.loadTree('r1')]);
  assert.deepEqual(a, { id: 'r1' });
  assert.deepEqual(b, { id: 'r1' });
  assert.equal(calls, 1, 'concurrent loads share one request');
  await cache.loadTree('r1');
  assert.equal(calls, 1, 'subsequent load hits cache');
  assert.deepEqual(cache.getCachedTree('r1'), { id: 'r1' });

  failNext = true;
  await assert.rejects(() => cache.loadTree('r2'));
  failNext = false;
  await cache.loadTree('r2');
  assert.equal(calls, 3, 'failed fetch is not cached so retry works');

  assert.equal(await cache.loadTree(null), null);
  assert.equal(calls, 3, 'empty id never calls fetcher');
});

test('readableOnDark lifts only colours that vanish on the dark canvas', () => {
  assert.equal(readableOnDark('#f1e05a'), '#f1e05a');
  const lum = hex => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const dark of ['#292929', '#000080', '#555555']) {
    assert.ok((lum(readableOnDark(dark)) + 0.05) / (lum('#0d1117') + 0.05) >= 3, dark);
  }
});
