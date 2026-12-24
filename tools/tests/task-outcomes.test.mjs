import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { claimTask, completeTask, releaseTask, contextPacket } from "../workflow/claims.mjs";

function fixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "outcomes-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, "openspec/changes/demo");
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "manifest.md"), "| R01 | returns 42 |\n| R02 | no negative results |\n");
  const contract = {
    schemaVersion: 2, change: "demo", requirements: ["R01", "R02"], files: ["answer"],
    goal: "Return the answer", acceptance: [{ requirement: "R01", check: 1 }],
    invariants: [{ requirement: "R02", check: 2 }], budget: { attempts: 3, contextResets: 1 },
    checks: ["v === 42", "v >= 0"].map(condition => [process.execPath, "-e",
      `const fs=require('node:fs');const v=Number(fs.readFileSync('answer'));if(!(${condition})){console.error(fs.readFileSync('detail','utf8'));process.exit(1)}`]),
    ...overrides,
  };
  writeFileSync(join(root, "contract.json"), JSON.stringify(contract));
  writeFileSync(join(root, "answer"), "0");
  writeFileSync(join(root, "detail"), "private-output");
  const claim = owner => claimTask(root, "answer", owner, "contract.json");
  const context = () => contextPacket(root, { change: "demo", task: "answer" });
  const complete = token => completeTask(root, "answer", token);
  return { root, claim, context, complete };
}

test("goal contracts reject empty goals, missing links, duplicate bindings and unbounded budgets", t => {
  for (const invalid of [{ goal: " " }, { invariants: [] }, { invariants: [{ requirement: "R02", check: 3 }] },
    { invariants: [{ requirement: "R01", check: 2 }] }, { budget: { attempts: 2, contextResets: 2 } }]) {
    assert.throws(() => fixture(t, invalid).claim("a"), { code: "ECONTRACT" });
  }
});

test("same failure fences retries, new owner can finish with the last attempt and no leaked logs", t => {
  const { root, claim, complete, context } = fixture(t);
  const { token } = claim("old-worker");
  assert.throws(() => complete(token), /recovery: retry/);
  assert.throws(() => complete(token), /fresh-context/);
  writeFileSync(join(root, "answer"), "42");
  assert.throws(() => complete(token), { code: "ERECOVERY" });
  releaseTask(root, "answer", token);
  assert.throws(() => claim("old-worker"), { code: "ERECOVERY" });
  const next = claim("new-worker");
  const packet = context();
  assert.equal(packet.recovery.remaining, 1);
  assert.equal(packet.recovery.resetsLeft, 0);
  assert.equal(packet.requirements.length, 2);
  assert.doesNotMatch(JSON.stringify(packet), /private-output|old-worker|token|history/);
  assert.doesNotMatch(readFileSync(join(root, ".workflow/claims/answer.json"), "utf8"), /private-output/);
  assert.throws(() => complete(token), { code: "ETOKEN" });
  assert.equal(complete(next.token).completion.checks.length, 2);
});

test("different diagnostic does not force a restart, exhaustion survives release", t => {
  const { root, claim, complete, context } = fixture(t);
  const { token } = claim("a");
  for (const detail of ["one", "two", "three"]) {
    writeFileSync(join(root, "detail"), detail);
    assert.throws(() => complete(token), { code: "ECHECKFAILED" });
    assert.equal(context().recovery.action, detail === "three" ? "escalate" : "retry");
  }
  releaseTask(root, "answer", token);
  assert.throws(() => claim("b"), { code: "ERECOVERY" });
});

for (const [kind, expected] of [["regression", "diagnose"], ["oracle-reject", "fresh-context"], ["spec-error", "revise-spec"]]) {
  test(`CLI: ${kind} requires holder proof and routes to ${expected}`, t => {
    const { root, claim, complete, context } = fixture(t);
    const { token } = claim("a");
    const report = proof => spawnSync(process.execPath, [fileURLToPath(new URL("../workflow.mjs", import.meta.url)),
      "report-failure", "--root", root, "--task", "answer", "--token", proof, "--kind", kind, "--requirement", "R01"], { encoding: "utf8" });
    assert.notEqual(report("wrong").status, 0);
    assert.equal(context().recovery.remaining, 3);
    if (kind !== "spec-error") assert.equal(report(token).status, 0);
    const result = report(token);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).recovery.action, expected);
    assert.throws(() => complete(token), { code: "ERECOVERY" });
  });
}
