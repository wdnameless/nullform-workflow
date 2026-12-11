import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getUaViewerUrl, attachUaViewerUrl, stopUaViewers, killStaleViewer, uaViewerPidPath } from "../ua-embed.mjs";

const mkroot = (withGraph) => {
  const root = mkdtempSync(join(tmpdir(), "ua-embed-"));
  test.after(() => { stopUaViewers(); rmSync(root, { recursive: true, force: true }); });
  if (withGraph) {
    mkdirSync(join(root, ".ua"), { recursive: true });
    writeFileSync(join(root, ".ua/knowledge-graph.json"), JSON.stringify({ version: "1", nodes: [], edges: [] }));
  }
  return root;
};

const tick = (n = 1) => {
  let p = Promise.resolve();
  for (let i = 0; i < n; i++) p = p.then(() => new Promise((r) => setImmediate(r)));
  return p;
};

const mkchild = () => {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.killed = false;
  c.kill = () => { c.killed = true; };
  return c;
};

test("no graph means no viewer and no spawn", () => {
  const root = mkroot(false);
  const url = getUaViewerUrl(root, { spawnFn: () => { throw new Error("must not spawn"); } });
  assert.equal(url, null);
});

test("graph kicks background launch; URL appears without blocking", async () => {
  const root = mkroot(true);
  const child = mkchild();
  const deps = { spawnFn: () => child };
  assert.equal(getUaViewerUrl(root, deps), null);
  for (let i = 0; i < 200 && child.listenerCount("exit") === 0; i++) await tick();
  assert.ok(child.listenerCount("exit") > 0, "viewer child spawned in background");
  assert.equal(getUaViewerUrl(root, deps), null, "still starting");
  child.stdout.emit("data", "Dashboard URL: http://127.0.0.1:5199/?token=embed\n");
  await tick(3);
  assert.equal(getUaViewerUrl(root, deps), "http://127.0.0.1:5199/?token=embed");
});

test("attachUaViewerUrl sets exact URL and never throws", async () => {
  const root = mkroot(true);
  const child = mkchild();
  const deps = { spawnFn: () => child };
  const state = { archGraph: { nodes: [], edges: [] } };
  attachUaViewerUrl(state, root, deps);
  assert.equal(state.archGraph.uaViewerUrl, undefined, "no URL while starting");
  for (let i = 0; i < 200 && child.listenerCount("exit") === 0; i++) await tick();
  child.stdout.emit("data", "http://127.0.0.1:5199/?token=embed\n");
  await tick(3);
  attachUaViewerUrl(state, root, deps);
  assert.equal(state.archGraph.uaViewerUrl, "http://127.0.0.1:5199/?token=embed");
  attachUaViewerUrl(null, root, deps);
  attachUaViewerUrl({}, root, deps);
});

test("stopUaViewers kills children and clears records", async () => {
  const root = mkroot(true);
  const child = mkchild();
  const deps = { spawnFn: () => child };
  getUaViewerUrl(root, deps);
  for (let i = 0; i < 200 && child.listenerCount("exit") === 0; i++) await tick();
  child.stdout.emit("data", "http://127.0.0.1:5199/?token=embed\n");
  await tick(3);
  assert.equal(getUaViewerUrl(root, deps), "http://127.0.0.1:5199/?token=embed");
  stopUaViewers();
  assert.equal(child.killed, true);
});

test("killStaleViewer removes pidfile and never kills self", () => {
  const root = mkroot(false);
  const pidPath = uaViewerPidPath(root);
  writeFileSync(pidPath, String(process.pid));
  killStaleViewer(root);
  assert.equal(existsSync(pidPath), false);
  writeFileSync(pidPath, "999999");
  killStaleViewer(root);
  assert.equal(existsSync(pidPath), false);
});
