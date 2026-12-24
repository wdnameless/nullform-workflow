import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const FILE = "outcome-history.json";
const LOCK = "outcome-history.lock";
const VERSION = 1;
const MAX_RECORDS = 128;
const MAX_COUNT = 1e9;
const MAX_BYTES = 1e15;
const MAX_COST = 1e9;
const CONTROL = /[\x00-\x1f\x7f]/;
const HASH = /^[a-f0-9]{64}$/;
const STATUSES = new Set(["pass", "fail", "partial", "unverified"]);
const STORED = new Set(["pass", "fail", "unverified"]);
const SOURCES = new Set(["automatic", "observed"]);
const LOCK_WAIT_MS = 500;
const LOCK_STALE_MS = 30000;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const KEYS = ["project", "model", "profile", "files", "suites", "source", "status", "tested", "failed", "checked",
  "total", "durationMs", "toolCalls", "costUsd", "initialContext", "peakContext", "savedBytes"];
const sleeper = new Int32Array(new SharedArrayBuffer(4));

function fail(message, code) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function sha(value) {
  return createHash("sha256").update(value).digest("hex");
}

function digest(parts) {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${Buffer.byteLength(part)}:`).update(part);
  return hash.digest("hex");
}

function bounded(value, limit) {
  return Number.isSafeInteger(value) && value >= 0 && value <= limit;
}

function identity(value, label, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max || CONTROL.test(value)) fail(`${label} is invalid`, "EINVAL");
  return sha(value);
}

function hashSet(value, label) {
  if (!Array.isArray(value) || value.length > 10000) fail(`${label} must be a bounded string array`, "EINVAL");
  const items = new Set();
  for (const entry of value) {
    if (typeof entry !== "string" || !entry || entry.length > 1024 || CONTROL.test(entry)) fail(`${label} contains an invalid entry`, "EINVAL");
    const normalized = entry.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+/g, "/").replace(/\/+$/, "");
    if (!normalized) fail(`${label} contains an empty entry`, "EINVAL");
    items.add(normalized);
  }
  return digest([...items].sort());
}

function count(value, label, limit = MAX_COUNT, required = true) {
  if (value === null || value === undefined) {
    if (required) fail(`${label} must be a bounded number`, "EINVAL");
    return null;
  }
  if (!bounded(value, limit)) fail(`${label} must be a bounded number`, "EINVAL");
  return value;
}

function spend(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) fail("cost must be an object", "EINVAL");
  const total = value.total_usd;
  if (total === null || total === undefined) return null;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0 || total > MAX_COST) fail("cost.total_usd is invalid", "EINVAL");
  return total;
}

function normalize(observation) {
  if (!observation || typeof observation !== "object" || Array.isArray(observation)) fail("Observation must be an object", "EINVAL");
  if (!STATUSES.has(observation.status) || !SOURCES.has(observation.source)) fail("Unsupported status or source", "EINVAL");
  return {
    project: identity(observation.project, "project", 4096),
    model: identity(observation.model, "model", 512),
    profile: identity(observation.profile, "profile", 256),
    files: hashSet(observation.files, "files"),
    suites: hashSet(observation.suites, "suites"),
    source: observation.source,
    status: observation.status === "partial" ? "unverified" : observation.status,
    tested: count(observation.tested, "tested"),
    failed: count(observation.failed, "failed"),
    checked: count(observation.checked, "checked"),
    total: count(observation.total, "total"),
    durationMs: count(observation.durationMs, "durationMs", 1e12),
    toolCalls: count(observation.toolCalls, "toolCalls", MAX_COUNT, false),
    costUsd: spend(observation.cost),
    initialContext: count(observation.initialContext, "initialContext", MAX_COUNT, false),
    peakContext: count(observation.peakContext, "peakContext", MAX_COUNT, false),
    savedBytes: count(observation.savedBytes, "savedBytes", MAX_BYTES, false),
  };
}

function validStored(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  if (Object.keys(record).length !== KEYS.length || !KEYS.every(key => Object.hasOwn(record, key))) return false;
  if (![record.project, record.model, record.profile, record.files, record.suites].every(value => typeof value === "string" && HASH.test(value))) return false;
  if (!SOURCES.has(record.source) || !STORED.has(record.status)) return false;
  if (!["tested", "failed", "checked", "total"].every(key => bounded(record[key], MAX_COUNT))) return false;
  if (!bounded(record.durationMs, 1e12)) return false;
  if (!["toolCalls", "initialContext", "peakContext"].every(key => record[key] === null || bounded(record[key], MAX_COUNT))) return false;
  if (!(record.savedBytes === null || bounded(record.savedBytes, MAX_BYTES))) return false;
  return record.costUsd === null || (typeof record.costUsd === "number" && Number.isFinite(record.costUsd) && record.costUsd >= 0 && record.costUsd <= MAX_COST);
}

const cohortKeys = ['project', 'model', 'profile', 'source', 'files', 'suites'];

function lstatQuiet(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function ensureDirectory(directory) {
  if (typeof directory !== "string" || !isAbsolute(directory) || directory.length > 4096 || CONTROL.test(directory)) {
    fail("History directory must be an absolute path", "EINVAL");
  }
  let stat = lstatQuiet(directory);
  if (!stat) {
    mkdirSync(directory, { recursive: true });
    stat = lstatSync(directory);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail("History directory must be a real directory", "EPATH");
}

function readHistory(path) {
  const stat = lstatQuiet(path);
  if (!stat) return [];
  if (stat.isSymbolicLink() || !stat.isFile()) fail("Outcome history must be a regular file", "EPATH");
  if (stat.size > 256 * 1024) fail("Oversized history preserved without modification", "ECORRUPT");
  const fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  let text;
  try {
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("Outcome history is corrupted; preserved without modification", "ECORRUPT");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.version !== VERSION ||
      !Array.isArray(parsed.records) || !parsed.records.every(validStored)) {
    fail("Outcome history has an unsupported or corrupted shape; preserved without modification", "ECORRUPT");
  }
  return parsed.records;
}

function writeHistory(directory, path, records) {
  const temp = join(directory, `.${FILE}.${process.pid}.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify({ version: VERSION, records })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const target = lstatQuiet(path);
    if (target && (target.isSymbolicLink() || !target.isFile())) fail("Outcome history must be a regular file", "EPATH");
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

function clearStale(path, stat) {
  if (Date.now() - stat.mtimeMs <= LOCK_STALE_MS) return false;
  const again = lstatQuiet(path);
  if (!again || again.isSymbolicLink() || !again.isFile() || again.mtimeMs !== stat.mtimeMs || again.ino !== stat.ino) return false;
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

function withLock(directory, run) {
  const path = join(directory, LOCK);
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd;
  for (;;) {
    const stat = lstatQuiet(path);
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) fail("Outcome history lock must be a regular file", "EPATH");
    try {
      fd = openSync(path, "wx");
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (stat && clearStale(path, stat)) continue;
      if (Date.now() >= deadline) fail("Outcome history is busy", "ELOCKED");
      Atomics.wait(sleeper, 0, 0, 4 + Math.floor(Math.random() * 8));
    }
  }
  try {
    writeFileSync(fd, `${process.pid}\n`);
    return run();
  } finally {
    closeSync(fd);
    try { unlinkSync(path); } catch {}
  }
}

function summarize(samples, previousVerified, currentStatus) {
  let pass = 0, fail = 0, unverified = 0, costTotal = 0, costKnown = true;
  const durations = [];
  for (const sample of samples) {
    if (sample.status === "pass") pass++;
    else if (sample.status === "fail") fail++;
    else unverified++;
    durations.push(sample.durationMs);
    if (sample.costUsd === null) costKnown = false;
    else costTotal += sample.costUsd;
  }
  durations.sort((a, b) => a - b);
  const mid = durations.length >> 1;
  const medianMs = durations.length % 2 ? durations[mid] : (durations[mid - 1] + durations[mid]) / 2;
  let trend = "unknown";
  if ((currentStatus === "pass" || currentStatus === "fail") && previousVerified) {
    if (currentStatus === previousVerified.status) trend = "unchanged";
    else trend = currentStatus === "pass" ? "recovered" : "regressed";
  }
  return {
    samples: samples.length, pass, fail, unverified, trend, medianMs,
    costPerPass: pass > 0 && costKnown ? costTotal / pass : null,
  };
}

export function recordOutcome(directory, observation) {
  const record = normalize(observation);
  ensureDirectory(directory);
  const path = join(directory, FILE);
  return withLock(directory, () => {
    const retained = [...readHistory(path), record].slice(-MAX_RECORDS);
    writeHistory(directory, path, retained);
    const samples = retained.filter(sample => cohortKeys.every(key => sample[key] === record[key]));
    const previousVerified = samples.findLast(sample => sample !== record && sample.status !== "unverified");
    return summarize(samples, previousVerified, record.status);
  });
}
