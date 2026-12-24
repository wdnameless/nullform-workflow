import { createHash } from "node:crypto";

function exact(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function bounded(n, min, max) {
  return Number.isSafeInteger(n) && n >= min && n <= max;
}

export function validateOutcome(contract, fail) {
  const { goal, acceptance, invariants, budget, requirements, checks } = contract;
  if (typeof goal !== "string" || !goal.trim() || goal.length > 512 || /[\x00-\x1f\x7f]/.test(goal) ||
      !exact(budget, ["attempts", "contextResets"]) || !bounded(budget.attempts, 1, 32) ||
      !bounded(budget.contextResets, 0, budget.attempts - 1) || !Array.isArray(acceptance) || !acceptance.length ||
      !Array.isArray(invariants)) fail("Invalid goal, criteria or recovery budget", "ECONTRACT");
  const ids = new Set();
  const used = new Set();
  for (const criterion of [...acceptance, ...invariants]) {
    if (!exact(criterion, ["requirement", "check"]) || !requirements.includes(criterion.requirement) ||
        ids.has(criterion.requirement) || !bounded(criterion.check, 1, checks.length)) {
      fail("Each outcome must bind a unique requirement to a check numbered from 1", "ECONTRACT");
    }
    ids.add(criterion.requirement);
    used.add(criterion.check);
  }
  if (ids.size !== requirements.length || used.size !== checks.length) fail("Unmapped requirement or check", "ECONTRACT");
}

const reports = ["regression", "oracle-reject", "spec-error"];

export function validateFailures(record, invalid) {
  const { failures, contract, generation } = record;
  if (!Array.isArray(failures) || failures.length > contract.budget.attempts) invalid();
  let previous = 1;
  for (const event of failures) {
    if (!exact(event, ["generation", "kind", "reason"]) || !bounded(event.generation, previous, generation)) invalid();
    if (event.kind === "check") {
      if (typeof event.reason !== "string" || !/^\d+:[A-Z0-9_]+:[a-f0-9]{64}$/.test(event.reason) ||
          !bounded(Number(event.reason.split(":")[0]), 1, contract.checks.length)) invalid();
    } else if (!reports.includes(event.kind) || !contract.requirements.includes(event.reason)) invalid();
    previous = event.generation;
  }
}

export function recovery(record) {
  const { failures, generation, contract: { budget } } = record;
  const remaining = budget.attempts - failures.length;
  const resetsLeft = budget.contextResets - new Set(failures.filter(e => e.generation < generation).map(e => e.generation)).size;
  const last = failures.at(-1);
  let action = "continue";
  if (last?.kind === "spec-error") action = "revise-spec";
  else if (!remaining) action = "escalate";
  else if (last?.generation === generation) {
    const previous = failures.at(-2);
    if (previous?.generation === generation && previous.kind === last.kind &&
        (last.kind === "regression" || previous.reason === last.reason)) {
      action = resetsLeft === 0 ? "escalate" : last.kind === "regression" ? "diagnose" : "fresh-context";
    } else action = "retry";
  }
  return { action, remaining, resetsLeft, lastFailure: last ?? null };
}

export function requireAttempt(record, fail) {
  const { action } = recovery(record);
  if (action !== "continue" && action !== "retry") fail(`Recovery required: ${action}`, "ERECOVERY");
}

export function resumeFailures(previous, loaded, owner, fail) {
  if (!previous?.failures?.length) return [];
  const { action, resetsLeft } = recovery(previous);
  if (action === "revise-spec" || action === "escalate" ||
      (!resetsLeft && previous.failures.at(-1).generation === previous.generation)) {
    fail(`Operator review required: ${action === "revise-spec" ? action : "escalate"}`, "ERECOVERY");
  }
  if (previous.contractDigest !== loaded.contractDigest || previous.manifestDigest !== loaded.manifestDigest) {
    fail("Cannot replace failed task contract or manifest", "ECONTRACT");
  }
  if (previous.owner === owner.trim()) fail("Recovery requires a different owner", "ERECOVERY");
  return previous.failures;
}

export function recordFailure(record, publish, kind, reason, fail) {
  if (kind !== "check" && (!reports.includes(kind) || !record.contract.requirements.includes(reason))) {
    fail("Expected regression, oracle-reject or spec-error and a pinned requirement", "EARGS");
  }
  record.failures.push({ generation: record.generation, kind, reason });
  publish(record);
  return recovery(record);
}

export function failureKey(index, error) {
  const digest = createHash("sha256").update(String(error.status ?? error.code ?? error.signal));
  for (const stream of [error.stderr, error.stdout]) {
    digest.update("\0").update(String(stream ?? "").replace(/\b(duration_ms:|time=)\s*[\d.]+/g, "$1"));
  }
  const status = error.status ?? error.code ?? error.signal ?? "UNKNOWN";
  return `${index}:${String(status).replace(/[^A-Z0-9_]/g, "_")}:${digest.digest("hex")}`;
}
