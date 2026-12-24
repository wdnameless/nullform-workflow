import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

const WORKFLOW = join(fileURLToPath(new URL(".", import.meta.url)), "..", "workflow.mjs");

test("workflow ask/answered: the wait is recorded and the working clock stops", () => {
  const root = mkdtempSync(join(tmpdir(), "ask-cli-"));
  const run = (...args) => execFileSync(process.execPath, [WORKFLOW, ...args, "--root", root], { encoding: "utf8", stdio: "pipe" });
  try {
    run("start", "--tier", "T1", "--task", "probe");
    run("ask", "briefing", "--note", "round one");
    const mid = JSON.parse(execFileSync(process.execPath, ["-e", `
      const s = require(${JSON.stringify(join(root, ".workflow", "state.json"))});
      process.stdout.write(JSON.stringify({ waiting: s.waiting, waits: s.waits || [] }));
    `], { encoding: "utf8" }));
    assert.equal(mid.waiting.kind, "briefing");
    assert.equal(mid.waiting.note, "round one");
    assert.equal(mid.waits.length, 0, "an open wait is not yet an interval");

    run("answered");
    const after = JSON.parse(execFileSync(process.execPath, ["-e", `
      const s = require(${JSON.stringify(join(root, ".workflow", "state.json"))});
      process.stdout.write(JSON.stringify({ waiting: s.waiting ?? null, waits: s.waits || [] }));
    `], { encoding: "utf8" }));
    assert.equal(after.waiting, null);
    assert.equal(after.waits.length, 1);
    assert.equal(after.waits[0].kind, "briefing");
    assert.ok(after.waits[0].durationMs >= 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workflow ask: a repeated ask keeps the original start, and an unknown kind is refused", () => {
  const root = mkdtempSync(join(tmpdir(), "ask-cli2-"));
  const run = (...args) => execFileSync(process.execPath, [WORKFLOW, ...args, "--root", root], { encoding: "utf8", stdio: "pipe" });
  const state = () => JSON.parse(execFileSync(process.execPath, ["-e", `
    process.stdout.write(JSON.stringify(require(${JSON.stringify(join(root, ".workflow", "state.json"))})));
  `], { encoding: "utf8" }));
  try {
    run("start", "--tier", "T1", "--task", "probe");
    run("ask", "plan", "--note", "first");
    const first = state().waiting.from;
    run("ask", "plan", "--note", "repeated");
    assert.equal(state().waiting.from, first, "a repeated note must not reset the clock the human is measured against");

    assert.throws(() => execFileSync(process.execPath, [WORKFLOW, "ask", "nonsense", "--root", root], { encoding: "utf8", stdio: "pipe" }),
      /Command failed/, "an unknown kind is a usage error, not a new state");
    assert.equal(state().waiting.kind, "plan", "the refused call did not change the state");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workflow answered: with nothing waiting it is a no-op, not an error", () => {
  const root = mkdtempSync(join(tmpdir(), "ask-cli3-"));
  try {
    execFileSync(process.execPath, [WORKFLOW, "start", "--tier", "T1", "--task", "probe", "--root", root], { encoding: "utf8", stdio: "pipe" });
    const out = execFileSync(process.execPath, [WORKFLOW, "answered", "--root", root], { encoding: "utf8", stdio: "pipe" });
    assert.match(out, /nothing was waiting/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
