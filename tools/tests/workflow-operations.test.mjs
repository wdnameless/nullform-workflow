import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { claimTask, completeTask, isCompleted } from "../workflow/claims.mjs";
import { compare } from "../workflow/compare.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "workflow-cli-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const write = (name, value) => writeFileSync(join(root, name), JSON.stringify(value));
  const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("../workflow.mjs", import.meta.url)), ...args], {
    cwd: root, encoding: "utf8", env: { ...process.env, CONTEXT_DIET_OMP_BIN: join(root, "worker.mjs") }, timeout: 10000,
  });
  return { root, write, cli };
}

const baseline = { task: "bug", arm: "base", baseSha: "a".repeat(40), model: "local-a", run: 1,
  status: "ok", durationMs: 120, retries: 1, cost: { total_usd: 0.02 },
  usage: { input: 10, output: 5, cacheRead: 4, cacheWrite: 1 }, checks: [{ cmd: "node --test", passed: true }] };

test("paired comparison counts regressions, cache and time; unmatched usage is not a free run", t => {
  const { root, write, cli } = fixture(t);
  mkdirSync(join(root, "bench/runs/base-1"), { recursive: true });
  write("bench/runs/base-1/result.json", baseline);
  const candidate = { ...baseline, arm: "new", durationMs: 80, retries: 0, cost: null, usage: { ...baseline.usage, cacheRead: 12 } };
  write("pairs.json", { pairs: [
    { baseline: "base-1", candidate },
    { baseline: { ...baseline, task: "interface" }, candidate: { ...candidate, task: "interface", usage: null, checks: [{ cmd: "node --test", passed: false }] } },
    { baseline: { ...baseline, task: "parallel" }, candidate: { ...candidate, task: "parallel" } },
  ] });
  const result = cli("compare", "--input", "pairs.json");
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.regressions, 1);
  assert.deepEqual(summary.acceptanceRate, [1, 2 / 3]);
  assert.equal(summary.metrics.durationMs.delta, -120);
  assert.equal(summary.metrics.retries.delta, -3);
  assert.equal(summary.metrics.costUsd.delta, null);
  assert.deepEqual(summary.metrics.tokens, { pairs: 2, baseline: 40, candidate: 56, delta: 16 });
});

test("comparison refuses mismatched model, revision, checks, repeats and reused observations", t => {
  const { root, write } = fixture(t);
  for (const patch of [{ model: "other" }, { baseSha: "b".repeat(40) }, { checks: [] }, { run: 2 }, { arm: "base" }]) {
    write("pairs.json", { pairs: [{ baseline, candidate: { ...baseline, arm: "new", ...patch } }] });
    assert.throws(() => compare(root, { input: "pairs.json" }), /evidence|Unpaired/);
  }
  const pair = { baseline, candidate: { ...baseline, arm: "new" } };
  write("pairs.json", { pairs: [pair, pair] });
  assert.throws(() => compare(root, { input: "pairs.json" }), /duplicate/);
});

test("daily requires an active v2 claim, passes a fresh packet only on request, and respects recovery", t => {
  const { root, write, cli } = fixture(t);
  mkdirSync(join(root, "openspec/changes/demo"), { recursive: true });
  writeFileSync(join(root, "openspec/changes/demo/manifest.md"), "| R01 | return 42 |\n");
  writeFileSync(join(root, "worker.mjs"), "import {writeFileSync} from 'node:fs'; writeFileSync('called', JSON.stringify(process.argv.slice(2)))");
  write("task.json", { schemaVersion: 2, change: "demo", goal: "Return 42", requirements: ["R01"], files: ["result"],
    acceptance: [{ requirement: "R01", check: 1 }], invariants: [], budget: { attempts: 3, contextResets: 1 },
    checks: [[process.execPath, "-e", "process.exit(1)"]] });
  const { token } = claimTask(root, "answer", "first-worker", "task.json");
  const daily = (...options) => cli("daily", "--task", "answer", ...options);
  const preview = JSON.parse(daily("--domain", "audit").stdout);
  assert.ok(preview.skills.includes("adversarial-code-review"));
  assert.throws(() => readFileSync(join(root, "called")), { code: "ENOENT" });
  assert.equal(daily("--execute").status, 0);
  const args = JSON.parse(readFileSync(join(root, "called"), "utf8"));
  assert.ok(args.includes("--no-session"));
  assert.match(args.at(-1), /Return 42/);
  assert.ok(!args.at(-1).includes(token));
  assert.equal(isCompleted(root, "answer"), false);
  for (let i = 0; i < 2; i++) assert.throws(() => completeTask(root, "answer", token), { code: "ECHECKFAILED" });
  assert.equal(JSON.parse(daily("--execute").stdout).action, "fresh-context");
});
