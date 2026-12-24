import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

test("coverage distinguishes a skipped scope, insufficient evidence, low coverage and green tests", t => {
  const root = mkdtempSync(join(tmpdir(), "coverage-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gate = fileURLToPath(new URL("../coverage-changed.mjs", import.meta.url));
  const expect = (status, ...args) => {
    const result = spawnSync(process.execPath, [gate, "--root", root, ...args], { encoding: "utf8" });
    const output = result.stdout + result.stderr;
    assert.equal(result.status, ["PASS", "SKIPPED"].includes(status) ? 0 : 1, output);
    assert.match(output, new RegExp(`status=${status}`));
  };
  const files = ["--files", "calc.mjs"];
  expect("SKIPPED", "--files", "README.md");
  expect("INCONCLUSIVE", "--files", "README.md", "--threhsold", "99");
  expect("INCONCLUSIVE", "--base", "missing");
  expect("INCONCLUSIVE", ...files);
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "calc.mjs"), "export function inc(x) {\n  return x + 1;\n}\n");
  writeFileSync(join(root, "other.mjs"), "export const value = 2;");
  expect("INCONCLUSIVE", "--files", "calc.mjs,other.mjs", "--max-files", "1");
  expect("INCONCLUSIVE", ...files);
  const suite = join(root, "tests/calc.test.mjs");
  writeFileSync(suite, "import './missing.mjs';");
  expect("INCONCLUSIVE", ...files);
  writeFileSync(suite, "import '../calc.mjs';");
  expect("FAIL", ...files, "--threshold", "100");
  writeFileSync(suite, "import { inc } from '../calc.mjs'; if (inc(1) !== 2) throw Error();");
  expect("PASS", ...files, "--threshold", "100");
});
