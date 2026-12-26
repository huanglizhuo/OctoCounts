import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const script = new URL("./seed-popular-repos.mjs", import.meta.url);
function plan(...args) {
  return execFileSync(process.execPath, [script.pathname, "--dry-run", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    .trim().split("\n").filter((line) => /^[\w.-]+\/[\w.-]+(?:\s|$)/.test(line));
}

test("rotating batches cover the whole inventory including appended compare repositories", () => {
  const inventory = plan();
  const size = 50;
  const count = Math.ceil(inventory.length / size);
  const batches = Array.from({ length: count }, (_, batch) => plan("--limit", String(size), "--batch", String(batch)));
  assert.deepEqual(batches.flat(), inventory);
  assert.deepEqual(plan("--limit", String(size), "--batch", String(count)), batches[0]);
  assert.ok(batches.every((batch) => batch.length > 0 && batch.length <= size));
});

test("--compare-only plans exactly the comparison registry, each repository once", async () => {
  const { COMPARE_REGISTRY } = await import("../frontend/functions/compare-registry.js");
  const sides = new Set(COMPARE_REGISTRY.flatMap(({ left, right }) => [left, right]).map((side) => `${side.owner}/${side.repo}`.toLowerCase()));
  const planned = plan("--compare-only").map((line) => line.split(/\s/)[0].toLowerCase());
  assert.equal(planned.length, sides.size);
  assert.deepEqual(new Set(planned), sides);
});

test("dry-run flushes a large inventory to a pipe before exiting", { timeout: 5000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "seed-output-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "repos.txt");
  const repos = Array.from({ length: 10_000 }, (_, index) => `octo/repository-${index}`);
  await writeFile(file, repos.join("\n"));
  const child = spawn(process.execPath, [script.pathname, "--dry-run", "--file", file], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => child.kill());
  const exited = once(child, "exit");
  await once(child.stdout, "readable");
  await sleep(100); // Let pipe backpressure build up before the consumer starts reading.
  let output = "";
  for await (const chunk of child.stdout) output += chunk;
  assert.equal((await exited)[0], 0);
  assert.deepEqual(output.trim().split("\n").filter(line => line.startsWith("octo/")), repos);
});

test("invalid batch and limit values cannot silently change the scheduled scope", () => {
  for (const args of [["--batch", "-1"], ["--batch", "1.5"], ["--limit", "0"], ["--limit", "wrong"], ["--batch"], ["--limit"]]) {
    assert.throws(() => plan(...args));
  }
});

// The scheduled runs failed for weeks by retrying 429s after 1s/2s/4s while the
// API's bucket only refills every few seconds; Retry-After is the real answer.
test("a rate-limited analyze waits for Retry-After instead of failing", async () => {
  let posts = 0;
  const server = createServer((request, response) => {
    request.resume().on("end", () => {
      posts += 1;
      if (posts === 1) {
        response.writeHead(429, { "content-type": "application/json", "retry-after": "2" });
        response.end(JSON.stringify({ code: "rate_limited", message: "too many requests; please retry later" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ kind: "cached", report: { id: "r1", repository: { owner: "octo", name: "demo" } } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const dir = await mkdtemp(join(tmpdir(), "seed-test-"));
    const file = join(dir, "repos.txt");
    await writeFile(file, "octo/demo\n");
    const started = Date.now();
    await promisify(execFile)(process.execPath, [
      script.pathname, "--api-base", `http://127.0.0.1:${server.address().port}`, "--file", file, "--limit", "1",
    ]);
    assert.equal(posts, 2);
    assert.ok(Date.now() - started >= 2_000, "the retry must honor Retry-After, not the 1s backoff");
  } finally {
    server.close();
  }
});

test("an unknown job status fails the repo instead of polling until --max-polls", async (t) => {
  const statuses = ["queued", "running", "paused"];
  let polls = 0;
  const server = createServer((request, response) => {
    request.resume().on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      if (request.url === "/api/analyze") return response.end(JSON.stringify({ kind: "job", jobId: "job-x", status: "queued" }));
      polls += 1;
      response.end(JSON.stringify({ id: "job-x", status: statuses.shift() ?? "paused", reportId: null }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(), "seed-status-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "repos.txt");
  await writeFile(file, "octo/demo\n");
  await assert.rejects(promisify(execFile)(process.execPath, [
    script.pathname, "--api-base", `http://127.0.0.1:${server.address().port}`, "--file", file, "--limit", "1", "--poll-ms", "0", "--max-polls", "10",
  ]), (error) => error.code === 1 && error.stdout.includes('FAIL octo/demo: unexpected job status "paused" for job job-x'));
  assert.equal(polls, 3, "queued and running keep polling; the unknown status stops at once");
});
