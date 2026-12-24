import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recordOutcome } from "../workflow/outcome-history.mjs";

const run = promisify(execFile);
const HISTORY = "outcome-history.json";
const LOCK = "outcome-history.lock";
const MODULE_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "workflow", "outcome-history.mjs")).href;

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "outcome-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function observation(overrides = {}) {
  return {
    project: "C:/work/alpha-project",
    model: "provider/selector-1",
    profile: "guided",
    files: ["src/b.mjs", "src/a.mjs"],
    status: "pass",
    tested: 10,
    failed: 0,
    checked: 10,
    total: 10,
    suites: ["unit", "integration"],
    durationMs: 200,
    toolCalls: 7,
    cost: { total_usd: 0.2 },
    initialContext: 1000,
    peakContext: 5000,
    savedBytes: 1234,
    source: "automatic",
    ...overrides,
  };
}

function trySymlink(target, path, type) {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    return false;
  }
}

test("records persist per directory and per cohort without cross-contamination", t => {
  const a = sandbox(t);
  const b = sandbox(t);
  assert.deepEqual(recordOutcome(a, observation()),
    { samples: 1, pass: 1, fail: 0, unverified: 0, trend: "unknown", medianMs: 200, costPerPass: 0.2 });
  assert.equal(recordOutcome(b, observation()).samples, 1);
  const reordered = recordOutcome(a, observation({
    files: ["./src/a.mjs", "src\\b.mjs"], suites: ["integration", "unit"], durationMs: 400,
  }));
  assert.equal(reordered.samples, 2);
  assert.equal(reordered.medianMs, 300);
  for (const variant of [
    { model: "provider/selector-2" },
    { profile: "strict" },
    { source: "observed" },
    { files: ["src/a.mjs"] },
    { suites: ["unit"] },
  ]) {
    assert.equal(recordOutcome(a, observation(variant)).samples, 1);
  }
  assert.equal(recordOutcome(b, observation()).samples, 2);
});

test("history is genuinely persisted as hashes without raw prompts, paths or model names", t => {
  const dir = sandbox(t);
  const obs = observation({ prompt: "TOP SECRET PROMPT" });
  recordOutcome(dir, obs);
  const path = join(dir, HISTORY);
  assert.equal(existsSync(path), true);
  const text = readFileSync(path, "utf8");
  const parsed = JSON.parse(text);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.records.length, 1);
  for (const raw of [obs.project, obs.model, obs.profile, ...obs.files, ...obs.suites, "TOP SECRET PROMPT"]) {
    assert.equal(text.includes(raw), false, `raw value leaked: ${raw}`);
  }
  assert.match(parsed.records[0].project, /^[a-f0-9]{64}$/);
  assert.match(parsed.records[0].model, /^[a-f0-9]{64}$/);
  assert.equal(existsSync(join(dir, LOCK)), false);
  assert.equal(recordOutcome(dir, obs).samples, 2);
});

test("trend compares with the last verified sample and partial counts as unverified", t => {
  const dir = sandbox(t);
  const step = overrides => recordOutcome(dir, observation(overrides));
  assert.equal(step({ status: "pass" }).trend, "unknown");
  const partial = step({ status: "partial" });
  assert.equal(partial.trend, "unknown");
  assert.deepEqual([partial.pass, partial.fail, partial.unverified], [1, 0, 1]);
  const failed = step({ status: "fail" });
  assert.equal(failed.trend, "regressed");
  assert.deepEqual([failed.pass, failed.fail, failed.unverified], [1, 1, 1]);
  assert.equal(step({ status: "unverified" }).trend, "unknown");
  assert.equal(step({ status: "fail" }).trend, "unchanged");
  assert.equal(step({ status: "pass" }).trend, "recovered");
  assert.equal(step({ status: "pass" }).trend, "unchanged");
});

test("median and cost per pass ignore unknown spend and return null without passes", t => {
  const dir = sandbox(t);
  recordOutcome(dir, observation({ durationMs: 100, cost: { total_usd: 0.1 } }));
  recordOutcome(dir, observation({ durationMs: 300, cost: { total_usd: 0.3 } }));
  const summary = recordOutcome(dir, observation({ durationMs: 200, cost: { total_usd: 0.2 } }));
  assert.equal(summary.medianMs, 200);
  assert.ok(Math.abs(summary.costPerPass - 0.2) < 1e-12);

  const zero = recordOutcome(dir, observation({ status: "fail", files: ["other.js"] }));
  assert.equal(zero.pass, 0);
  assert.equal(zero.costPerPass, null);

  const missing = sandbox(t);
  recordOutcome(missing, observation({ cost: { total_usd: 0.5 } }));
  assert.equal(recordOutcome(missing, observation({ cost: undefined })).costPerPass, null);

  const unknown = sandbox(t);
  recordOutcome(unknown, observation({ cost: { total_usd: null } }));
  const withUnknown = recordOutcome(unknown, observation({ cost: { total_usd: 0.4 } }));
  assert.equal(withUnknown.pass, 2);
  assert.equal(withUnknown.costPerPass, null);

  const mixed = sandbox(t);
  recordOutcome(mixed, observation({ status: "fail", cost: { total_usd: 0.6 } }));
  const recovered = recordOutcome(mixed, observation({ status: "pass", cost: { total_usd: 0.2 } }));
  assert.ok(Math.abs(recovered.costPerPass - 0.8) < 1e-12);

  const free = sandbox(t);
  assert.equal(recordOutcome(free, observation({ cost: { total_usd: 0 } })).costPerPass, 0);
});

test("corrupted history is reported and preserved byte-for-byte", t => {
  const dir = sandbox(t);
  const path = join(dir, HISTORY);
  for (const content of [
    "{not json",
    JSON.stringify({ version: 1, records: [{ bogus: true }] }),
    JSON.stringify({ version: 99, records: [] }),
  ]) {
    writeFileSync(path, content);
    assert.throws(() => recordOutcome(dir, observation()), { code: "ECORRUPT" });
    assert.equal(readFileSync(path, "utf8"), content);
  }
});

test("parallel writers from separate processes preserve every record", async t => {
  const root = sandbox(t);
  const dir = join(root, "data");
  const worker = join(root, "worker.mjs");
  writeFileSync(worker, `import { recordOutcome } from ${JSON.stringify(MODULE_URL)};\nrecordOutcome(process.argv[2], JSON.parse(process.argv[3]));\n`);
  const writers = 6;
  await Promise.all(Array.from({ length: writers }, (_, index) => run(process.execPath, [worker, dir,
    JSON.stringify(observation({ durationMs: 100 + index * 50, cost: { total_usd: 0.1 } }))])));
  const parsed = JSON.parse(readFileSync(join(dir, HISTORY), "utf8"));
  assert.equal(parsed.records.length, writers);
  assert.deepEqual(parsed.records.map(record => record.durationMs).sort((a, b) => a - b), [100, 150, 200, 250, 300, 350]);
  const summary = recordOutcome(dir, observation({ durationMs: 400, cost: undefined }));
  assert.equal(summary.samples, writers + 1);
  assert.equal(summary.pass, writers + 1);
  assert.equal(summary.costPerPass, null);
});

test("symlinked history, lock or directory are refused without writing through", t => {
  const root = sandbox(t);
  const real = join(root, "real");
  mkdirSync(real);
  const outside = join(root, "outside.json");
  writeFileSync(outside, "sentinel");

  const fileDir = join(root, "file-link");
  mkdirSync(fileDir);
  if (trySymlink(outside, join(fileDir, HISTORY), "file")) {
    assert.throws(() => recordOutcome(fileDir, observation()), { code: "EPATH" });
    assert.equal(readFileSync(outside, "utf8"), "sentinel");
  }

  const lockDir = join(root, "lock-link");
  mkdirSync(lockDir);
  const lockTarget = join(root, "lock-target");
  writeFileSync(lockTarget, "locked");
  if (trySymlink(lockTarget, join(lockDir, LOCK), "file")) {
    assert.throws(() => recordOutcome(lockDir, observation()), { code: "EPATH" });
    assert.equal(readFileSync(lockTarget, "utf8"), "locked");
    assert.equal(existsSync(join(lockDir, HISTORY)), false);
  }

  const dirLink = join(root, "dir-link");
  if (trySymlink(real, dirLink, "junction")) {
    assert.throws(() => recordOutcome(dirLink, observation()), { code: "EPATH" });
    assert.equal(existsSync(join(real, HISTORY)), false);
  }
});

test("invalid directories and observations are rejected before any write", t => {
  const dir = sandbox(t);
  assert.throws(() => recordOutcome("relative/dir", observation()), { code: "EINVAL" });
  for (const bad of [
    null,
    observation({ status: "ok" }),
    observation({ source: "inferred" }),
    observation({ files: "src/a.mjs" }),
    observation({ suites: [""] }),
    observation({ tested: -1 }),
    observation({ durationMs: Number.MAX_SAFE_INTEGER }),
    observation({ toolCalls: 1.5 }),
    observation({ cost: { total_usd: -0.1 } }),
    observation({ cost: { total_usd: Number.NaN } }),
    observation({ model: "" }),
  ]) {
    assert.throws(() => recordOutcome(dir, bad), { code: "EINVAL" });
  }
  assert.equal(existsSync(join(dir, HISTORY)), false);
});

test("stored records stay bounded across many sessions", t => {
  const dir = sandbox(t);
  for (let index = 0; index < 132; index++) recordOutcome(dir, observation({ durationMs: 10 + index }));
  const records = JSON.parse(readFileSync(join(dir, HISTORY), "utf8")).records;
  assert.equal(records.length, 128);
  assert.equal(records[0].durationMs, 14);
  assert.equal(records.at(-1).durationMs, 141);
});
