// Per-page in-memory cache for /api/reports/:id/tree. Report IDs pin the exact
// measured payload and rules, so a resolved tree (or a known missing tree) is
// immutable for the lifetime of the tab. Concurrent callers share one fetch.

const MAX_CACHED_TREES = 40;

export function createTreeCache(fetcher) {
  const trees = new Map();
  const inflight = new Map();

  function getCachedTree(reportId) {
    return reportId && trees.has(reportId) ? trees.get(reportId) : null;
  }

  function loadTree(reportId) {
    if (!reportId) return Promise.resolve(null);
    if (trees.has(reportId)) return Promise.resolve(trees.get(reportId));
    if (inflight.has(reportId)) return inflight.get(reportId);

    const promise = Promise.resolve()
      .then(() => fetcher(reportId))
      .then(tree => {
        trees.set(reportId, tree || null);
        while (trees.size > MAX_CACHED_TREES) {
          const oldest = trees.keys().next().value;
          trees.delete(oldest);
        }
        inflight.delete(reportId);
        return tree || null;
      })
      .catch(error => {
        inflight.delete(reportId);
        throw error;
      });

    inflight.set(reportId, promise);
    return promise;
  }

  function clear() {
    trees.clear();
    inflight.clear();
  }

  return { loadTree, getCachedTree, clear };
}

const defaultCache = createTreeCache(reportId =>
  chrome.runtime.sendMessage({ type: 'FETCH_REPORT_TREE', reportId })
    .then(res => res?.tree || null)
);

export const loadTree = defaultCache.loadTree;
export const getCachedTree = defaultCache.getCachedTree;
export const clearTreeCache = defaultCache.clear;
