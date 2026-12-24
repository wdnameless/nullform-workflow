import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locateUaGraph, readUaGraph, dominantLayer } from "../ua-graph.mjs";

const mkroot = () => {
  const root = mkdtempSync(join(tmpdir(), "ua-graph-"));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

const graph = {
  version: "1.0.0",
  project: { name: "demo", description: "demo project", gitCommitHash: "abc123def456abc123def456abc123def456abcd" },
  nodes: [
    { id: "f1", type: "file", name: "a.mjs", filePath: "tools/a.mjs", summary: "tool A", tags: [], complexity: "simple" },
    { id: "fn1", type: "function", name: "run", filePath: "tools/a.mjs", summary: "runs", tags: [], complexity: "simple" },
    { id: "f2", type: "file", name: "b.mjs", filePath: "tools/b.mjs", summary: "tool B", tags: [], complexity: "moderate" },
    { id: "evil", type: "file", name: "x", filePath: "../../etc/passwd", summary: "nope", tags: [], complexity: "simple" },
  ],
  edges: [{ source: "f1", target: "f2", type: "imports", direction: "forward", weight: 1 }],
  layers: [
    { id: "l1", name: "Core", description: "core layer", nodeIds: ["f1", "fn1", "evil", "ghost"] },
    { id: "l2", name: "Empty", description: "no files", nodeIds: ["ghost"] },
  ],
  tour: [
    { order: 2, title: "Second", description: "b first?", nodeIds: ["f2"] },
    { order: 1, title: "First", description: "start here", nodeIds: ["f1"] },
  ],
};

test("valid .ua graph projects layers, ordered tour and file summaries", () => {
  const root = mkroot();
  mkdirSync(join(root, ".ua"), { recursive: true });
  writeFileSync(join(root, ".ua/knowledge-graph.json"), JSON.stringify(graph));
  assert.equal(locateUaGraph(root), ".ua/knowledge-graph.json");
  const ua = readUaGraph(root);
  assert.equal(ua.found, true);
  assert.equal(ua.version, "1.0.0");
  assert.equal(ua.project.name, "demo");
  assert.equal(ua.project.gitCommitHash.slice(0, 12), "abc123def456");
  assert.deepEqual(ua.layers.map((l) => l.name), ["Core"]);
  assert.deepEqual(ua.layers[0].files, ["tools/a.mjs"]);
  assert.deepEqual(ua.tour.map((s) => s.title), ["First", "Second"]);
  assert.deepEqual(ua.tour[0].files, ["tools/a.mjs"]);
  assert.equal(ua.summariesByFile["tools/a.mjs"], "tool A");
  assert.ok(!("tools/b.mjs" in ua.summariesByFile) || ua.summariesByFile["tools/b.mjs"] === "tool B");
  assert.deepEqual(ua.counts, { nodes: 4, edges: 1 });
});

test("legacy .understand-anything directory wins when both exist", () => {
  const root = mkroot();
  mkdirSync(join(root, ".ua"), { recursive: true });
  mkdirSync(join(root, ".understand-anything"), { recursive: true });
  writeFileSync(join(root, ".ua/knowledge-graph.json"), JSON.stringify(graph));
  writeFileSync(join(root, ".understand-anything/knowledge-graph.json"), JSON.stringify({ ...graph, version: "0.9" }));
  assert.equal(locateUaGraph(root), ".understand-anything/knowledge-graph.json");
  assert.equal(readUaGraph(root).version, "0.9");
});

test("missing, malformed and oversized graphs degrade to found:false", () => {
  const root = mkroot();
  assert.deepEqual(readUaGraph(root), { found: false, reason: "missing" });
  mkdirSync(join(root, ".ua"), { recursive: true });
  writeFileSync(join(root, ".ua/knowledge-graph.json"), "{oops");
  assert.equal(readUaGraph(root).found, false);
  writeFileSync(join(root, ".ua/knowledge-graph.json"), JSON.stringify({ nodes: "nope" }));
  assert.equal(readUaGraph(root).reason, "malformed");
  writeFileSync(join(root, ".ua/knowledge-graph.json"), JSON.stringify(graph));
  assert.equal(readUaGraph(root, { maxBytes: 10 }).reason, "oversize");
});

test("dominantLayer requires coverage of at least half the module files", () => {
  const one = new Map([["a.mjs", "Core"]]);
  const many = Array.from({ length: 50 }, (_, i) => `f${i}.mjs`);
  many[0] = "a.mjs";
  assert.equal(dominantLayer(many, one), null);
  assert.equal(dominantLayer(["a.mjs", "b.mjs"], one), "Core");
  const tie = new Map([["a.mjs", "Core"], ["b.mjs", "Data"]]);
  assert.equal(dominantLayer(["a.mjs", "b.mjs"], tie), null);
});
