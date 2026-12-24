import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

function load(path) {
  const file = statSync(path);
  if (!file.isFile() || file.size > 2 ** 20) throw new Error("Unbounded benchmark input");
  return JSON.parse(readFileSync(path, "utf8"));
}

const count = n => Number.isSafeInteger(n) && n >= 0;
const label = s => typeof s === "string" && s.trim() && s.length <= 160 && !/[\x00-\x1f]/.test(s);

function observation(root, source) {
  const run = typeof source === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(source)
    ? load(join(root, "bench", "runs", source, "result.json")) : source;
  if (!run || !label(run.task) || !label(run.model) || !label(run.arm) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(run.baseSha) || !count(run.run) ||
      !["ok", "timeout", "error"].includes(run.status) || !Array.isArray(run.checks) || !run.checks.length ||
      run.checks.some(c => !label(c?.cmd) || typeof c.passed !== "boolean")) throw new Error("Missing comparison evidence");
  const usage = run.usage ?? run.cost?.total;
  const cost = run.cost?.total_usd ?? usage?.cost?.total;
  const accepted = run.status === "ok" && run.checks.every(c => c.passed) &&
    (run.safetyViolations === undefined || run.safetyViolations === 0);
  const fields = ["input", "output", "cacheRead", "cacheWrite"];
  const tokens = fields.every(k => count(usage?.[k])) ? fields.reduce((sum, k) => sum + usage[k], 0) : null;
  return {
    arm: run.arm, task: run.task, model: run.model, baseSha: run.baseSha, run: run.run,
    checks: run.checks.map(c => c.cmd), accepted,
    failed: run.checks.filter(c => !c.passed).map(c => c.cmd),
    metrics: {
      ...Object.fromEntries(["initialContext", "peakContext", "toolCalls", "humanInterventions", "safetyViolations"]
        .map(k => [k, count(run[k]) ? run[k] : null])),
      ...Object.fromEntries(fields.map(k => [k, count(usage?.[k]) ? usage[k] : null])),
      retries: count(run.retries) ? run.retries : null,
      durationMs: count(run.durationMs) ? run.durationMs : null,
      tokens, costUsd: Number.isFinite(cost) && cost >= 0 ? cost : null,
    },
  };
}

export function compare(root, { input }) {
  const { pairs } = load(resolve(root, input));
  if (!Array.isArray(pairs) || !pairs.length || pairs.length > 200) throw new Error("Expected 1..200 pairs");
  const seen = new Set();
  let arms;
  let baselineAccepted = 0;
  let candidateAccepted = 0;
  const metrics = {};
  const rows = pairs.map(({ baseline, candidate }) => {
    const a = observation(root, baseline);
    const b = observation(root, candidate);
    arms ??= [a.arm, b.arm];
    const key = JSON.stringify([a.task, a.model, a.baseSha, a.run]);
    if (seen.has(key) || a.arm === b.arm || arms[0] !== a.arm || arms[1] !== b.arm ||
        a.task !== b.task || a.model !== b.model || a.baseSha !== b.baseSha || a.run !== b.run ||
        JSON.stringify(a.checks) !== JSON.stringify(b.checks)) throw new Error("Unpaired or duplicate benchmark results");
    seen.add(key);
    baselineAccepted += Number(a.accepted);
    candidateAccepted += Number(b.accepted);
    for (const [field, value] of Object.entries(a.metrics)) {
      const other = b.metrics[field];
      const metric = metrics[field] ??= { pairs: 0, baseline: null, candidate: null, delta: null };
      if (value === null || other === null) continue;
      metric.pairs++;
      metric.baseline = (metric.baseline ?? 0) + value;
      metric.candidate = (metric.candidate ?? 0) + other;
      metric.delta = metric.candidate - metric.baseline;
    }
    return { task: a.task, model: a.model, baseSha: a.baseSha, run: a.run,
      sources: [baseline, candidate].map(s => typeof s === "string" ? "bench/runs" : "operator"),
      baseline: a.metrics, candidate: b.metrics, accepted: [a.accepted, b.accepted],
      regressions: b.failed.filter(cmd => !a.failed.includes(cmd)).map(cmd => a.checks.indexOf(cmd) + 1) };
  });
  const costPerAccepted = ["baseline", "candidate"].map((arm, i) => {
    const accepted = i ? candidateAccepted : baselineAccepted;
    if (!accepted || rows.some(r => r[arm].costUsd === null)) return null;
    return rows.reduce((sum, r) => sum + r[arm].costUsd, 0) / accepted;
  });
  const cacheHitRate = ["baseline", "candidate"].map(arm => {
    const { input, cacheRead, cacheWrite } = metrics;
    if ([input, cacheRead, cacheWrite].some(m => m.pairs !== pairs.length)) return null;
    const total = input[arm] + cacheRead[arm] + cacheWrite[arm];
    return total ? cacheRead[arm] / total : null;
  });
  const acceptanceLosses = rows.filter(r => r.accepted[0] && !r.accepted[1]).length;
  const firstRuns = rows.filter(r => r.run === 1);
  const passAt1 = [0, 1].map(i => firstRuns.length ? firstRuns.filter(r => r.accepted[i]).length / firstRuns.length : null);
  return { ok: true, arms, pairs: pairs.length, acceptanceRate: [baselineAccepted / pairs.length, candidateAccepted / pairs.length],
    acceptanceLosses, passAt1, costPerAccepted, cacheHitRate,
    regressions: rows.reduce((n, r) => n + r.regressions.length, 0), metrics, rows };
}
