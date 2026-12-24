#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { requiredGateBase, gitRevParse, resolveBaseRef, gitDiff, getChangedFiles, getChangedLines, findMatchingSuite, filterCandidateFiles, resolveRoot } from "./changed-scope.mjs";
export { gitRevParse, resolveBaseRef, gitDiff, getChangedFiles, getChangedLines, findMatchingSuite, filterCandidateFiles, resolveRoot };

export const GATE_STATUSES = Object.freeze({ PASS: "PASS", FAIL: "FAIL", SKIPPED: "SKIPPED", INCONCLUSIVE: "INCONCLUSIVE" });
export const EXIT_CODES = Object.freeze({ PASS: 0, SKIPPED: 0, FAIL: 1, INCONCLUSIVE: 1 });

export function exitCodeForStatus(status) {
  return Object.prototype.hasOwnProperty.call(EXIT_CODES, status) ? EXIT_CODES[status] : EXIT_CODES.INCONCLUSIVE;
}

export function aggregateStatus(results = []) {
  const statuses = (results ?? []).map((r) => r?.status);
  if (statuses.some((s) => !Object.prototype.hasOwnProperty.call(GATE_STATUSES, s))) return GATE_STATUSES.INCONCLUSIVE;
  if (statuses.includes(GATE_STATUSES.FAIL)) return GATE_STATUSES.FAIL;
  if (statuses.includes(GATE_STATUSES.INCONCLUSIVE)) return GATE_STATUSES.INCONCLUSIVE;
  if (statuses.length === 0) return GATE_STATUSES.SKIPPED;
  if (statuses.every((s) => s === GATE_STATUSES.SKIPPED)) return GATE_STATUSES.SKIPPED;
  return GATE_STATUSES.PASS;
}

export function validateBudgets(flags) {
  const errors = [];
  if (!Number.isInteger(flags?.maxFiles) || flags.maxFiles < 1) errors.push(`--max-files requires an integer >= 1 (got ${JSON.stringify(flags?.maxFiles)})`);
  if (!Number.isInteger(flags?.maxMutants) || flags.maxMutants < 1) errors.push(`--max-mutants requires an integer >= 1 (got ${JSON.stringify(flags?.maxMutants)})`);
  if (!Number.isFinite(flags?.threshold) || flags.threshold < 0 || flags.threshold > 100) errors.push(`--threshold requires a number from 0 to 100 (got ${JSON.stringify(flags?.threshold)})`);
  if (typeof flags?.head !== "string" || flags.head.trim() === "") errors.push("--head requires a non-empty ref");
  return errors;
}

export function planTargets(candidateFiles, maxFiles) {
  const targets = [...candidateFiles];
  if (targets.length > maxFiles) {
    return {
      withinBudget: false,
      status: GATE_STATUSES.INCONCLUSIVE,
      reason: `${targets.length} candidate file(s) exceed --max-files=${maxFiles}; refusing partial evaluation — raise --max-files explicitly or shard the run`,
      targets,
    };
  }
  return { withinBudget: true, status: "OK", reason: null, targets };
}

export function findMissingExplicitFiles(root, rawFiles) {
  return rawFiles.filter((f) => {
    if (!f.endsWith(".mjs") || f.endsWith(".test.mjs") || f.includes("tools/tests/") || f.includes("/tests/")) return false;
    return !existsSync(join(root, f));
  });
}

export function classifyMutationRun({ spawnStatus = null, spawnError = null, stdout = "", stderr = "" } = {}) {
  const inconclusive = (reason) => ({ status: GATE_STATUSES.INCONCLUSIVE, reason, exitCode: EXIT_CODES.INCONCLUSIVE, score: null, totalMutants: null });
  if (spawnError) return inconclusive(`mutation tool failed to launch: ${spawnError.message ?? String(spawnError)}`);
  let parsed = null;
  try { parsed = JSON.parse(String(stdout).trim()); } catch { parsed = null; }
  if (!parsed || typeof parsed !== "object") {
    const detail = String(stderr ?? "").trim().split(/\r?\n/).filter(Boolean).slice(-1)[0];
    return inconclusive(`mutation tool produced no parseable result (exit ${spawnStatus})${detail ? `: ${detail}` : ""}`);
  }
  const totalMutants = parsed.totalMutants;
  if (!Number.isFinite(totalMutants) || totalMutants <= 0) {
    return { ...inconclusive(`mutation tool evaluated no mutants (totalMutants=${JSON.stringify(totalMutants)})`), score: parsed.mutationScore ?? null, totalMutants: Number.isFinite(totalMutants) ? totalMutants : null };
  }
  const declared = parsed.status;
  const validPercent = n => Number.isFinite(n) && n >= 0 && n <= 100;
  if (!Number.isSafeInteger(totalMutants) || !validPercent(parsed.mutationScore) || !validPercent(parsed.threshold) || parsed.timeouts) {
    return inconclusive("invalid or incomplete mutation measurements");
  }
  const passed = parsed.mutationScore >= parsed.threshold;
  if (declared !== (passed ? "PASS" : "FAIL") || parsed.passed !== passed || spawnStatus !== (passed ? 0 : 1)) {
    return inconclusive("inconsistent mutation score, status or exit code");
  }
  return {
    status: declared,
    reason: declared === GATE_STATUSES.FAIL ? `mutation score ${parsed.mutationScore}% < threshold ${parsed.threshold}%` : null,
    exitCode: EXIT_CODES[declared],
    score: parsed.mutationScore ?? null,
    totalMutants,
  };
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: "string" },
      head: { type: "string", default: "HEAD" },
      "max-files": { type: "string", default: "10" },
      "max-mutants": { type: "string", default: "10" },
      threshold: { type: "string", default: "80" },
      "dry-run": { type: "boolean", default: false },
      files: { type: "string" },
      root: { type: "string" },
      suites: { type: "string", default: "tools/tests" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  return {
    base: values.base ?? null,
    head: values.head ?? "HEAD",
    maxFiles: Number(values["max-files"] ?? 10),
    maxMutants: Number(values["max-mutants"] ?? 10),
    threshold: Number(values.threshold ?? 80),
    dryRun: Boolean(values["dry-run"]),
    files: values.files ?? null,
    root: values.root ?? null,
    suites: values.suites ?? "tools/tests",
    help: Boolean(values.help),
  };
}

const USAGE = `Usage: node tools/mutation-changed.mjs [options]

Options:
  --base <ref>         Base Git reference for diff
  --head <ref>         Head Git reference for diff (default: HEAD)
  --max-files <n>      Max changed files to mutate; exceeding it is INCONCLUSIVE, never a truncated PASS (default: 10)
  --max-mutants <n>    Max mutants per file (default: 10)
  --threshold <n>      Minimum mutation score percent (default: 80)
  --files <list>       Explicit comma-separated file list (bypasses git diff)
  --root <dir>         Repository root path (default: repo root)
  --suites <dir>       Test suites directory (default: tools/tests)
  --dry-run            Show planned mutation targets without running tests (status=SKIPPED)
  --help, -h           Show this help

Exit codes: 0 = PASS or legitimate SKIPPED (no candidates / --dry-run); 1 = FAIL (score below threshold) or INCONCLUSIVE (no base, diff failure, missing suite, tool error, over-budget, or unevaluated mutants).
`;

function collectRawFiles(flags, root = resolveRoot(flags?.root)) {
  if (flags.files !== null && flags.files !== undefined) {
    return { status: "OK", reason: null, rawFiles: String(flags.files).split(/[,\s]+/).map((s) => s.trim()).filter(Boolean), baseRef: null };
  }
  const baseRef = requiredGateBase(root, flags.base);
  console.log(`mutation-changed: computing changed files vs ${baseRef}...${flags.head}`);
  const diff = getChangedFiles(root, baseRef, flags.head);
  if (diff === null) {
    return { status: GATE_STATUSES.INCONCLUSIVE, reason: `git diff failed or unavailable for ${baseRef}...${flags.head}`, rawFiles: [], baseRef };
  }
  return { status: "OK", reason: null, rawFiles: diff, baseRef };
}

function printStatusLine(status, reason) {
  console.log(`mutation-changed: status=${status}${reason ? ` reason=${reason}` : ""}`);
}

export function reportAggregate(results) {
  const status = aggregateStatus(results);
  const byStatus = (s) => results.filter((r) => r.status === s);
  console.log("\n============================================================");
  console.log("                MUTATION GATE AGGREGATE RESULT              ");
  console.log("============================================================");
  for (const s of [GATE_STATUSES.PASS, GATE_STATUSES.FAIL, GATE_STATUSES.INCONCLUSIVE, GATE_STATUSES.SKIPPED]) {
    for (const r of byStatus(s)) console.log(`  ${s}: ${r.target}${r.reason ? ` (${r.reason})` : ""}`);
  }
  console.log(`mutation-changed: status=${status} evaluated=${results.filter((r) => r.status === GATE_STATUSES.PASS || r.status === GATE_STATUSES.FAIL).length}/${results.length} pass=${byStatus(GATE_STATUSES.PASS).length} fail=${byStatus(GATE_STATUSES.FAIL).length} inconclusive=${byStatus(GATE_STATUSES.INCONCLUSIVE).length}`);
  return { status, exitCode: exitCodeForStatus(status) };
}

export function runFileGate(target, flags, baseRef, root = resolveRoot(flags?.root)) {
  const inconclusive = (reason) => ({ target, status: GATE_STATUSES.INCONCLUSIVE, reason, exitCode: EXIT_CODES.INCONCLUSIVE, passed: false, suite: null });
  const suite = findMatchingSuite(root, target, flags?.suites || "tools/tests");
  if (!suite) return inconclusive(`no matching test suite found for ${target} (suites=${flags?.suites || "tools/tests"})`);
  const mutationScript = fileURLToPath(new URL("mutation-test.mjs", import.meta.url));
  const args = [mutationScript, "--target", target, "--suite", suite,
    "--max-mutants", String(flags.maxMutants), "--threshold", String(flags.threshold), "--check", "--json"];
  if (baseRef) {
    const changedLines = getChangedLines(root, baseRef, flags.head, target);
    if (changedLines === null) return { ...inconclusive(`git diff failed while computing changed lines for ${target}`), suite };
    if (changedLines.length > 0) args.push("--lines", changedLines.join(","));
  }
  console.log(`\n>>> Mutating ${target} using cmd "node --test ${suite}"`);
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: childEnv });
  if (result.stderr && String(result.stderr).trim() !== "") console.error(String(result.stderr).trimEnd());
  const classified = classifyMutationRun({ spawnStatus: result.status, spawnError: result.error, stdout: result.stdout ?? "", stderr: result.stderr ?? "" });
  const line = `mutation-changed: ${classified.status} ${target} mutants=${classified.totalMutants ?? "?"} score=${classified.score ?? "?"}%${classified.reason ? ` reason=${classified.reason}` : ""}`;
  if (classified.status === GATE_STATUSES.PASS) console.log(line); else console.error(line);
  return { target, status: classified.status, reason: classified.reason, exitCode: classified.exitCode, passed: classified.status === GATE_STATUSES.PASS, suite, score: classified.score, totalMutants: classified.totalMutants };
}

export function main(argv) {
  let flags;
  try {
    flags = parseCliArgs(argv);
  } catch (err) {
    console.error(`mutation-changed: status=${GATE_STATUSES.INCONCLUSIVE} reason=invalid arguments: ${err.message}`);
    return EXIT_CODES.INCONCLUSIVE;
  }
  if (flags.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const budgetErrors = validateBudgets(flags);
    if (budgetErrors.length > 0) {
      console.error(`mutation-changed: status=${GATE_STATUSES.INCONCLUSIVE} reason=${budgetErrors.join("; ")}`);
      return EXIT_CODES.INCONCLUSIVE;
    }
    const root = resolveRoot(flags.root);
    const collected = collectRawFiles(flags, root);
    if (collected.status !== "OK") {
      console.error(`mutation-changed: status=${GATE_STATUSES.INCONCLUSIVE} reason=${collected.reason}`);
      return EXIT_CODES.INCONCLUSIVE;
    }
    if (flags.files !== null && flags.files !== undefined) {
      const missing = findMissingExplicitFiles(root, collected.rawFiles);
      if (missing.length > 0) {
        console.error(`mutation-changed: status=${GATE_STATUSES.INCONCLUSIVE} reason=explicit file(s) not found: ${missing.join(", ")}`);
        return EXIT_CODES.INCONCLUSIVE;
      }
    }
    const candidateFiles = [...new Set(filterCandidateFiles(root, collected.rawFiles))];
    if (candidateFiles.length === 0) {
      printStatusLine(GATE_STATUSES.SKIPPED, "no changed *.mjs source files detected; nothing to evaluate");
      return EXIT_CODES.SKIPPED;
    }
    const plan = planTargets(candidateFiles, flags.maxFiles);
    if (!plan.withinBudget) {
      console.error(`mutation-changed: status=${GATE_STATUSES.INCONCLUSIVE} reason=${plan.reason}`);
      for (const t of plan.targets) console.error(`  - ${t}`);
      return EXIT_CODES.INCONCLUSIVE;
    }
    const targets = plan.targets;
    console.log(`mutation-changed: evaluating ${targets.length} file(s) (mutants/file=${flags.maxMutants}, threshold=${flags.threshold}%):`);
    for (const t of targets) console.log(`  - ${t}`);
    if (flags.dryRun) {
      printStatusLine(GATE_STATUSES.SKIPPED, "dry-run complete; no evaluation performed");
      return EXIT_CODES.SKIPPED;
    }
    const results = targets.map((target) => runFileGate(target, flags, collected.baseRef, root));
    return reportAggregate(results).exitCode;
  } catch (err) {
    console.error(`mutation-changed: status=${GATE_STATUSES.INCONCLUSIVE} reason=unexpected error: ${err.message}`);
    return EXIT_CODES.INCONCLUSIVE;
  }
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  process.exitCode = main();
}
