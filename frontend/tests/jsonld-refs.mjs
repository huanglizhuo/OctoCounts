import assert from "node:assert/strict";

/// Every `{ "@id" }` reference in the page's graph resolves to a node the same
/// graph defines.
export function assertInternalRefsDefined(html) {
  const defined = new Set();
  const referenced = new Set();
  const walk = (value) => {
    if (!value || typeof value !== "object") return;
    const id = value["@id"];
    if (id) (Object.keys(value).length === 1 ? referenced : defined).add(id);
    Object.values(value).forEach(walk);
  };
  const scripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length, "page has JSON-LD");
  for (const script of scripts) walk(JSON.parse(script[1]));
  assert.ok(referenced.size, "graph references at least one node");
  assert.deepEqual([...referenced].filter((id) => !defined.has(id)), []);
}
