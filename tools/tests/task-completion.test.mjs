import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, watch } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  claimTask,
  releaseTask,
  readClaim,
  isClaimed,
  completeTask,
  isCompleted,
  runClaimCommand,
} from "../workflow/claims.mjs";

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "task-completion-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(t, overrides = {}) {
  const root = sandbox(t);
  const changeDir = join(root, "openspec", "changes", "demo");
  mkdirSync(changeDir, { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "logic.mjs"), "export const value = 42;\n");
  writeFileSync(join(changeDir, "manifest.md"), "| ID | Quote |\n| R01 | deliver verified completion |\n| R02 | refuse bypass |\n");
  const contract = {
    schemaVersion: 1,
    change: "demo",
    requirements: ["R01"],
    files: ["src/logic.mjs"],
    checks: [[process.execPath, "-e", "process.exit(0)"]],
    ...overrides,
  };
  const contractPath = "contract.json";
  writeFileSync(join(root, contractPath), JSON.stringify(contract, null, 2));
  return { root, changeDir, contract, contractPath };
}

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const claimFile = (root, task = "worker-task") => join(root, ".workflow", "claims", `${task}.json`);

test("successful check executes once and exact repeat returns retained receipt without rerun", (t) => {
  const f = fixture(t);
  const countFile = join(f.root, "check-counter.txt");
  // Check script appends '1' to countFile outside scoped files
  const checkScript = `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(countFile)}, '1');`;
  f.contract.checks = [[process.execPath, "-e", checkScript]];
  writeFileSync(join(f.root, f.contractPath), JSON.stringify(f.contract, null, 2));

  const claim = claimTask(f.root, "worker-task", "agent-a", f.contractPath);
  assert.equal(existsSync(countFile), false);
  assert.equal(isClaimed(f.root, "worker-task"), true);
  assert.equal(isCompleted(f.root, "worker-task"), false);

  const receipt = completeTask(f.root, "worker-task", claim.token);
  assert.equal(receipt.task, "worker-task");
  assert.equal(receipt.owner, "agent-a");
  assert.equal(receipt.token, undefined, "Token must never be disclosed outside acquisition");
  assert.equal(receipt.completion.disposition, "completed");
  assert.equal(receipt.completion.checks.length, 1);
  assert.equal(receipt.completion.checks[0].exitCode, 0);
  assert.ok(receipt.completion.totalDurationMs >= 0);
  assert.ok(Number.isFinite(Date.parse(receipt.endsAt)));
  assert.equal(receipt.endsAt, receipt.completion.completedAt);
  assert.equal(readFileSync(countFile, "utf8"), "1", "Check must execute exactly once");

  assert.equal(isClaimed(f.root, "worker-task"), false);
  assert.equal(isCompleted(f.root, "worker-task"), true);

  // Exact repeat completion returns same retained receipt and does not rerun check
  const repeat = completeTask(f.root, "worker-task", claim.token);
  assert.deepEqual(repeat, receipt);
  assert.equal(readFileSync(countFile, "utf8"), "1", "Check must not rerun on exact repeat");
});

test("duplicate completed claim or release refuses permanently even under changed contract", (t) => {
  const f = fixture(t);
  const claim = claimTask(f.root, "worker-task", "agent-a", f.contractPath);
  completeTask(f.root, "worker-task", claim.token);

  // Attempting to re-claim same task ID refuses with ECLAIMED
  assert.throws(
    () => claimTask(f.root, "worker-task", "agent-b", f.contractPath),
    (err) => err.code === "ECLAIMED" || err.code === 409
  );

  // Attempting to re-claim with a completely new/changed contract still refuses
  const changedContract = {
    schemaVersion: 1,
    change: "demo",
    requirements: ["R02"],
    files: ["src/other.mjs"],
    checks: [[process.execPath, "-e", "process.exit(0)"]],
  };
  mkdirSync(join(f.root, "src"), { recursive: true });
  writeFileSync(join(f.root, "src", "other.mjs"), "export const other = 1;\n");
  writeFileSync(join(f.root, "new-contract.json"), JSON.stringify(changedContract, null, 2));
  assert.throws(
    () => claimTask(f.root, "worker-task", "agent-b", "new-contract.json"),
    (err) => err.code === "ECLAIMED" || err.code === 409
  );

  // Attempting to release a completed task refuses with EENDED
  assert.throws(
    () => releaseTask(f.root, "worker-task", claim.token),
    (err) => err.code === "EENDED"
  );
  assert.throws(
    () => releaseTask(f.root, "worker-task", "wrong-token"),
    (err) => err.code === "EENDED" || err.code === "ETOKEN"
  );
});

test("failed unknown or timing-out check results fail closed and leave claim uncompleted", (t) => {
  // Case 1: Nonzero exit code
  {
    const f = fixture(t, { checks: [[process.execPath, "-e", "process.exit(1)"]] });
    const claim = claimTask(f.root, "fail-exit", "agent-a", f.contractPath);
    assert.throws(
      () => completeTask(f.root, "fail-exit", claim.token),
      (err) => err.code === "ECHECKFAILED"
    );
    const stored = readClaim(f.root, "fail-exit");
    assert.equal(stored.endsAt, null);
    assert.equal(stored.completion, null);
    assert.equal(isCompleted(f.root, "fail-exit"), false);
  }

  // Case 2: Unknown check command (ENOENT)
  {
    const f = fixture(t, { checks: [["nonexistent-binary-command-xyz-9876"]] });
    const claim = claimTask(f.root, "fail-unknown", "agent-a", f.contractPath);
    assert.throws(
      () => completeTask(f.root, "fail-unknown", claim.token),
      (err) => err.code === "ENOENT"
    );
    const stored = readClaim(f.root, "fail-unknown");
    assert.equal(stored.endsAt, null);
    assert.equal(stored.completion, null);
  }

  // Case 3: Check times out
  {
    const f = fixture(t, { checks: [[process.execPath, "-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 2000)"]] });
    const claim = claimTask(f.root, "fail-timeout", "agent-a", f.contractPath);
    const started = Date.now();
    assert.throws(
      () => completeTask(f.root, "fail-timeout", claim.token, { totalTimeoutMs: 100 }),
      (err) => err.code === "ETIMEOUT"
    );
    assert.ok(Date.now() - started < 1500, "Deadline must terminate a check that ignores SIGTERM");
    const stored = readClaim(f.root, "fail-timeout");
    assert.equal(stored.endsAt, null);
    assert.equal(stored.completion, null);
  }

  // Case 4: Output bounds exceeded
  {
    const f = fixture(t, { checks: [[process.execPath, "-e", "process.stdout.write('a'.repeat(2048))"]] });
    const claim = claimTask(f.root, "fail-bounds", "agent-a", f.contractPath);
    assert.throws(
      () => completeTask(f.root, "fail-bounds", claim.token, { maxOutputBytes: 512 }),
      (err) => err.code === "EBOUNDS"
    );
    const stored = readClaim(f.root, "fail-bounds");
    assert.equal(stored.endsAt, null);
    assert.equal(stored.completion, null);
  }

  // Case 5: Stderr output bounds exceeded
  {
    const f = fixture(t, { checks: [[process.execPath, "-e", "process.stderr.write('b'.repeat(2048))"]] });
    const claim = claimTask(f.root, "fail-bounds-stderr", "agent-a", f.contractPath);
    assert.throws(
      () => completeTask(f.root, "fail-bounds-stderr", claim.token, { maxOutputBytes: 512 }),
      (err) => err.code === "EBOUNDS"
    );
    const stored = readClaim(f.root, "fail-bounds-stderr");
    assert.equal(stored.endsAt, null);
    assert.equal(stored.completion, null);
  }
});

test("mutation of contract manifest or scoped source refuses completion", (t) => {
  // Case 1: Contract mutated before completion
  {
    const f = fixture(t);
    const claim = claimTask(f.root, "mutate-contract", "agent-a", f.contractPath);
    writeFileSync(join(f.root, f.contractPath), JSON.stringify({ ...f.contract, change: "other" }));
    assert.throws(
      () => completeTask(f.root, "mutate-contract", claim.token),
      (err) => err.code === "ECONTRACT"
    );
  }

  // Case 2: Manifest mutated before completion
  {
    const f = fixture(t);
    const claim = claimTask(f.root, "mutate-manifest", "agent-a", f.contractPath);
    writeFileSync(join(f.changeDir, "manifest.md"), "| ID | Quote |\n| R01 | changed quote |\n");
    assert.throws(
      () => completeTask(f.root, "mutate-manifest", claim.token),
      (err) => err.code === "ECONTRACT"
    );
  }

  // Case 3: Scoped source mutated during check execution
  {
    const f = fixture(t);
    // Check script tampers with the scoped product file src/logic.mjs
    const tamperScript = `import { writeFileSync } from 'node:fs'; writeFileSync('src/logic.mjs', 'tampered');`;
    f.contract.checks = [[process.execPath, "-e", tamperScript]];
    writeFileSync(join(f.root, f.contractPath), JSON.stringify(f.contract, null, 2));

    const claim = claimTask(f.root, "mutate-source", "agent-a", f.contractPath);
    assert.throws(
      () => completeTask(f.root, "mutate-source", claim.token),
      (err) => err.code === "ECLAIMSTATE"
    );
    const stored = readClaim(f.root, "mutate-source");
    assert.equal(stored.endsAt, null);
    assert.equal(stored.completion, null);
  }

  // Case 4: Scoped source mutated after completion prevents retained repeat verification
  {
    const f = fixture(t);
    const claim = claimTask(f.root, "mutate-after", "agent-a", f.contractPath);
    completeTask(f.root, "mutate-after", claim.token);
    // Modify scoped file after completion
    writeFileSync(join(f.root, "src", "logic.mjs"), "export const value = 999;\n");
    assert.throws(
      () => completeTask(f.root, "mutate-after", claim.token),
      (err) => err.code === "ECLAIMSTATE"
    );
  }
});

test("stale and mismatched tokens fail closed", (t) => {
  const f = fixture(t);
  const first = claimTask(f.root, "token-fenced", "agent-a", f.contractPath);
  releaseTask(f.root, "token-fenced", first.token);

  const second = claimTask(f.root, "token-fenced", "agent-b", f.contractPath);
  assert.notEqual(second.token, first.token);

  // Stale token from generation 1 fails
  assert.throws(
    () => completeTask(f.root, "token-fenced", first.token),
    (err) => err.code === "ETOKEN"
  );

  // Invalid token format fails
  assert.throws(
    () => completeTask(f.root, "token-fenced", "not-a-token"),
    (err) => err.code === "ETOKEN"
  );

  // Complete with active generation 2 token succeeds
  const receipt = completeTask(f.root, "token-fenced", second.token);
  assert.equal(receipt.generation, 2);

  // Stale token on completed task still fails
  assert.throws(
    () => completeTask(f.root, "token-fenced", first.token),
    (err) => err.code === "ETOKEN"
  );
});

test("schema 2 backward compatibility allows safe reading and reclaiming of released records without inferring completion", (t) => {
  const f = fixture(t);
  const initial = claimTask(f.root, "legacy-task", "agent-legacy", f.contractPath);
  releaseTask(f.root, "legacy-task", initial.token);

  // Strip the completion property from the serialized file to simulate pre-existing schema 2 on disk
  const storedRaw = JSON.parse(readFileSync(claimFile(f.root, "legacy-task"), "utf8"));
  assert.ok(Object.hasOwn(storedRaw, "completion"));
  delete storedRaw.completion;
  writeFileSync(claimFile(f.root, "legacy-task"), JSON.stringify(storedRaw, null, 2));

  // Reading legacy released record succeeds, completion is null, not inferred completed
  const read = readClaim(f.root, "legacy-task");
  assert.equal(read.task, "legacy-task");
  assert.equal(read.completion, null);
  assert.equal(isCompleted(f.root, "legacy-task"), false);
  assert.equal(isClaimed(f.root, "legacy-task"), false);

  // Released legacy record can be reclaimed as generation 2 (resumable)
  const reclaimed = claimTask(f.root, "legacy-task", "agent-new", f.contractPath);
  assert.equal(reclaimed.generation, 2);
  assert.equal(reclaimed.completion, null);
  assert.equal(isClaimed(f.root, "legacy-task"), true);

  // New generation can now be completed with verified check
  const completed = completeTask(f.root, "legacy-task", reclaimed.token);
  assert.equal(completed.completion.disposition, "completed");
  assert.equal(isCompleted(f.root, "legacy-task"), true);
});

test("concurrency and crash-held transitions fail closed with ECLAIMBUSY", (t) => {
  const f = fixture(t);
  const claim = claimTask(f.root, "held-task", "agent-a", f.contractPath);

  // Manually hold transition lock to simulate collision or crashed writer
  const lockDir = join(f.root, ".workflow", "claims.lock");
  mkdirSync(lockDir);

  assert.throws(
    () => completeTask(f.root, "held-task", claim.token),
    (err) => err.code === "ECLAIMBUSY"
  );
  assert.throws(
    () => readClaim(f.root, "held-task"),
    (err) => err.code === "ECLAIMBUSY"
  );
  assert.throws(
    () => claimTask(f.root, "other-task", "agent-b", f.contractPath),
    (err) => err.code === "ECLAIMBUSY"
  );

  // After explicit reconciliation (clearing lock), transition succeeds
  rmSync(lockDir, { recursive: true });
  const receipt = completeTask(f.root, "held-task", claim.token);
  assert.equal(receipt.completion.disposition, "completed");
});

test("multiple scoped files and checks are verified and snapshotted", (t) => {
  const root = sandbox(t);
  const changeDir = join(root, "openspec", "changes", "demo");
  mkdirSync(changeDir, { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.mjs"), "export const a = 1;\n");
  writeFileSync(join(root, "src", "b.mjs"), "export const b = 2;\n");
  writeFileSync(join(changeDir, "manifest.md"), "| ID | Quote |\n| R01 | multi check |\n");

  const contract = {
    schemaVersion: 1,
    change: "demo",
    requirements: ["R01"],
    files: ["src/a.mjs", "src/b.mjs"],
    checks: [
      [process.execPath, "-e", "process.exit(0)"],
      [process.execPath, "-e", "process.exit(0)"],
    ],
  };
  writeFileSync(join(root, "contract.json"), JSON.stringify(contract, null, 2));

  const claim = claimTask(root, "multi-task", "agent-m", "contract.json");
  const receipt = completeTask(root, "multi-task", claim.token);
  assert.equal(receipt.completion.checks.length, 2);
  assert.equal(receipt.completion.fileDigests.length, 2);
  assert.equal(receipt.completion.fileDigests[0].path, "src/a.mjs");
  assert.equal(receipt.completion.fileDigests[1].path, "src/b.mjs");
  assert.equal(receipt.completion.fileDigests[0].digest, digest(readFileSync(join(root, "src", "a.mjs"))));
  assert.equal(receipt.completion.fileDigests[1].digest, digest(readFileSync(join(root, "src", "b.mjs"))));
});

test("secret-bearing command failures sanitize error messages and never disclose secrets or tokens", (t) => {
  const secretToken = "super-secret-auth-token-XYZ9876";
  const secretArg = "secret-argv-parameter-12345";
  const secretOutput = "secret-stream-output-leak-55555";
  const secretCmd = "secret-command-binary-name-77777";

  // Case 1: Secret in command name (ENOENT)
  {
    const f = fixture(t, { checks: [[secretCmd]] });
    const claim = claimTask(f.root, "sec-cmd", "agent-a", f.contractPath);
    let capturedErr;
    assert.throws(
      () => completeTask(f.root, "sec-cmd", claim.token),
      (err) => {
        capturedErr = err;
        return err.code === "ENOENT";
      }
    );
    assert.equal(capturedErr.message.includes(secretCmd), false, "ENOENT error message must not echo command name");
    assert.equal(capturedErr.message, "Task check command not found");

    // CLI consumer visibility: runClaimCommand must not leak command name to stderr
    const errors = [];
    const origError = console.error;
    console.error = (msg) => errors.push(msg);
    try {
      const code = runClaimCommand("complete", f.root, { task: "sec-cmd", token: claim.token, root: f.root });
      assert.notEqual(code, 0);
      assert.equal(errors.join(" ").includes(secretCmd), false, "CLI stderr must not echo secret command name");
    } finally {
      console.error = origError;
    }
  }

  // Case 2: Secret in argv arguments (non-zero exit)
  {
    const f = fixture(t, { checks: [[process.execPath, "-e", "process.exit(2)", secretArg]] });
    const claim = claimTask(f.root, "sec-arg", "agent-a", f.contractPath);
    let capturedErr;
    assert.throws(
      () => completeTask(f.root, "sec-arg", claim.token),
      (err) => {
        capturedErr = err;
        return err.code === "ECHECKFAILED";
      }
    );
    assert.equal(capturedErr.message.includes(secretArg), false, "ECHECKFAILED error message must not echo argv");
    assert.equal(capturedErr.message, "Task check failed with exit code 2");

    // CLI consumer visibility
    const errors = [];
    const origError = console.error;
    console.error = (msg) => errors.push(msg);
    try {
      const code = runClaimCommand("complete", f.root, { task: "sec-arg", token: claim.token, root: f.root });
      assert.notEqual(code, 0);
      assert.equal(errors.join(" ").includes(secretArg), false, "CLI stderr must not echo secret argv");
    } finally {
      console.error = origError;
    }
  }

  // Case 3: Secret in stdout/stderr output during fallback or execution failure
  {
    const checkScript = `console.error(${JSON.stringify(secretOutput)}); process.exit(1);`;
    const f = fixture(t, { checks: [[process.execPath, "-e", checkScript]] });
    const claim = claimTask(f.root, "sec-out", "agent-a", f.contractPath);
    let capturedErr;
    assert.throws(
      () => completeTask(f.root, "sec-out", claim.token),
      (err) => {
        capturedErr = err;
        return err.code === "ECHECKFAILED";
      }
    );
    assert.equal(capturedErr.message.includes(secretOutput), false, "error message must not echo stdout/stderr output");

    // CLI consumer visibility
    const errors = [];
    const origError = console.error;
    console.error = (msg) => errors.push(msg);
    try {
      const code = runClaimCommand("complete", f.root, { task: "sec-out", token: claim.token, root: f.root });
      assert.notEqual(code, 0);
      assert.equal(errors.join(" ").includes(secretOutput), false, "CLI stderr must not echo secret stdout/stderr");
    } finally {
      console.error = origError;
    }
  }

  // Case 4: Secret in bounds-exceeded check
  {
    const checkScript = `process.stdout.write(${JSON.stringify(secretToken)} + 'x'.repeat(2048));`;
    const f = fixture(t, { checks: [[process.execPath, "-e", checkScript]] });
    const claim = claimTask(f.root, "sec-bounds", "agent-a", f.contractPath);
    let capturedErr;
    assert.throws(
      () => completeTask(f.root, "sec-bounds", claim.token, { maxOutputBytes: 512 }),
      (err) => {
        capturedErr = err;
        return err.code === "EBOUNDS";
      }
    );
    assert.equal(capturedErr.message.includes(secretToken), false, "EBOUNDS error must not echo secret content");
    assert.equal(capturedErr.message, "Task check output exceeded maximum buffer bound");
  }
});

test("completion options enforce finite upper bounds and reject invalid supplied values", (t) => {
  const f = fixture(t);
  const claim = claimTask(f.root, "opt-task", "agent-a", f.contractPath);

  // Upper bound totalTimeoutMs > 60_000
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, { totalTimeoutMs: 60_001 }),
    (err) => err.code === "EARGS"
  );
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, { totalTimeoutMs: 120_000 }),
    (err) => err.code === "EARGS"
  );

  // Invalid totalTimeoutMs (non-positive, non-integer, non-number)
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, { totalTimeoutMs: 0 }),
    (err) => err.code === "EARGS"
  );
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, { totalTimeoutMs: -10 }),
    (err) => err.code === "EARGS"
  );
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, { totalTimeoutMs: "fast" }),
    (err) => err.code === "EARGS"
  );

  // Upper bound maxOutputBytes > 64 * 1024
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, { maxOutputBytes: 64 * 1024 + 1 }),
    (err) => err.code === "EARGS"
  );
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, { maxOutputBytes: 100_000 }),
    (err) => err.code === "EARGS"
  );

  // Invalid maxOutputBytes (non-positive, non-integer)
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, { maxOutputBytes: 0 }),
    (err) => err.code === "EARGS"
  );
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, { maxOutputBytes: -1024 }),
    (err) => err.code === "EARGS"
  );
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, { maxOutputBytes: 1024.5 }),
    (err) => err.code === "EARGS"
  );

  // Unknown option keys or invalid options type
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, { arbitraryOption: true }),
    (err) => err.code === "EARGS"
  );
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, null),
    (err) => err.code === "EARGS"
  );
  assert.throws(
    () => completeTask(f.root, "opt-task", claim.token, "not-an-object"),
    (err) => err.code === "EARGS"
  );

  // Valid small option values pass and execute
  const receipt = completeTask(f.root, "opt-task", claim.token, { totalTimeoutMs: 5000, maxOutputBytes: 1024 });
  assert.equal(receipt.completion.disposition, "completed");
});

test("validateCompletion enforces safe timings typed paths and saved fd.path matching contract files", (t) => {
  const f = fixture(t);
  const claim = claimTask(f.root, "validate-task", "agent-a", f.contractPath);
  completeTask(f.root, "validate-task", claim.token);

  const rawPath = claimFile(f.root, "validate-task");
  const validSnapshot = JSON.parse(readFileSync(rawPath, "utf8"));

  const testCorruptedField = (modifier) => {
    const corrupted = JSON.parse(JSON.stringify(validSnapshot));
    modifier(corrupted);
    writeFileSync(rawPath, JSON.stringify(corrupted, null, 2));
    assert.throws(
      () => readClaim(f.root, "validate-task"),
      (err) => {
        assert.notEqual(err.name, "TypeError", "Corrupted completion record must not throw unhandled TypeError");
        return err.code === "ECLAIMSTATE";
      }
    );
  };

  // totalDurationMs corrupted: negative, null, string, float
  testCorruptedField((r) => { r.completion.totalDurationMs = -1; });
  testCorruptedField((r) => { r.completion.totalDurationMs = null; });
  testCorruptedField((r) => { r.completion.totalDurationMs = "100"; });
  testCorruptedField((r) => { r.completion.totalDurationMs = 1.5; });

  // check durationMs corrupted
  testCorruptedField((r) => { r.completion.checks[0].durationMs = -1; });
  testCorruptedField((r) => { r.completion.checks[0].durationMs = null; });
  testCorruptedField((r) => { r.completion.checks[0].durationMs = "fast"; });

  // fileIdentities entry null / non-string (must not trigger TypeError in samePath / path.resolve)
  testCorruptedField((r) => { r.completion.fileIdentities[0] = null; });
  testCorruptedField((r) => { r.completion.fileIdentities[0] = 12345; });
  testCorruptedField((r) => { r.completion.fileIdentities[0] = ""; });

  // fileDigests identity entry null / non-string (must not trigger TypeError in samePath)
  testCorruptedField((r) => { r.completion.fileDigests[0].identity = null; });
  testCorruptedField((r) => { r.completion.fileDigests[0].identity = 12345; });
  testCorruptedField((r) => { r.completion.fileDigests[0].identity = ""; });

  // fileDigests path entry does not match contract.files[i]
  testCorruptedField((r) => { r.completion.fileDigests[0].path = "src/other-unscoped.mjs"; });
  testCorruptedField((r) => { r.completion.fileDigests[0].path = null; });
  testCorruptedField((r) => { r.completion.fileDigests[0].path = 42; });

  // fileDigests digest corrupted
  testCorruptedField((r) => { r.completion.fileDigests[0].digest = "not-a-valid-sha256-hash"; });

  // check argv corrupted
  testCorruptedField((r) => { r.completion.checks[0].argv = null; });
  testCorruptedField((r) => { r.completion.checks[0].argv = ["different-check"]; });
  testCorruptedField((r) => { r.completion.checks[0].exitCode = 1; });

  // Restoring valid snapshot allows reading again
  writeFileSync(rawPath, JSON.stringify(validSnapshot, null, 2));
  const restored = readClaim(f.root, "validate-task");
  assert.equal(restored.completion.disposition, "completed");
});

test("real process concurrency and interruption leaves held authority and refuses new complete without rerunning commands", async (t) => {
  const f = fixture(t);
  const counterFile = join(f.root, "check-run.count");
  const markerFile = join(f.root, "check-started.marker");

  // Check script appends to counterFile, writes markerFile to signal start, then waits
  const checkScriptPath = join(f.root, "check-runner.mjs");
  const pidFile = join(f.root, "check.pid");
  const stopFile = join(f.root, "check.stop");
  const checkCode = [
    "import { appendFileSync, writeFileSync, existsSync } from 'node:fs';",
    `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    `appendFileSync(${JSON.stringify(counterFile)}, '1');`,
    `writeFileSync(${JSON.stringify(markerFile)}, 'started');`,
    "const timer = setInterval(() => {",
    `  if (existsSync(${JSON.stringify(stopFile)})) {`,
    "    clearInterval(timer);",
    "    process.exit(0);",
    "  }",
    "}, 50);",
    "setTimeout(() => { clearInterval(timer); process.exit(0); }, 10000);",
  ].join("\n");
  writeFileSync(checkScriptPath, checkCode);
  f.contract.checks = [[process.execPath, checkScriptPath]];
  writeFileSync(join(f.root, f.contractPath), JSON.stringify(f.contract, null, 2));

  const claim = claimTask(f.root, "interrupted-task", "agent-a", f.contractPath);
  assert.equal(isClaimed(f.root, "interrupted-task"), true);
  assert.equal(existsSync(counterFile), false);
  assert.equal(existsSync(markerFile), false);

  const claimsModule = fileURLToPath(new URL("../workflow/claims.mjs", import.meta.url));
  const claimsModuleUrl = pathToFileURL(claimsModule).href;
  const childScript = `
    import { completeTask } from ${JSON.stringify(claimsModuleUrl)};
    try {
      completeTask(${JSON.stringify(f.root)}, 'interrupted-task', ${JSON.stringify(claim.token)});
    } catch {
      process.exit(1);
    }
  `;

  const child = spawn(process.execPath, ["-e", childScript], {
    cwd: f.root,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  t.after(() => {
    try { writeFileSync(stopFile, "stop"); } catch {}
    try { child.kill("SIGKILL"); } catch {}
    try {
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        if (pid) process.kill(pid, "SIGKILL");
      }
    } catch {}
  });

  // Deterministic wait for the check execution to begin (marker written)
  await new Promise((resolve, reject) => {
    if (existsSync(markerFile)) return resolve();
    const timer = setTimeout(() => {
      try { watcher.close(); } catch {}
      reject(new Error("Timeout waiting for check to start"));
    }, 10000);
    const watcher = watch(f.root, () => {
      if (existsSync(markerFile)) {
        clearTimeout(timer);
        try { watcher.close(); } catch {}
        resolve();
      }
    });
  });

  assert.equal(existsSync(markerFile), true);
  assert.equal(readFileSync(counterFile, "utf8"), "1", "Check must have executed once");

  // Kill completing child while it is executing the check
  child.kill("SIGKILL");
  await new Promise((resolve) => {
    child.once("close", resolve);
  });
  try { writeFileSync(stopFile, "stop"); } catch {}
  if (existsSync(pidFile)) {
    try {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (pid) process.kill(pid, "SIGKILL");
    } catch {}
  }

  // Verify transition lock is held on disk
  const lockDir = join(f.root, ".workflow", "claims.lock");
  assert.equal(existsSync(lockDir), true, "Claims transition lock must remain held after killed child");

  // A new complete must refuse the held authority with ECLAIMBUSY
  assert.throws(
    () => completeTask(f.root, "interrupted-task", claim.token),
    (err) => err.code === "ECLAIMBUSY"
  );

  // Commands must NOT be rerun when authority is held
  assert.equal(readFileSync(counterFile, "utf8"), "1", "Check must not be rerun when authority is held");

  // Stored claim on disk must still be uncompleted
  assert.throws(
    () => readClaim(f.root, "interrupted-task"),
    (err) => err.code === "ECLAIMBUSY"
  );
  const rawClaim = JSON.parse(readFileSync(claimFile(f.root, "interrupted-task"), "utf8"));
  assert.equal(rawClaim.endsAt, null);
  assert.equal(rawClaim.completion, null);

  // Operator reconciliation clears the lock
  rmSync(lockDir, { recursive: true });

  // Now claim can be read and is still uncompleted
  assert.equal(isClaimed(f.root, "interrupted-task"), true);
  assert.equal(isCompleted(f.root, "interrupted-task"), false);
});
