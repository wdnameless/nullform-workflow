#!/usr/bin/env node
/**
 * tools/coverage-changed.mjs — CI Coverage Gate wrapper for changed files.
 *
 * Computes changed *.mjs files vs base ref, matches each file to its unit test suite,
 * runs `node --test --experimental-test-coverage <suite>`, parses coverage report,
 * and checks that changed lines meet the minimum coverage threshold (default: 50%).
 * Exits 0 fast when no files changed.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { requiredGateBase, gitRevParse, resolveBaseRef, gitDiff, getChangedFiles, getChangedLines, findMatchingSuite, filterCandidateFiles, resolveRoot } from "./changed-scope.mjs";
export { gitRevParse, resolveBaseRef, gitDiff, getChangedFiles, getChangedLines, findMatchingSuite, filterCandidateFiles, resolveRoot };

export function parseCliArgs(argv = process.argv.slice(2), { strict = false } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: "string" },
      head: { type: "string", default: "HEAD" },
      "max-files": { type: "string", default: "10" },
      threshold: { type: "string", default: "50" },
      "dry-run": { type: "boolean", default: false },
      files: { type: "string" },
      root: { type: "string" },
      suites: { type: "string", default: "tools/tests" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict,
  });
  return {
    base: values.base ?? null,
    head: values.head ?? "HEAD",
    maxFiles: Number(values["max-files"] ?? 10),
    threshold: Number(values.threshold ?? 50),
    dryRun: Boolean(values["dry-run"]),
    files: values.files ?? null,
    root: values.root ?? null,
    suites: values.suites ?? "tools/tests",
    help: Boolean(values.help),
  };
}


export function parseUncoveredLines(str) {
  if (!str || !str.trim()) return [];
  const parts = str.trim().split(/[\s,]+/);
  const lines = [];
  for (const part of parts) {
    if (!part) continue;
    const rangeMatch = part.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const start = Number.parseInt(rangeMatch[1], 10);
      const end = Number.parseInt(rangeMatch[2], 10);
      for (let i = start; i <= end; i++) {
        lines.push(i);
      }
    } else {
      const num = Number.parseInt(part, 10);
      if (!Number.isNaN(num)) {
        lines.push(num);
      }
    }
  }
  return lines;
}

function splitRow(rawLine) {
  if (!rawLine.includes("|")) return null;
  const line = rawLine.startsWith("# ") ? rawLine.slice(2) : rawLine.replace(/^ℹ\uFE0F? /, "");
  const parts = line.split("|");
  if (parts.length < 4 || !parts[0].trim()) return null;
  const m = parts[0].match(/^(\s*)(.*)$/);
  return { indent: m ? m[1].length : 0, name: m ? m[2].trim() : "",
    cols: parts.slice(1, 4).map((c) => c.trim()), rest: parts.slice(4).join("|").trim() };
}

function popToIndent(stack, indent) {
  while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
}

function applyRow(result, stack, row) {
  const { indent, name, cols, rest } = row;
  if (!name || name.toLowerCase() === "file") return;
  const pct = (c) => Number.parseFloat(c.replace(/%$/, "").trim()) || 0;
  if (name.toLowerCase() === "all files") {
    result.summary = { linePercent: pct(cols[0]), branchPercent: pct(cols[1]), funcsPercent: pct(cols[2]) };
    return;
  }
  const col1Num = cols[0].replace(/%$/, "").trim();
  popToIndent(stack, indent);
  if (!/^\d+(\.\d+)?$/.test(col1Num)) { stack.push({ indent, name }); return; }
  const fullPath = stack.length > 0 ? `${stack.map((d) => d.name).join("/")}/${name}` : name;
  result.files[fullPath] = { file: fullPath, linePercent: pct(cols[0]),
    branchPercent: pct(cols[1]), funcsPercent: pct(cols[2]),
    uncoveredLines: parseUncoveredLines(rest),
    uncoveredRanges: rest ? rest.split(/[\s,]+/).filter(Boolean) : [] };
}

export function parseCoverageReport(text) {
  const result = { files: {}, summary: { linePercent: 0, branchPercent: 0, funcsPercent: 0 } };
  if (!text || typeof text !== "string") return result;
  const stack = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const row = splitRow(rawLine);
    if (row) applyRow(result, stack, row);
  }
  return result;
}

export function findFileCoverage(report, target) {
  if (!report || !report.files) return null;
  const normTarget = target.replace(/\\/g, "/").replace(/^\.\//, "");
  if (report.files[normTarget]) return report.files[normTarget];
  for (const [key, val] of Object.entries(report.files)) {
    const normKey = key.replace(/\\/g, "/").replace(/^\.\//, "");
    if (normKey === normTarget || normKey.endsWith("/" + normTarget) || normTarget.endsWith("/" + normKey)) {
      return val;
    }
  }
  return null;
}

function coverageStats(covered, total, coveredLines, uncoveredLines) {
  const percent = total === 0 ? 100 : Number(((covered / total) * 100).toFixed(2));
  return {
    covered,
    total,
    percent,
    coveredLines,
    uncoveredLines,
    valueOf() { return this.percent; },
    [Symbol.toPrimitive](hint) { return hint === "number" ? this.percent : `${this.percent}%`; },
  };
}

function toUncoveredSet(uncovered) {
  if (uncovered instanceof Set) return uncovered;
  if (Array.isArray(uncovered)) {
    const ranged = uncovered.length > 0 && typeof uncovered[0] === "string" && uncovered[0].includes("-");
    return new Set(ranged ? parseUncoveredLines(uncovered.join(" ")) : uncovered);
  }
  if (typeof uncovered === "string") return new Set(parseUncoveredLines(uncovered));
  if (uncovered && typeof uncovered === "object") {
    const list = uncovered.uncoveredLines || uncovered.uncovered || [];
    return new Set(Array.isArray(list) ? list : parseUncoveredLines(String(list)));
  }
  return new Set();
}

export function changedLinesCovered(uncovered, changedLines = []) {
  const uncoveredSet = toUncoveredSet(uncovered);

  const lines = Array.isArray(changedLines) ? changedLines : Array.from(changedLines || []);
  const total = lines.length;
  if (total === 0) return coverageStats(0, 0, [], []);

  const uncoveredList = [];
  const coveredList = [];
  for (const line of lines) {
    if (uncoveredSet.has(line)) {
      uncoveredList.push(line);
    } else {
      coveredList.push(line);
    }
  }

  const covered = coveredList.length;
  return coverageStats(covered, total, coveredList, uncoveredList);
}

export function runFileCoverage(root, target, flags, baseRef) {
  const inconclusive = reason => ({ target, passed: false, status: "INCONCLUSIVE", reason });
  const changedLines = baseRef ? getChangedLines(root, baseRef, flags.head, target) : null;
  if (baseRef && !changedLines) return inconclusive("changed lines unavailable");
  if (changedLines?.length === 0) return { target, status: "SKIPPED", passed: false, reason: "no added lines" };
  const suite = findMatchingSuite(root, target, flags?.suites || "tools/tests");
  if (!suite) return inconclusive("no matching test suite found");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  console.log(`\n>>> Running coverage for ${target} via suite ${suite}`);
  const res = spawnSync(process.execPath, ["--test", "--experimental-test-coverage", suite], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
    env,
  });
  if (res.error || res.status !== 0) return inconclusive("test suite failed or did not run");

  const output = (res.stdout || "") + "\n" + (res.stderr || "");
  const report = parseCoverageReport(output);
  const fileCov = findFileCoverage(report, target);

  if (!fileCov) return inconclusive("file not loaded in test suite");
  if (!changedLines) {
    const percent = fileCov.linePercent;
    const passed = percent >= flags.threshold;
    return { target, percent, passed, status: passed ? "PASS" : "FAIL" };
  }
  const stats = changedLinesCovered(fileCov.uncoveredLines, changedLines);
  const passed = stats.percent >= flags.threshold;

  console.log(
    `coverage-changed: ${target} — changed lines covered: ${stats.percent}% (${stats.covered}/${stats.total} lines, threshold: ${flags.threshold}%)`
  );
  if (!passed) {
    console.error(`  FAIL: ${target} — changed lines coverage ${stats.percent}% < ${flags.threshold}% threshold.`);
    if (stats.uncoveredLines.length > 0) {
      console.error(`  Uncovered changed lines: ${stats.uncoveredLines.join(", ")}`);
    }
  }

  return { passed, percent: stats.percent, target, stats, status: passed ? "PASS" : "FAIL" };
}

export function main() {
  const flags = parseCliArgs(process.argv.slice(2), { strict: true });

  if (flags.help) {
    console.log(`Usage: node tools/coverage-changed.mjs [options]

Options:
  --root <dir>         Repository root path (default: repo root)
  --suites <dir>       Test suites directory (default: tools/tests)
  --base <ref>         Base Git reference for diff
  --head <ref>         Head Git reference for diff (default: HEAD)
  --max-files <n>      Max changed files to check coverage (default: 10)
  --threshold <n>      Minimum changed lines coverage percent (default: 50)
  --files <list>       Explicit comma-separated file list (bypasses git diff)
  --dry-run            Show planned coverage targets without running tests
  --help, -h           Show this help
`);
    process.exit(0);
  }

  const root = resolveRoot(flags.root);
  if (!Number.isSafeInteger(flags.maxFiles) || flags.maxFiles < 1 ||
      !Number.isFinite(flags.threshold) || flags.threshold < 0 || flags.threshold > 100) throw new Error("invalid coverage budget");
  const explicit = flags.files !== null;
  const baseRef = explicit && !flags.base ? null : requiredGateBase(root, flags.base);
  const raw = explicit ? flags.files.split(/[,\s]+/).filter(Boolean) : getChangedFiles(root, baseRef, flags.head);
  if (!raw) throw new Error("git diff failed");
  if (explicit && raw.some(f => f.endsWith(".mjs") && !existsSync(join(root, f)))) throw new Error("explicit file missing");
  const targets = [...new Set(filterCandidateFiles(root, raw))];
  if (targets.length > flags.maxFiles) throw new Error("over --max-files limit; refusing partial coverage");
  if (flags.dryRun || !targets.length) {
    console.log(`coverage-changed: status=SKIPPED ${flags.dryRun ? "dry-run" : "no candidates"} ${targets.join(", ")}`);
    return 0;
  }
  const statuses = new Set();
  for (const target of targets) {
    const result = runFileCoverage(root, target, flags, baseRef);
    statuses.add(result.status);
    console.log(`${target}: ${result.status} ${result.reason ?? `${result.percent}%`}`);
  }
  const status = ["FAIL", "INCONCLUSIVE", "PASS", "SKIPPED"].find(s => statuses.has(s));
  console.log(`coverage-changed: status=${status}`);
  return status === "PASS" || status === "SKIPPED" ? 0 : 1;
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  try { process.exitCode = main(); }
  catch (error) {
    console.error(`coverage-changed: status=INCONCLUSIVE ${error.message}`);
    process.exitCode = 1;
  }
}
