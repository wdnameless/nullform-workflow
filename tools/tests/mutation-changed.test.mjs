import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { aggregateStatus, classifyMutationRun, exitCodeForStatus, planTargets, validateBudgets } from "../mutation-changed.mjs";
import { runMutationTesting } from "../mutation-test.mjs";
import { createTempDir } from "./test-helpers.mjs";

const GATE_PATH = resolve(fileURLToPath(new URL("../mutation-changed.mjs", import.meta.url)));
const CI_BASE_ENV = ["BASE_REF", "GITHUB_BASE_REF", "EVENT_NAME", "GITHUB_EVENT_NAME", "PUSH_BASE", "GITHUB_EVENT_BEFORE"];

function cleanEnv() {
  const env = { ...process.env };
  for (const k of CI_BASE_ENV) delete env[k];
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runGate(args) {
  return spawnSync(process.execPath, [GATE_PATH, ...args], { encoding: "utf8", windowsHide: true, env: cleanEnv() });
}

function write(root, rel, content) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content, "utf8");
  return abs;
}

function makeFixture({ suiteBody } = {}) {
  const root = createTempDir("mutation-changed-");
  write(root, "src/calc.mjs", "export function inc(x) { return x + 1; }\n");
  write(root, "tools/tests/calc.test.mjs", suiteBody ?? [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { inc } from "../../src/calc.mjs";',
    'test("inc increments", () => { assert.equal(inc(1), 2); });',
    "",
  ].join("\n"));
  return root;
}

function cleanup(root) {
  rmSync(root, { recursive: true, force: true });
}

test("aggregateStatus: PASS only when every evaluated file passed, SKIPPED when empty", () => {
  assert.equal(aggregateStatus([]), "SKIPPED");
  assert.equal(exitCodeForStatus(aggregateStatus([])), 0);
  assert.equal(aggregateStatus([{ status: "PASS" }]), "PASS");
  assert.equal(exitCodeForStatus("PASS"), 0);
  assert.equal(aggregateStatus([{ status: "SKIPPED" }]), "SKIPPED");
});

test("aggregateStatus: FAIL beats INCONCLUSIVE, INCONCLUSIVE beats PASS, unknown is INCONCLUSIVE", () => {
  assert.equal(aggregateStatus([{ status: "PASS" }, { status: "FAIL" }]), "FAIL");
  assert.equal(aggregateStatus([{ status: "PASS" }, { status: "INCONCLUSIVE" }]), "INCONCLUSIVE");
  assert.equal(aggregateStatus([{ status: "FAIL" }, { status: "INCONCLUSIVE" }]), "FAIL");
  assert.equal(aggregateStatus([{ status: "WHATEVER" }]), "INCONCLUSIVE");
  assert.equal(aggregateStatus([{}]), "INCONCLUSIVE");
  assert.equal(exitCodeForStatus("FAIL"), 1);
  assert.equal(exitCodeForStatus("INCONCLUSIVE"), 1);
  assert.equal(exitCodeForStatus("bogus"), 1);
});

test("planTargets: over explicit --max-files budget is INCONCLUSIVE and not truncated", () => {
  const files = Array.from({ length: 11 }, (_, i) => `src/f${i}.mjs`);
  const over = planTargets(files, 10);
  assert.equal(over.withinBudget, false);
  assert.equal(over.status, "INCONCLUSIVE");
  assert.equal(over.targets.length, 11);
  assert.match(over.reason, /11 candidate file\(s\) exceed --max-files=10/);
  const atBudget = planTargets(files.slice(0, 10), 10);
  assert.equal(atBudget.withinBudget, true);
  assert.equal(atBudget.targets.length, 10);
  const raised = planTargets(files, 11);
  assert.equal(raised.withinBudget, true);
  assert.equal(raised.targets.length, 11);
});

test("validateBudgets: rejects NaN, zero, negative and out-of-range budgets", () => {
  assert.deepEqual(validateBudgets({ maxFiles: 10, maxMutants: 10, threshold: 80, head: "HEAD" }), []);
  assert.ok(validateBudgets({ maxFiles: Number.NaN, maxMutants: 10, threshold: 80, head: "HEAD" }).some((e) => e.includes("--max-files")));
  assert.ok(validateBudgets({ maxFiles: 10, maxMutants: 0, threshold: 80, head: "HEAD" }).some((e) => e.includes("--max-mutants")));
  assert.ok(validateBudgets({ maxFiles: 10, maxMutants: 10, threshold: 101, head: "HEAD" }).some((e) => e.includes("--threshold")));
  assert.ok(validateBudgets({ maxFiles: 10, maxMutants: 10, threshold: Number.NaN, head: "HEAD" }).some((e) => e.includes("--threshold")));
  assert.ok(validateBudgets({ maxFiles: 1.5, maxMutants: 10, threshold: 80, head: "HEAD" }).some((e) => e.includes("--max-files")));
});

test("classifyMutationRun: derives PASS/FAIL only from consistent parseable tool output", () => {
  const pass = classifyMutationRun({ spawnStatus: 0, stdout: JSON.stringify({ status: "PASS", passed: true, totalMutants: 3, mutationScore: 100, threshold: 80 }) });
  assert.equal(pass.status, "PASS");
  const fail = classifyMutationRun({ spawnStatus: 1, stdout: JSON.stringify({ status: "FAIL", passed: false, totalMutants: 3, mutationScore: 33.3, threshold: 80 }) });
  assert.equal(fail.status, "FAIL");
});

test("classifyMutationRun: never PASS on tool errors, zero mutants, or inconsistent exit codes", () => {
  assert.equal(classifyMutationRun({ spawnStatus: 1, stdout: "", stderr: "boom" }).status, "INCONCLUSIVE");
  assert.equal(classifyMutationRun({ spawnStatus: 0, stdout: "not json" }).status, "INCONCLUSIVE");
  assert.equal(classifyMutationRun({ spawnError: new Error("spawn ENOENT") }).status, "INCONCLUSIVE");
});

test("classifyMutationRun: rejects zero-mutant, skipped, unknown and mismatched reports", () => {
  for (const extra of [{ timeouts: 1 }, { mutationScore: 0 }, { mutationScore: null }, { threshold: -1 }]) {
    const stdout = JSON.stringify({ status: "PASS", passed: true, totalMutants: 2, mutationScore: 100, threshold: 80, ...extra });
    assert.equal(classifyMutationRun({ spawnStatus: 0, stdout }).status, "INCONCLUSIVE");
  }
  const zero = classifyMutationRun({ spawnStatus: 0, stdout: JSON.stringify({ status: "PASS", passed: true, totalMutants: 0, mutationScore: 100, threshold: 80 }) });
  assert.equal(zero.status, "INCONCLUSIVE");
  assert.equal(classifyMutationRun({ spawnStatus: 0, stdout: JSON.stringify({ status: "SKIPPED", passed: false, totalMutants: 2, mutationScore: 0, threshold: 80 }) }).status, "INCONCLUSIVE");
  assert.equal(classifyMutationRun({ spawnStatus: 0, stdout: JSON.stringify({ status: "PASS", passed: true, totalMutants: 2, mutationScore: 100, threshold: 80 }) }).status, "PASS");
  assert.equal(classifyMutationRun({ spawnStatus: 1, stdout: JSON.stringify({ status: "PASS", passed: true, totalMutants: 2, mutationScore: 100, threshold: 80 }) }).status, "INCONCLUSIVE");
  assert.equal(classifyMutationRun({ spawnStatus: 0, stdout: JSON.stringify({ status: "FAIL", passed: false, totalMutants: 2, mutationScore: 0, threshold: 80 }) }).status, "INCONCLUSIVE");
  assert.equal(classifyMutationRun({ spawnStatus: 0, stdout: JSON.stringify({ status: "PASS", passed: false, totalMutants: 2, mutationScore: 100, threshold: 80 }) }).status, "INCONCLUSIVE");
  assert.equal(classifyMutationRun({ spawnStatus: 0, stdout: JSON.stringify({ passed: true, totalMutants: 2, mutationScore: 100, threshold: 80 }) }).status, "INCONCLUSIVE");
});

test("runMutationTesting: zero mutants is INCONCLUSIVE, not a 100% PASS", () => {
  const root = createTempDir("mutation-zero-");
  try {
    const target = write(root, "plain.mjs", "export const answer = 42;\n");
    const res = runMutationTesting({ targetPath: target, testCmd: 'node -e "process.exit(0)"', threshold: 80, maxMutants: 5 });
    assert.equal(res.totalMutants, 0);
    assert.equal(res.status, "INCONCLUSIVE");
    assert.equal(res.passed, false);
  } finally {
    cleanup(root);
  }
});

test("CLI: legitimate no-target run is SKIPPED with exit 0", () => {
  const root = createTempDir("mutation-empty-");
  try {
    const proc = runGate(["--root", root, "--files", ""]);
    assert.equal(proc.status, 0, proc.stderr);
    assert.match(proc.stdout, /status=SKIPPED/);
    assert.doesNotMatch(proc.stdout, /status=PASS/);
    const nonMjs = runGate(["--root", root, "--files", "README.md"]);
    assert.equal(nonMjs.status, 0, nonMjs.stderr);
    assert.match(nonMjs.stdout, /status=SKIPPED/);
  } finally {
    cleanup(root);
  }
});

test("CLI: missing base ref is INCONCLUSIVE with nonzero exit, never PASS", () => {
  const root = createTempDir("mutation-nobase-");
  try {
    const proc = runGate(["--root", root]);
    assert.notEqual(proc.status, 0);
    assert.match(proc.stderr + proc.stdout, /status=INCONCLUSIVE/);
    assert.match(proc.stderr + proc.stdout, /no base ref resolvable/);
    const badBase = runGate(["--root", root, "--base", "no-such-ref"]);
    assert.notEqual(badBase.status, 0);
    assert.match(badBase.stderr + badBase.stdout, /status=INCONCLUSIVE/);
  } finally {
    cleanup(root);
  }
});

test("CLI: invalid budgets are INCONCLUSIVE with nonzero exit", () => {
  const root = makeFixture();
  try {
    const badFiles = runGate(["--root", root, "--files", "src/calc.mjs", "--max-files", "abc"]);
    assert.notEqual(badFiles.status, 0);
    assert.match(badFiles.stderr + badFiles.stdout, /status=INCONCLUSIVE/);
    assert.match(badFiles.stderr + badFiles.stdout, /--max-files/);
    const badThreshold = runGate(["--root", root, "--files", "src/calc.mjs", "--threshold", "101"]);
    assert.notEqual(badThreshold.status, 0);
    assert.match(badThreshold.stderr + badThreshold.stdout, /--threshold/);
  } finally {
    cleanup(root);
  }
});

test("CLI: more candidates than --max-files is INCONCLUSIVE before any evaluation, even on --dry-run", () => {
  const root = createTempDir("mutation-over-");
  try {
    const files = [];
    for (let i = 0; i < 11; i++) {
      write(root, `src/f${i}.mjs`, "export const x = 1;\n");
      files.push(`src/f${i}.mjs`);
    }
    const proc = runGate(["--root", root, "--files", files.join(","), "--max-files", "10"]);
    assert.notEqual(proc.status, 0);
    assert.match(proc.stderr + proc.stdout, /status=INCONCLUSIVE/);
    assert.match(proc.stderr + proc.stdout, /11 candidate file\(s\) exceed --max-files=10/);
    assert.doesNotMatch(proc.stdout, /status=PASS/);
    const dry = runGate(["--root", root, "--files", files.join(","), "--max-files", "10", "--dry-run"]);
    assert.notEqual(dry.status, 0);
    assert.match(dry.stderr + dry.stdout, /status=INCONCLUSIVE/);
  } finally {
    cleanup(root);
  }
});

test("CLI: missing matching suite is INCONCLUSIVE, no fake passing command", () => {
  const root = createTempDir("mutation-nosuite-");
  try {
    write(root, "src/orphan.mjs", "export function f(x) { return x === 1; }\n");
    const proc = runGate(["--root", root, "--files", "src/orphan.mjs"]);
    assert.notEqual(proc.status, 0);
    assert.match(proc.stdout + proc.stderr, /status=INCONCLUSIVE/);
    assert.match(proc.stdout + proc.stderr, /no matching test suite/);
  } finally {
    cleanup(root);
  }
});

test("CLI: explicitly listed missing file is INCONCLUSIVE", () => {
  const root = createTempDir("mutation-missing-");
  try {
    const proc = runGate(["--root", root, "--files", "src/nope.mjs"]);
    assert.notEqual(proc.status, 0);
    assert.match(proc.stderr + proc.stdout, /status=INCONCLUSIVE/);
    assert.match(proc.stderr + proc.stdout, /not found: src\/nope\.mjs/);
  } finally {
    cleanup(root);
  }
});

test("CLI: killed mutants PASS with exit 0 and restore the target file", () => {
  const root = makeFixture();
  try {
    const before = readFileSync(join(root, "src/calc.mjs"), "utf8");
    const proc = runGate(["--root", root, "--files", "src/calc.mjs", "--max-mutants", "3", "--threshold", "50"]);
    assert.equal(proc.status, 0, proc.stderr);
    assert.match(proc.stdout, /status=PASS/);
    assert.equal(readFileSync(join(root, "src/calc.mjs"), "utf8"), before);
  } finally {
    cleanup(root);
  }
});

test("CLI: surviving mutants are FAIL with nonzero exit", () => {
  const root = makeFixture({
    suiteBody: [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { inc } from "../../src/calc.mjs";',
      'test("inc returns a number", () => { assert.equal(typeof inc(1), "number"); });',
      "",
    ].join("\n"),
  });
  try {
    const proc = runGate(["--root", root, "--files", "src/calc.mjs", "--max-mutants", "3", "--threshold", "80"]);
    assert.equal(proc.status, 1);
    assert.match(proc.stdout + proc.stderr, /status=FAIL/);
  } finally {
    cleanup(root);
  }
});

test("CLI: red baseline suite is INCONCLUSIVE, not FAIL and not PASS", () => {
  const root = makeFixture({
    suiteBody: [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { inc } from "../../src/calc.mjs";',
      'test("deliberately red", () => { assert.equal(inc(1), 999); });',
      "",
    ].join("\n"),
  });
  try {
    const proc = runGate(["--root", root, "--files", "src/calc.mjs", "--max-mutants", "3", "--threshold", "50"]);
    assert.equal(proc.status, 1);
    assert.match(proc.stdout + proc.stderr, /status=INCONCLUSIVE/);
  } finally {
    cleanup(root);
  }
});

test("CLI: file with zero generated mutants is INCONCLUSIVE", () => {
  const root = createTempDir("mutation-nomut-");
  try {
    write(root, "src/plain.mjs", "export const answer = 42;\n");
    write(root, "tools/tests/plain.test.mjs", [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { answer } from "../../src/plain.mjs";',
      'test("answer", () => { assert.equal(answer, 42); });',
      "",
    ].join("\n"));
    const proc = runGate(["--root", root, "--files", "src/plain.mjs", "--max-mutants", "3"]);
    assert.equal(proc.status, 1);
    assert.match(proc.stdout + proc.stderr, /status=INCONCLUSIVE/);
    assert.match(proc.stdout + proc.stderr, /no mutants|evaluated no mutants/i);
  } finally {
    cleanup(root);
  }
});

test("CLI: --dry-run is SKIPPED exit 0, dedupes targets, and does not mutate files", () => {
  const root = makeFixture();
  try {
    const before = readFileSync(join(root, "src/calc.mjs"), "utf8");
    const proc = runGate(["--root", root, "--files", "src/calc.mjs,src/calc.mjs", "--dry-run"]);
    assert.equal(proc.status, 0, proc.stderr);
    assert.match(proc.stdout, /status=SKIPPED/);
    assert.match(proc.stdout, /dry-run/);
    assert.equal((proc.stdout.match(/^\s+- src\/calc\.mjs$/gm) ?? []).length, 1);
    assert.equal(readFileSync(join(root, "src/calc.mjs"), "utf8"), before);
  } finally {
    cleanup(root);
  }
});

function makeGitFixture() {
  const root = createTempDir("mutation-git-");
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, env: cleanEnv() });
  git("init", "-q");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  write(root, "src/calc.mjs", "export function inc(x) { return x + 1; }\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  write(root, "src/calc.mjs", "export function inc(x) { return x + 2; }\n");
  git("add", "-A");
  git("commit", "-q", "-m", "change");
  return root;
}

test("CLI: git diff failure via bad --head is INCONCLUSIVE with nonzero exit", () => {
  const root = makeGitFixture();
  try {
    const proc = runGate(["--root", root, "--base", "HEAD~1", "--head", "no-such-ref"]);
    assert.notEqual(proc.status, 0);
    assert.match(proc.stderr + proc.stdout, /status=INCONCLUSIVE/);
    assert.match(proc.stderr + proc.stdout, /git diff failed/);
  } finally {
    cleanup(root);
  }
});

test("CLI: empty git diff is legitimate SKIPPED with exit 0", () => {
  const root = makeGitFixture();
  try {
    const proc = runGate(["--root", root, "--base", "HEAD", "--head", "HEAD"]);
    assert.equal(proc.status, 0, proc.stderr);
    assert.match(proc.stdout, /status=SKIPPED/);
    assert.doesNotMatch(proc.stdout, /status=PASS/);
  } finally {
    cleanup(root);
  }
});

test("CLI: --help exits 0 and documents exit codes", () => {
  const proc = runGate(["--help"]);
  assert.equal(proc.status, 0);
  assert.match(proc.stdout, /INCONCLUSIVE/);
  assert.match(proc.stdout, /SKIPPED/);
});
