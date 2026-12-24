import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { runBenchmark } from "../benchmark-run.mjs";

function withTmpDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "u-waves-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("runBenchmark: canonical fixture returns expected roles, total, tests, ms", () => {
  const res = runBenchmark();
  assert.ok(res);
  assert.ok(typeof res.total === "number");
  assert.ok(res.total > 0);
  assert.equal(typeof res.tests, "number");
  assert.equal(typeof res.ms, "number");

  assert.ok(res.roles["@orchestrator"]);
  assert.ok(res.roles["@scout"]);
  assert.ok(res.roles["@fixer"]);
  assert.ok(res.roles["@oracle"]);

  // Verify normalizedCost formula: out*5 + write*1.25 + read*0.1
  const orch = res.roles["@orchestrator"];
  const expectedOrchUnits = orch.output * 5 + orch.cacheWrite * 1.25 + orch.cacheRead * 0.1;
  assert.equal(orch.units, expectedOrchUnits);
  assert.equal(orch.units, 4350);

  const fixer = res.roles["@fixer"];
  const expectedFixerUnits = fixer.output * 5 + fixer.cacheWrite * 1.25 + fixer.cacheRead * 0.1;
  assert.equal(fixer.units, expectedFixerUnits);
  assert.equal(fixer.units, 17200);

  assert.equal(res.total, 33450);
  assert.equal(res.tests, 16);
  assert.equal(res.ms, 9900);
});

test("runBenchmark: deterministic across multiple runs (two runs = identical total)", () => {
  const r1 = runBenchmark();
  const r2 = runBenchmark();

  assert.equal(r1.total, r2.total);
  assert.deepEqual(r1.roles, r2.roles);
  assert.equal(r1.tests, r2.tests);
  assert.equal(r1.ms, r2.ms);
});

test("runBenchmark: parses custom fixture directory with benchmark.json", () => {
  withTmpDir((tmp) => {
    const customFixture = {
      roles: {
        "@worker-a": { output: 200, cacheWrite: 100, cacheRead: 1000, ms: 500, tests: 3, calls: 2 },
        "@worker-b": { output: 400, cacheWrite: 200, cacheRead: 2000, ms: 700, tests: 5, calls: 3 },
      },
      tests: 8,
      ms: 1200,
    };
    writeFileSync(join(tmp, "benchmark.json"), JSON.stringify(customFixture, null, 2), "utf8");

    const res = runBenchmark(tmp);
    assert.equal(res.tests, 8);
    assert.equal(res.ms, 1200);

    // worker-a: 200*5 + 100*1.25 + 1000*0.1 = 1000 + 125 + 100 = 1225
    assert.equal(res.roles["@worker-a"].units, 1225);
    // worker-b: 400*5 + 200*1.25 + 2000*0.1 = 2000 + 250 + 200 = 2450
    assert.equal(res.roles["@worker-b"].units, 2450);

    assert.equal(res.total, 1225 + 2450);

    // Verify determinism on custom fixture too
    const res2 = runBenchmark(tmp);
    assert.equal(res.total, res2.total);
  });
});

test("runBenchmark: CLI execution with --json outputs valid JSON", () => {
  const run = spawnSync(process.execPath, ["tools/benchmark-run.mjs", "--json"], {
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(run.status, 0);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.total, 33450);
  assert.equal(parsed.tests, 16);
});

