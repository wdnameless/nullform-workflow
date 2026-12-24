#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, isAbsolute } from "node:path";

const MAX_INPUT_BYTES = 262144;
const MAX_OUTPUT_BYTES = 65536;
const MAX_FINDINGS = 100;
const MAX_ARGV = 16;
const MAX_ARG_LEN = 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_STOP_FILE = ".workflow/improve-stop";


function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function exactKeys(v, keys) {
  return isPlainObject(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

function allowedKeys(v, keys) {
  return isPlainObject(v) && Object.keys(v).every((k) => keys.includes(k));
}

function boundedInt(v, min, max) {
  return Number.isSafeInteger(v) && v >= min && v <= max;
}

function cleanString(v, max) {
  return typeof v === "string" && v.length > 0 && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
}

function relativePathOk(v) {
  if (!cleanString(v, 256)) return false;
  if (v.startsWith("/") || v.startsWith("\\") || /^[A-Za-z]:/.test(v)) return false;
  if (v.includes("\\")) return false;
  return !v.split("/").some((seg) => seg === ".." || seg === "");
}

function validateArgv(v) {
  return Array.isArray(v) && v.length >= 1 && v.length <= MAX_ARGV &&
    v.every((a) => typeof a === "string" && a.length >= 1 && a.length <= MAX_ARG_LEN && !/[\x00-\x1f\x7f]/.test(a));
}

function validateSpec(spec) {
  if (!exactKeys(spec, ["schemaVersion", "goal", "budget", "commands", "success"]) &&
      !allowedKeys(spec, ["schemaVersion", "goal", "budget", "commands", "success", "stopFile", "timeoutMs"])) return "invalid-schema";
  if (spec.schemaVersion !== 1) return "invalid-schema-version";
  if (!cleanString(spec.goal, 512) || !spec.goal.trim()) return "invalid-goal";
  if (!exactKeys(spec.budget, ["maxRounds", "maxFixes", "maxDurationMs"]) ||
      !boundedInt(spec.budget.maxRounds, 1, 10) ||
      !boundedInt(spec.budget.maxFixes, 1, 50) ||
      !boundedInt(spec.budget.maxDurationMs, 1000, 600000)) return "invalid-budget";
  if (spec.timeoutMs !== undefined && !boundedInt(spec.timeoutMs, 50, 60000)) return "invalid-timeout";
  if (spec.stopFile !== undefined && spec.stopFile !== null && !relativePathOk(spec.stopFile)) return "invalid-stop-file";
  if (!exactKeys(spec.commands, ["audit", "reproduce", "fix", "verify"]) ||
      !validateArgv(spec.commands.audit) || !validateArgv(spec.commands.reproduce) ||
      !validateArgv(spec.commands.fix) || !validateArgv(spec.commands.verify)) return "invalid-commands";
  if (!exactKeys(spec.success, ["requireVerify", "allowEmptyAudit"]) ||
      spec.success.requireVerify !== true || typeof spec.success.allowEmptyAudit !== "boolean") return "invalid-success";
  return null;
}

export function findingId(finding) {
  const title = String(finding?.title ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  const canonical = finding?.key ? `key:${finding.key}` : `t:${title}|f:${finding?.file ?? ""}|l:${finding?.line ?? ""}`;
  return `F-${createHash("sha256").update(canonical).digest("hex").slice(0, 12)}`;
}

function validateFinding(f) {
  if (!isPlainObject(f) || !allowedKeys(f, ["key", "title", "file", "line"])) return false;
  if (!cleanString(f.title, 200) || !f.title.trim()) return false;
  if (f.key !== undefined && !(typeof f.key === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(f.key))) return false;
  if (f.file !== undefined && !relativePathOk(f.file)) return false;
  if (f.line !== undefined && !boundedInt(f.line, 1, 1000000)) return false;
  return true;
}

function dedupFindings(findings) {
  const byId = new Map();
  let duplicates = 0;
  for (const f of findings) {
    const id = findingId(f);
    if (byId.has(id)) { duplicates += 1; continue; }
    const out = { id, title: f.title.trim() };
    if (f.key !== undefined) out.key = f.key;
    if (f.file !== undefined) out.file = f.file;
    if (f.line !== undefined) out.line = f.line;
    byId.set(id, out);
  }
  return { findings: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)), duplicates };
}

export async function improve(root, flags = {}) {
  const base = {
    ok: false, status: "invalid-input", mode: "preview", goal: null, goalSuccess: false,
    rounds: 0, counts: { audit: 0, reproduce: 0, fix: 0, verify: 0 },
    duplicatesRemoved: 0, findings: [], reproduced: [], fixed: [], verified: [], error: null,
  };
  const done = (patch) => ({ ...base, ...patch });
  try {
    if (typeof root !== "string" || !root || !isPlainObject(flags)) return done({ error: "invalid-arguments" });
    const execute = flags.execute === true;
    const mode = execute ? "execute" : "preview";
    base.mode = mode;
    let rootStat;
    try { rootStat = statSync(root); } catch { return done({ error: "invalid-root" }); }
    if (!rootStat.isDirectory()) return done({ error: "invalid-root" });
    if (typeof flags.input !== "string" || !flags.input || flags.input.length > 1024) return done({ error: "invalid-input-path" });
    const inputPath = isAbsolute(flags.input) ? flags.input : resolve(root, flags.input);
    let raw;
    try {
      const st = statSync(inputPath);
      if (!st.isFile() || st.size > MAX_INPUT_BYTES) return done({ error: "invalid-input" });
      raw = readFileSync(inputPath, "utf8");
    } catch { return done({ error: "invalid-input" }); }
    let spec;
    try { spec = JSON.parse(raw); } catch { return done({ error: "invalid-input-json" }); }
    const invalid = validateSpec(spec);
    if (invalid) return done({ error: invalid });
    base.goal = spec.goal;
    if (!execute && flags.audit !== true) return done({ ok: true, status: "preview" });

    const deadline = Date.now() + spec.budget.maxDurationMs;
    const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const stopPath = spec.stopFile === null ? null : join(root, spec.stopFile ?? DEFAULT_STOP_FILE);
    const stopReason = () => {
      if (stopPath && existsSync(stopPath)) return "stopped-stop-file";
      if (Date.now() >= deadline) return "stopped-time";
      return null;
    };
    const run = (kind, extra = []) => {
      base.counts[kind] += 1;
      const remaining = deadline - Date.now();
      const [exe, ...args] = spec.commands[kind];
      const r = spawnSync(exe, [...args, ...extra], {
        cwd: root, shell: false, encoding: "utf8",
        killSignal: "SIGKILL", windowsHide: true,
        input: extra.length ? JSON.stringify(base.findings.find(f => f.id === extra[0])) : "",
        timeout: Math.max(1, Math.min(timeoutMs, remaining)),
        maxBuffer: MAX_OUTPUT_BYTES,
      });
      if (r.error) {
        if (r.error.code === "ENOBUFS") return { kind: "overflow" };
        if (r.error.code === "ETIMEDOUT" || r.signal === "SIGTERM" || r.signal === "SIGKILL") return { kind: "timeout" };
        return { kind: "spawn-error" };
      }
      if (r.signal) return { kind: "signal" };
      return { kind: "exit", status: r.status, stdout: typeof r.stdout === "string" ? r.stdout : "" };
    };
    const failRun = (res, stage) => {
      if (res.kind === "timeout") return `${stage}-timeout`;
      if (res.kind === "overflow") return `${stage}-output-overflow`;
      return `${stage}-${res.kind}`;
    };

    let previousReproducedKey = null;
    while (base.rounds < spec.budget.maxRounds) {
      const stopped = stopReason();
      if (stopped) return done({ status: stopped, error: stopped, findings: base.findings });
      base.rounds += 1;
      const auditRes = run("audit");
      if (auditRes.kind !== "exit" || auditRes.status !== 0) {
        return done({ status: "inconclusive", error: auditRes.kind === "exit" ? `audit-exit-${auditRes.status}` : failRun(auditRes, "audit") });
      }
      let parsed;
      try { parsed = JSON.parse(auditRes.stdout); } catch {
        return done({ status: "inconclusive", error: "audit-invalid-json" });
      }
      if (!exactKeys(parsed, ["findings"]) || !Array.isArray(parsed.findings) ||
          parsed.findings.length > MAX_FINDINGS || !parsed.findings.every(validateFinding)) {
        return done({ status: "inconclusive", error: "audit-invalid-findings" });
      }
      const deduped = dedupFindings(parsed.findings);
      base.duplicatesRemoved += deduped.duplicates;
      base.findings = deduped.findings;

      if (deduped.findings.length === 0) {
        if (!execute) return done({ ok: true, status: "preview", findings: [] });
        const stoppedBeforeVerify = stopReason();
        if (stoppedBeforeVerify) return done({ status: stoppedBeforeVerify, error: stoppedBeforeVerify, findings: [] });
        const verifyRes = run("verify");
        if (verifyRes.kind !== "exit" || verifyRes.status !== 0) {
          return done({ status: "inconclusive", findings: [], error: verifyRes.kind === "exit" ? `verify-exit-${verifyRes.status}` : failRun(verifyRes, "verify") });
        }
        if (base.fixed.length === 0 && !spec.success.allowEmptyAudit) {
          return done({ status: "inconclusive", findings: [], error: "empty-audit-not-accepted" });
        }
        const finalStop = stopReason();
        if (finalStop) return done({ status: finalStop, error: finalStop });
        return done({ ok: true, status: "goal-met", goalSuccess: true, findings: [] });
      }

      const reproduced = [];
      for (const finding of deduped.findings) {
        const stoppedAt = stopReason();
        if (stoppedAt) return done({ status: stoppedAt, error: stoppedAt, reproduced: [...base.reproduced] });
        const res = run("reproduce", [finding.id]);
        if (res.kind !== "exit") return done({ status: "inconclusive", error: failRun(res, "reproduce"), reproduced: [...base.reproduced] });
        if (res.status === 1) { reproduced.push(finding.id); base.reproduced = [...reproduced]; }
        else if (res.status !== 0) return done({ status: "inconclusive", error: `reproduce-exit-${res.status}`, reproduced: [...base.reproduced] });
      }
      base.reproduced = [...reproduced];
      if (reproduced.length === 0) return done({ status: "inconclusive", error: "no-reproduced-findings" });
      if (!execute) return done({ ok: true, status: "preview" });

      const reproducedKey = reproduced.join(",");
      if (reproducedKey === previousReproducedKey) return done({ status: "no-progress", error: "no-progress" });
      previousReproducedKey = reproducedKey;

      for (const id of reproduced) {
        if (base.fixed.length >= spec.budget.maxFixes) return done({ status: "stopped-budget", error: "stopped-budget" });
        const stoppedAt = stopReason();
        if (stoppedAt) return done({ status: stoppedAt, error: stoppedAt });
        const fixRes = run("fix", [id]);
        if (fixRes.kind !== "exit" || fixRes.status !== 0) {
          return done({ status: "inconclusive", error: fixRes.kind === "exit" ? `fix-exit-${fixRes.status}` : failRun(fixRes, "fix") });
        }
        base.fixed = [...base.fixed, id];
        const stoppedBeforeVerify = stopReason();
        if (stoppedBeforeVerify) return done({ status: stoppedBeforeVerify, error: stoppedBeforeVerify });
        const verifyRes = run("verify", [id]);
        if (verifyRes.kind !== "exit" || verifyRes.status !== 0) {
          return done({ status: "inconclusive", error: verifyRes.kind === "exit" ? `verify-exit-${verifyRes.status}` : failRun(verifyRes, "verify") });
        }
        base.verified = [...base.verified, id];
      }
    }
    return done({ status: "stopped-budget", error: "stopped-budget" });
  } catch {
    return done({ error: "internal-error" });
  }
}

