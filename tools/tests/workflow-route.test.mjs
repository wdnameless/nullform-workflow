import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { route } from "../workflow/route.mjs";

const PARENT = fileURLToPath(new URL("../workflow.mjs", import.meta.url));
const FRESH = { fresh: true, pending_file_count: 0, graph_freshness: "fresh" };

function tmpRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "route-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

function inputFile(root, data, name = "plan.json") {
  const path = join(root, name);
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
  return path;
}

function fakeRunner(handler) {
  const calls = [];
  const run = async ({ args }) => {
    calls.push([...args]);
    return handler(args);
  };
  run.calls = calls;
  return run;
}

function nodeObj(id) {
  const idx = id.indexOf("::");
  if (idx >= 0) return { id, file_path: id.slice(0, idx), name: id.slice(idx + 2), kind: "function" };
  return { id, file_path: id, kind: "file" };
}

function graphPayload(container, entries) {
  return { status: 0, stdout: JSON.stringify({ [container]: entries, truncated: false, freshness: FRESH }), stderr: "" };
}

function knownHandler(dependentsById = {}) {
  return args => {
    if (args[0] === "affected") return { status: 3, stdout: "", stderr: "" };
    if (args[1] === "symbol") {
      const name = args[2];
      const id = name.includes("::") ? name : `repo/src/${name}.mjs::${name}`;
      return graphPayload("results", [nodeObj(id)]);
    }
    if (args[1] === "dependents") {
      return graphPayload("nodes", (dependentsById[args[2]] ?? []).map(nodeObj));
    }
    if (args[1] === "callers") return graphPayload("nodes", []);
    throw new Error(`unexpected ${args.join(" ")}`);
  };
}

const task = (id, extra = {}) => ({ id, files: [`src/${id}.mjs`], symbols: [id], blockedBy: [], ...extra });
const knownFlags = (over = {}) => ({ gortexRunner: fakeRunner(knownHandler()), ...over });

test("independent known-graph tasks share waves up to the configured cap", async t => {
  const root = tmpRoot(t);
  const input = inputFile(root, { tasks: [task("a"), task("b"), task("c"), task("d")], completed: [], maxConcurrency: 3, budget: 10 });
  const out = await route(root, knownFlags({ input }));
  assert.deepEqual(out.waves, [["a", "b", "c"], ["d"]]);
  assert.deepEqual(out.scheduled, ["a", "b", "c", "d"]);
  assert.deepEqual(out.deferred, []);
  assert.equal(out.limits.maxConcurrency, 3);
  assert.equal(out.impact.graph, "known");
});

test("input cannot raise the daily worker ceiling", async t => {
  const input = { tasks: ["a", "b", "c", "d"].map(id => task(id)), maxConcurrency: 100 };
  const out = await route(tmpRoot(t), knownFlags({ input, limit: 50 }));
  assert.deepEqual(out.waves, [["a", "b", "c"], ["d"]]);
});

test("file overlap serializes only the conflicting pair", async t => {
  const root = tmpRoot(t);
  const input = inputFile(root, {
    tasks: [task("a"), task("b", { files: ["src/a.mjs"] }), task("c")],
    completed: [], maxConcurrency: 3, budget: 10,
  });
  const out = await route(root, knownFlags({ input }));
  assert.deepEqual(out.waves, [["a", "c"], ["b"]]);
  assert.deepEqual(out.conflicts, [{ a: "a", b: "b", reason: "file" }]);
});

test("shared Gortex dependent serializes tasks with disjoint files", async t => {
  const root = tmpRoot(t);
  const runner = fakeRunner(knownHandler({ "repo/src/x.mjs::x": ["repo/shared.mjs::shared", "repo/tests/x.test.mjs"] }));
  const input = inputFile(root, {
    tasks: [task("x"), task("y", { symbols: ["shared"] })],
    completed: [], maxConcurrency: 3, budget: 10,
  });
  const out = await route(root, { input, gortexRunner: runner });
  assert.deepEqual(out.waves, [["x"], ["y"]]);
  assert.ok(out.conflicts.some(c => c.a === "x" && c.b === "y" && c.reason === "impact"));
  const dep = runner.calls.find(c => c[1] === "dependents");
  assert.deepEqual(dep.slice(0, 3), ["query", "dependents", "repo/src/x.mjs::x"]);
  assert.ok(dep.includes("--depth") && dep[dep.indexOf("--depth") + 1] === "2");
  assert.ok(dep.includes("--format") && dep.includes("json"));
  assert.ok(runner.calls.some(c => c[0] === "affected"));
  assert.equal(out.impact.graph, "known");
  assert.deepEqual(out.impact.tasks[0].symbols[0].dependents, ["repo/shared.mjs::shared", "repo/tests/x.test.mjs"]);
  assert.ok(out.impact.tasks[0].impactFiles.some(f => f.endsWith("tests/x.test.mjs")));
});

test("unknown graph serializes symbol tasks even with disjoint files", async t => {
  const root = tmpRoot(t);
  const input = inputFile(root, {
    tasks: [task("a"), task("b"), task("c")],
    completed: [], maxConcurrency: 3, budget: 10,
  });
  const out = await route(root, { input, "no-graph": true });
  assert.deepEqual(out.waves, [["a"], ["b"], ["c"]]);
  assert.ok(out.impact.tasks.every(x => x.graph === "unknown"));
  assert.ok(out.conflicts.some(c => c.reason === "unknown-graph"));

  const pending = fakeRunner(() => ({ status: 75, stdout: "", stderr: "graph loading" }));
  const out2 = await route(root, { input, gortexRunner: pending });
  assert.deepEqual(out2.waves, [["a"], ["b"], ["c"]]);
  assert.equal(out2.impact.graph, "unknown");
  assert.equal(out2.impact.tasks[0].symbols[0].error.code, "pending");
});

test("tasks without symbols are unknown and serialize alone", async t => {
  const root = tmpRoot(t);
  const input = inputFile(root, {
    tasks: [task("a"), task("b", { symbols: [] }), task("c")],
    completed: [], maxConcurrency: 3, budget: 10,
  });
  const out = await route(root, knownFlags({ input }));
  assert.deepEqual(out.waves, [["a", "c"], ["b"]]);
  assert.equal(out.impact.tasks[1].graph, "unknown");
  assert.equal(out.impact.tasks[1].error.code, "no-symbols");
});

test("ambiguous short names are rejected as unknown", async t => {
  const root = tmpRoot(t);
  const runner = fakeRunner(args => {
    if (args[1] === "symbol") {
      return graphPayload("results", [
        nodeObj("repo/tools/verify-shared.mjs::testTierGate"),
        nodeObj("repo/tools/verify.mjs::testTierGate"),
      ]);
    }
    return graphPayload("nodes", []);
  });
  const input = inputFile(root, {
    tasks: [task("a", { symbols: ["testTierGate"] }), task("b", { symbols: ["testTierGate"] })],
    completed: [], maxConcurrency: 3, budget: 10,
  });
  const out = await route(root, { input, gortexRunner: runner });
  assert.deepEqual(out.waves, [["a"], ["b"]]);
  assert.ok(out.impact.tasks.every(x => x.graph === "unknown" && x.symbols[0].error.code === "ambiguous"));
});

test("stale, truncated and invalid graph shapes are unknown", async t => {
  const root = tmpRoot(t);
  const variants = [
    ["not-fresh", args => {
      if (args[1] === "symbol") return { status: 0, stdout: JSON.stringify({ results: [nodeObj("repo/src/a.mjs::a")], truncated: false, freshness: { fresh: false } }), stderr: "" };
      return graphPayload("nodes", []);
    }],
    ["truncated", args => {
      if (args[1] === "symbol") return graphPayload("results", [nodeObj("repo/src/a.mjs::a")]);
      if (args[1] === "dependents") return { status: 0, stdout: JSON.stringify({ nodes: [], truncated: true, freshness: FRESH }), stderr: "" };
      return graphPayload("nodes", []);
    }],
    ["invalid-shape", args => {
      if (args[1] === "symbol") return { status: 0, stdout: JSON.stringify({ results: [{ name: "a" }], truncated: false, freshness: FRESH }), stderr: "" };
      return graphPayload("nodes", []);
    }],
    ["invalid-shape", args => {
      if (args[1] === "symbol") return graphPayload("results", [nodeObj("repo/src/a.mjs::a")]);
      if (args[1] === "dependents") return { status: 0, stdout: JSON.stringify({ unexpected: 1 }), stderr: "" };
      return graphPayload("nodes", []);
    }],
  ];
  for (const [code, handler] of variants) {
    const input = inputFile(root, { tasks: [task("a"), task("b")], completed: [], maxConcurrency: 3, budget: 10 }, `plan-${code}-${Math.random()}.json`);
    const out = await route(root, { input, gortexRunner: fakeRunner(handler) });
    assert.deepEqual(out.waves, [["a"], ["b"]], code);
    assert.ok(out.impact.tasks.every(x => x.graph === "unknown"), code);
    assert.ok(out.impact.tasks[0].symbols[0].error.code === code, `${code}: ${JSON.stringify(out.impact.tasks[0].symbols[0].error)}`);
  }
});

test("exact full IDs resolve directly without a fuzzy symbol query", async t => {
  const root = tmpRoot(t);
  const runner = fakeRunner(knownHandler());
  const exact = "repo/src/a.mjs::a";
  const input = inputFile(root, {
    tasks: [task("a", { symbols: [exact] })],
    completed: [], maxConcurrency: 3, budget: 10,
  });
  const out = await route(root, { input, gortexRunner: runner });
  assert.equal(out.impact.tasks[0].symbols[0].resolvedId, exact);
  assert.equal(out.impact.tasks[0].graph, "known");
  assert.ok(!runner.calls.some(c => c[1] === "symbol"));
  assert.ok(runner.calls.some(c => c[1] === "dependents" && c[2] === exact));
});

test("dependencies and completed blockers gate waves", async t => {
  const root = tmpRoot(t);
  const input = inputFile(root, {
    tasks: [
      task("top", { blockedBy: ["mid"] }),
      task("mid", { blockedBy: ["seed"] }),
      task("seed"),
      task("free"),
    ],
    completed: ["seed"], maxConcurrency: 3, budget: 10,
  });
  const out = await route(root, knownFlags({ input }));
  assert.deepEqual(out.waves, [["mid", "free"], ["top"]]);
  assert.deepEqual(out.completedSkipped, ["seed"]);
});

test("cycles and their dependents are deferred, not scheduled", async t => {
  const root = tmpRoot(t);
  const input = inputFile(root, {
    tasks: [task("a", { blockedBy: ["b"] }), task("b", { blockedBy: ["a"] }), task("c", { blockedBy: ["a"] }), task("d")],
    completed: [], maxConcurrency: 3, budget: 10,
  });
  const out = await route(root, knownFlags({ input }));
  assert.deepEqual(out.waves, [["d"]]);
  assert.deepEqual(out.cycles, [["a", "b"]]);
  assert.deepEqual(out.deferred, [
    { id: "a", reason: "cycle", detail: ["a", "b"] },
    { id: "b", reason: "cycle", detail: ["a", "b"] },
    { id: "c", reason: "dependency-deferred", detail: ["a"] },
  ]);
});

test("missing dependencies defer the task and its dependents", async t => {
  const root = tmpRoot(t);
  const input = inputFile(root, {
    tasks: [task("a", { blockedBy: ["nope"] }), task("b", { blockedBy: ["a"] }), task("c")],
    completed: [], maxConcurrency: 3, budget: 10,
  });
  const out = await route(root, knownFlags({ input }));
  assert.deepEqual(out.waves, [["c"]]);
  assert.deepEqual(out.deferred, [
    { id: "a", reason: "missing-dependency", detail: ["nope"] },
    { id: "b", reason: "dependency-deferred", detail: ["a"] },
  ]);
});

test("limit only lowers the configured cap and budget caps total scheduled", async t => {
  const root = tmpRoot(t);
  const input = inputFile(root, { tasks: [task("a"), task("b"), task("c"), task("d")], completed: [], maxConcurrency: 2, budget: 3 });
  const lowered = await route(root, knownFlags({ input, limit: "1" }));
  assert.deepEqual(lowered.waves, [["a"], ["b"], ["c"]]);
  assert.deepEqual(lowered.deferred, [{ id: "d", reason: "budget", detail: [] }]);
  assert.equal(lowered.limits.maxConcurrency, 1);
  assert.equal(lowered.limits.budget, 3);

  const raised = await route(root, knownFlags({ input, limit: "5" }));
  assert.deepEqual(raised.waves, [["a", "b"], ["c"]]);
  assert.equal(raised.limits.maxConcurrency, 2);
});

test("invalid inputs, traversal, option strings and caps throw safe EROUTE errors", async t => {
  const root = tmpRoot(t);
  await assert.rejects(route(root, {}), { code: "EROUTE" });
  await assert.rejects(route(root, { input: join(root, "missing.json") }), { code: "EROUTE" });
  const dup = inputFile(root, { tasks: [task("a"), task("a")], completed: [] }, "dup.json");
  await assert.rejects(route(root, knownFlags({ input: dup })), { code: "EROUTE" });
  const ok = inputFile(root, { tasks: [task("a")], completed: [] }, "ok.json");
  for (const limit of ["0", "abc", "1.5"]) {
    await assert.rejects(route(root, knownFlags({ input: ok, limit })), { code: "EROUTE" });
  }
  const bad = inputFile(root, "{not json", "bad.json");
  await assert.rejects(route(root, { input: bad }), error => error.code === "EROUTE" && !error.message.includes("not json"));
  for (const badTask of [
    task("a", { files: ["../escape.mjs"] }),
    task("a", { files: ["/abs.mjs"] }),
    task("a", { files: ["C:/abs.mjs"] }),
    task("a", { files: ["-rf"] }),
    task("a", { symbols: ["--help"] }),
    task("a", { symbols: ["../x.mjs::y"] }),
    task("a", { symbols: Array.from({ length: 33 }, (_, i) => `s${i}`) }),
  ]) {
    const path = inputFile(root, { tasks: [badTask], completed: [] }, `bad-${Math.random()}.json`);
    await assert.rejects(route(root, knownFlags({ input: path })), { code: "EROUTE" });
  }
  const many = inputFile(root, {
    tasks: Array.from({ length: 257 }, (_, i) => task(`t${i}`)),
    completed: [],
  }, "many.json");
  await assert.rejects(route(root, knownFlags({ input: many })), { code: "EROUTE" });
});

test("root-local gortex binary with a mismatched hash is never executed", async t => {
  const root = tmpRoot(t);
  const binDir = join(root, ".workflow", "gortex", "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "gortex.exe"), "not the pinned binary");
  const saved = process.env.NULLFORM_GORTEX_BIN;
  delete process.env.NULLFORM_GORTEX_BIN;
  try {
    const runner = fakeRunner(knownHandler());
    const input = inputFile(root, {
      tasks: [task("a"), task("b")],
      completed: [], maxConcurrency: 3, budget: 10,
    });
    const out = await route(root, { input, gortexRunner: runner });
    assert.equal(runner.calls.length, 0);
    assert.deepEqual(out.waves, [["a"], ["b"]]);
    assert.equal(out.impact.graph, "unknown");
    assert.equal(out.impact.tasks[0].symbols[0].error.code, "untrusted-binary");
  } finally {
    if (saved === undefined) delete process.env.NULLFORM_GORTEX_BIN;
    else process.env.NULLFORM_GORTEX_BIN = saved;
  }
});

test("explicit NULLFORM_GORTEX_BIN override is operator-trusted and bypasses the pin", async t => {
  const root = tmpRoot(t);
  const binDir = join(root, ".workflow", "gortex", "bin");
  mkdirSync(binDir, { recursive: true });
  const localBin = join(binDir, "gortex.exe");
  writeFileSync(localBin, "operator supplied binary");
  const saved = process.env.NULLFORM_GORTEX_BIN;
  process.env.NULLFORM_GORTEX_BIN = localBin;
  try {
    const runner = fakeRunner(knownHandler());
    const input = inputFile(root, {
      tasks: [task("a")],
      completed: [], maxConcurrency: 3, budget: 10,
    });
    const out = await route(root, { input, gortexRunner: runner });
    assert.ok(runner.calls.length > 0);
    assert.equal(out.impact.tasks[0].graph, "known");
  } finally {
    if (saved === undefined) delete process.env.NULLFORM_GORTEX_BIN;
    else process.env.NULLFORM_GORTEX_BIN = saved;
  }
});

test("whitespace in root, file and symbol names stays single argv elements", async t => {
  const base = tmpRoot(t);
  const root = join(base, "root with space");
  mkdirSync(root, { recursive: true });
  const calls = [];
  const handler = knownHandler({});
  const runner = async ({ args, cwd }) => {
    calls.push({ args: [...args], cwd });
    return handler(args);
  };
  const spacedId = "repo/my file.mjs::foo bar";
  const input = inputFile(root, {
    tasks: [task("a", { files: ["src/my file.mjs"], symbols: [spacedId] })],
    completed: [], maxConcurrency: 3, budget: 10,
  });
  const out = await route(root, { input, gortexRunner: runner });
  assert.deepEqual(out.waves, [["a"]]);
  assert.equal(out.impact.tasks[0].symbols[0].resolvedId, spacedId);
  const dep = calls.find(c => c.args[1] === "dependents");
  assert.equal(dep.args[2], spacedId);
  assert.ok(calls.find(c => c.args[0] === "affected").args.includes("src/my file.mjs"));
  assert.ok(dep.cwd.endsWith("root with space"));
});

test("CLI parent: workflow route prints JSON and errors stdout ok:false EROUTE", t => {
  const root = tmpRoot(t);
  const input = inputFile(root, { tasks: [task("a"), task("b")], completed: [], maxConcurrency: 3, budget: 5 });
  const ok = spawnSync(process.execPath, [PARENT, "route", "--root", root, "--input", input, "--no-graph"], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  const waves = parsed.waves ?? parsed.result?.waves ?? parsed.data?.waves;
  assert.deepEqual(waves, [["a"], ["b"]]);

  const bad = spawnSync(process.execPath, [PARENT, "route", "--root", root, "--input", join(root, "missing.json")], { encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  const err = JSON.parse(bad.stdout);
  assert.equal(err.ok, false);
  assert.equal(err.code, "EROUTE");
});

test("programmatic object input is accepted without a file", async t => {
  const root = tmpRoot(t);
  mkdirSync(join(root, ".workflow"), { recursive: true });
  const out = await route(root, knownFlags({
    input: { tasks: [task("a")], completed: [], maxConcurrency: 3, budget: 3 },
  }));
  assert.deepEqual(out.waves, [["a"]]);
});
