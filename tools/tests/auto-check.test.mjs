import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalRoot, verifyChanges } from "../workflow/auto-check.mjs";

const repoRoot = realpathSync(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));

async function withFixture(files, fn) {
  const root = mkdtempSync(join(tmpdir(), "auto-check-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(root, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

const PASS_TWO = `
import test from "node:test";
import assert from "node:assert/strict";
import { add } from "../../lib/math.mjs";
test("adds positive", () => assert.equal(add(1, 2), 3));
test("adds zero", () => assert.equal(add(0, 0), 0));
`;
const MATH = "export const add = (a, b) => a + b;\n";

test("success: matching suite passes, accepts relative and absolute paths", async () => {
  await withFixture({ "lib/math.mjs": MATH, "tools/tests/math.test.mjs": PASS_TWO }, async (root) => {
    const rel = await verifyChanges(root, ["lib/math.mjs"]);
    assert.deepEqual(rel, {
      status: "pass", tested: 2, failed: 0, checked: 1, total: 1,
      suites: ["tools/tests/math.test.mjs"], reason: "ok",
    });
    const abs = await verifyChanges(root, [join(root, "lib", "math.mjs")]);
    assert.equal(abs.status, "pass");
    assert.equal(abs.tested, 2);
    assert.equal(abs.total, 1);
  });
});

test("same-name .test.js/.test.cjs suites and directly edited node tests", async () => {
  const cjsSource = "module.exports = (x) => x + 1;\n";
  const cjsSuite = `
const test = require("node:test");
const assert = require("node:assert");
test("cjs", () => assert.equal(require("./calc.cjs")(1), 2));
`;
  const jsSuite = `require("node:test")("one", () => {});\n`;
  await withFixture({
    "lib/calc.cjs": cjsSource,
    "lib/calc.test.cjs": cjsSuite,
    "lib/msg.js": "module.exports = 'hi';\n",
    "lib/msg.test.js": jsSuite,
    "lib/direct.test.mjs": `import test from "node:test";\ntest("direct", () => {});\n`,
  }, async (root) => {
    const cjs = await verifyChanges(root, ["lib/calc.cjs"]);
    assert.equal(cjs.status, "pass");
    assert.equal(cjs.tested, 1);
    assert.deepEqual(cjs.suites, ["lib/calc.test.cjs"]);

    const js = await verifyChanges(root, ["lib/msg.js"]);
    assert.equal(js.status, "pass");
    assert.deepEqual(js.suites, ["lib/msg.test.js"]);

    const direct = await verifyChanges(root, ["lib/direct.test.mjs"]);
    assert.equal(direct.status, "pass");
    assert.equal(direct.tested, 1);
    assert.equal(direct.checked, 1);
    assert.deepEqual(direct.suites, ["lib/direct.test.mjs"]);
  });
});

test("failure: failing test yields fail with parsed counts", async () => {
  const failing = `
import test from "node:test";
import assert from "node:assert/strict";
test("passes", () => assert.ok(true));
test("fails", () => assert.ok(false));
`;
  await withFixture({ "lib/bad.mjs": "export const x = 1;\n", "lib/bad.test.mjs": failing }, async (root) => {
    const r = await verifyChanges(root, ["lib/bad.mjs"]);
    assert.equal(r.status, "fail");
    assert.equal(r.tested, 1);
    assert.equal(r.failed, 1);
    assert.equal(r.reason, "tests-failed");
    assert.deepEqual(r.suites, ["lib/bad.test.mjs"]);
  });
});

test("missing suite: syntax-only is partial, never a test pass; broken syntax fails", async () => {
  await withFixture({ "lib/plain.mjs": "export const x = 1;\n" }, async (root) => {
    const ok = await verifyChanges(root, ["lib/plain.mjs"]);
    assert.equal(ok.status, "partial");
    assert.equal(ok.tested, 0);
    assert.equal(ok.checked, 1);
    assert.equal(ok.reason, "syntax-only");
    assert.deepEqual(ok.suites, []);
  });
  await withFixture({ "lib/broken.mjs": "export const x = ;\n" }, async (root) => {
    const bad = await verifyChanges(root, ["lib/broken.mjs"]);
    assert.equal(bad.status, "fail");
    assert.equal(bad.tested, 0);
    assert.equal(bad.failed, 0);
    assert.equal(bad.reason, "syntax-error");
  });
});

test("unrelated names, deletions and pending cases cannot establish a full pass", async () => {
  await withFixture({
    "src/unit.mjs": MATH,
    "tools/tests/other-unit.test.mjs": `import test from 'node:test';test('other',()=>{});`,
    "real.test.mjs": `import test from 'node:test';test('known',()=>{});`,
    "pending.test.mjs": `import test from 'node:test';test('known',()=>{});test.todo('later');`,
  }, async root => {
    assert.equal((await verifyChanges(root, ["src/unit.mjs"])).status, "partial");
    assert.equal((await verifyChanges(root, ["real.test.mjs", "deleted.mjs"])).status, "partial");
    assert.equal((await verifyChanges(root, ["pending.test.mjs"])).status, "partial");
  });
});

test("zero tests and skipped tests are partial", async () => {
  await withFixture({
    "lib/zero.mjs": "export const x = 1;\n",
    "lib/zero.test.mjs": `import test from "node:test";\ntest("s", { skip: true }, () => {});\n`,
  }, async (root) => {
    const skip = await verifyChanges(root, ["lib/zero.mjs"]);
    assert.equal(skip.status, "partial");
    assert.equal(skip.tested, 0);
    assert.equal(skip.reason, "skipped");
  });
  await withFixture({
    "lib/empty.mjs": "export const x = 1;\n",
    "lib/empty.test.mjs": `import test from "node:test";\n`,
  }, async (root) => {
    const zero = await verifyChanges(root, ["lib/empty.mjs"]);
    assert.equal(zero.status, "partial");
    assert.equal(zero.tested, 0);
    assert.equal(zero.reason, "zero-tests");
  });
});

test("only macOS system aliases are equivalent to their private targets", () => {
  assert.equal(canonicalRoot("/var/folders/repo", "darwin"), "/private/var/folders/repo");
  assert.equal(canonicalRoot("/tmp/repo", "darwin"), "/private/tmp/repo");
  assert.equal(canonicalRoot("/tmp/repo", "linux"), "/tmp/repo");
  assert.equal(canonicalRoot("/tmp-other/repo", "darwin"), "/tmp-other/repo");
});

test("missing Python leaves both suite and syntax checks explicitly unverified", async () => {
  await withFixture({ "add.py": "x = 1", "test_add.py": "import unittest", "other.py": "y = 2" }, async root => {
    const moduleUrl = new URL("../workflow/auto-check.mjs", import.meta.url).href;
    const script = `import {verifyChanges} from ${JSON.stringify(moduleUrl)};
      for (const file of ['add.py','other.py']) {
        const result = await verifyChanges(process.cwd(), [file]);
        console.log(result.status, result.reason);
      }`;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: root, env: { PATH: root, SystemRoot: process.env.SystemRoot, PYLAUNCHER_ALLOW_INSTALL: "" },
      encoding: "utf8", windowsHide: true,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split(/\r?\n/), ["unverified python-unavailable", "unverified python-unavailable"]);
  });
});

const hasPython = spawnSync("python", ["-B", "--version"], { encoding: "utf8", windowsHide: true }).status === 0;

test("python: targeted unittest passes and syntax-only is partial", { skip: !hasPython }, async () => {
  const pyTest = `
import os, sys, unittest
sys.path.insert(0, os.path.dirname(__file__))
import pyfunc
class T(unittest.TestCase):
    def test_add(self):
        self.assertEqual(pyfunc.add(1, 2), 3)
    def test_zero(self):
        self.assertEqual(pyfunc.add(0, 0), 0)
`;
  await withFixture({
    "lib/pyfunc.py": "def add(a, b):\n    return a + b\n",
    "lib/test_pyfunc.py": pyTest,
    "lib/solo.py": "VALUE = 1\n",
  }, async (root) => {
    const run = await verifyChanges(root, ["lib/pyfunc.py"]);
    assert.equal(run.status, "pass");
    assert.equal(run.tested, 2);
    assert.equal(run.failed, 0);
    assert.equal(run.checked, 1);
    assert.deepEqual(run.suites, ["lib/test_pyfunc.py"]);

    const solo = await verifyChanges(root, ["lib/solo.py"]);
    assert.equal(solo.status, "partial");
    assert.equal(solo.tested, 0);
    assert.equal(solo.reason, "syntax-only");
  });
});

test("malicious and invalid inputs are rejected as unverified", async () => {
  const outside = mkdtempSync(join(tmpdir(), "auto-check-out-"));
  try {
    writeFileSync(join(outside, "evil.mjs"), "export const evil = 1;\n");
    await withFixture({
      "lib/ok.mjs": "export const x = 1;\n",
      "README.md": "# docs\n",
      "script.rb": "puts 1\n",
    }, async (root) => {
      for (const bad of ["../escape.mjs", join(outside, "evil.mjs"), "..\\escape.mjs"]) {
        const r = await verifyChanges(root, [bad]);
        assert.equal(r.status, "unverified");
        assert.equal(r.reason, "path-escape", bad);
      }
      for (const bad of ["-e", "--test-reporter=spec"]) {
        const r = await verifyChanges(root, [bad]);
        assert.equal(r.status, "unverified");
        assert.equal(r.reason, "invalid-input");
      }
      assert.equal((await verifyChanges(root, "lib/ok.mjs")).reason, "invalid-input");
      assert.equal((await verifyChanges(root, [42])).reason, "invalid-input");
      assert.equal((await verifyChanges(root, ["--"])).reason, "invalid-input");

      assert.equal((await verifyChanges(root, ["README.md"])).reason, "no-source-changes");
      assert.equal((await verifyChanges(root, ["lib/missing.mjs"])).reason, "no-source-changes");
      assert.equal((await verifyChanges(root, ["script.rb"])).reason, "unsupported-path");
      assert.equal((await verifyChanges(root, [])).reason, "no-source-changes");
      assert.equal((await verifyChanges(root + sep, ["lib/ok.mjs"])).reason, "untrusted-root");

      try {
        symlinkSync(outside, join(root, "link"), process.platform === "win32" ? "junction" : "dir");
        const sym = await verifyChanges(root, ["link/evil.mjs"]);
        assert.equal(sym.status, "unverified");
        assert.equal(sym.reason, "path-escape");
      } catch (err) {
        if (!["EPERM", "EACCES", "ENOTSUP"].includes(err?.code)) throw err;
      }
    });
  } finally {
    rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("scoped repository check runs only the matched suite", async () => {
  const r = await verifyChanges(repoRoot, ["tools/sanitize-text.mjs"]);
  assert.equal(r.status, "pass");
  assert.ok(r.tested >= 1);
  assert.equal(r.failed, 0);
  assert.equal(r.checked, 1);
  assert.equal(r.total, 1);
  assert.deepEqual(r.suites, ["tools/tests/sanitize-text.test.mjs"]);
});
