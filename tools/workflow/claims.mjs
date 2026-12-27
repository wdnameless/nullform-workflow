/** Durable task coordination for cooperating agents; not an OS filesystem sandbox. */
import {
  constants, lstatSync, statSync, mkdirSync, readdirSync, openSync, closeSync,
  fstatSync, readSync, writeFileSync, fsyncSync, renameSync, rmdirSync,
} from "node:fs";
import { join, resolve, relative, isAbsolute, win32 } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { resolveNpmRunner } from "../installation/state.mjs";
import { validateOutcome, validateFailures, recovery, resumeFailures, requireAttempt, failureKey, recordFailure } from "./outcomes.mjs";
import {
  validateRootPath, validatePathWithinScope, resolveRealPath, getCanonicalPath,
  isInsideOrEqual, isSecretOrCredentialPath,
} from "../worktree-snapshot.mjs";

const TASK_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const CHANGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REQUIREMENT_ID = /^R\d+[a-z]?$/;
const HASH = /^[a-f0-9]{64}$/;
const TOKEN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const CONTRACT_LIMIT = 16 * 1024;
const MANIFEST_LIMIT = 64 * 1024;
const CLAIM_LIMIT = 128 * 1024;
const MAX_TOTAL_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const STATE = ".workflow/claims";
const LOCK = ".workflow/claims.lock";
const CONTRACT_KEYS = ["schemaVersion", "change", "requirements", "files", "checks"];
const GOAL_KEYS = [...CONTRACT_KEYS, "goal", "acceptance", "invariants", "budget"];
const RECORD_KEYS_V2 = ["version", "task", "owner", "token", "generation", "startedAt", "endsAt", "workspaceRoot", "baseCommit", "contractPath", "contractIdentity", "contractDigest", "manifestPath", "manifestIdentity", "manifestDigest", "contract", "fileIdentities", "history"];
const RECORD_KEYS = [...RECORD_KEYS_V2, "completion"];
const HISTORY_KEYS = ["owner", "generation", "contractDigest", "startedAt", "endsAt", "disposition"];
const COMPLETION_KEYS = ["disposition", "completedAt", "contractDigest", "manifestDigest", "fileIdentities", "fileDigests", "checks", "totalDurationMs"];
const CHECK_RESULT_KEYS = ["argv", "exitCode", "durationMs"];
const FILE_DIGEST_KEYS = ["path", "identity", "digest"];

function validateCompletion(record, files, invalid) {
  const c = record.completion;
  if (!exactObject(c, COMPLETION_KEYS)) invalid();
  if (c.disposition !== "completed") invalid();
  if (!timestamp(c.completedAt) || c.completedAt !== record.endsAt) invalid();
  if (typeof c.contractDigest !== "string" || !HASH.test(c.contractDigest) || c.contractDigest !== record.contractDigest) invalid();
  if (typeof c.manifestDigest !== "string" || !HASH.test(c.manifestDigest) || c.manifestDigest !== record.manifestDigest) invalid();
  if (!Number.isSafeInteger(c.totalDurationMs) || c.totalDurationMs < 0) invalid();
  if (!Array.isArray(c.fileIdentities) || c.fileIdentities.length !== files.length) invalid();
  for (let i = 0; i < c.fileIdentities.length; i++) {
    const id = c.fileIdentities[i];
    if (typeof id !== "string" || !id || !samePath(id, files[i])) invalid();
  }
  if (!Array.isArray(c.fileDigests) || c.fileDigests.length !== files.length) invalid();
  for (let i = 0; i < c.fileDigests.length; i++) {
    const fd = c.fileDigests[i];
    if (!exactObject(fd, FILE_DIGEST_KEYS)) invalid();
    if (typeof fd.path !== "string" || !fd.path || (fd.path !== record.contract.files[i] && fd.path !== literalPath(record.contract.files[i]))) invalid();
    if (typeof fd.identity !== "string" || !fd.identity || !samePath(fd.identity, files[i])) invalid();
    if (fd.digest !== null && (typeof fd.digest !== "string" || !HASH.test(fd.digest))) invalid();
  }
  if (!Array.isArray(c.checks) || c.checks.length !== record.contract.checks.length) invalid();
  for (let i = 0; i < c.checks.length; i++) {
    const ch = c.checks[i];
    if (!exactObject(ch, CHECK_RESULT_KEYS) || !Array.isArray(ch.argv)) invalid();
    if (!Number.isSafeInteger(ch.exitCode) || ch.exitCode !== 0 || !Number.isSafeInteger(ch.durationMs) || ch.durationMs < 0) invalid();
    if (ch.argv.length !== record.contract.checks[i].length || ch.argv.some((arg, j) => typeof arg !== "string" || arg !== record.contract.checks[i][j])) invalid();
  }
}

function fail(message, code = "ECLAIMSTATE") {
  const error = new Error(message);
  error.code = code;
  throw error;
}
function entry(path) {
  try { return lstatSync(path); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
function samePath(a, b) {
  return isInsideOrEqual(a, b) && isInsideOrEqual(b, a);
}
function workspace(root) {
  const full = validateRootPath(root);
  // The selected root must be a real directory, never a link to somewhere else.
  const info = entry(full);
  if (!info?.isDirectory() || info.isSymbolicLink()) fail("Workspace ancestor is not a plain directory; symlink/junction refused", "EPATH");
  // Ancestors above the root belong to the platform, not to this project: macOS makes
  // /var a symlink to /private/var, so inspecting them refuses every workspace on that
  // platform while protecting nothing the caller chose. The canonical resolution below
  // still folds whatever the platform does above it.
  const canonical = resolveRealPath(full);
  if (!canonical) fail("Workspace is not resolvable", "EPATH");
  return canonical;
}
function literalPath(value, maxLength = 256) {
  if (typeof value !== "string" || !value || value.length > maxLength || CONTROL.test(value) || /[*?\[\]{}:]/.test(value) || isAbsolute(value) || win32.isAbsolute(value)) {
    fail("Expected a bounded literal project-relative path", "EPATH");
  }
  const normalized = value.replace(/\\/g, "/");
  if (normalized.split("/").some((part) => !part || part === "." || part === ".." || /[. ]$/.test(part))) fail("Project-relative path has an ambiguous or escaping component", "EPATH");
  return normalized;
}
function checkedPath(root, rel, state = false) {
  const path = resolve(root, literalPath(rel));
  if (!validatePathWithinScope(path, root)) fail("Path escapes its canonical workspace", "EPATH");
  const parts = relative(root, path).split(/[\\/]/);
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    const info = entry(current);
    if (!info) break;
    if (info.isSymbolicLink() && (state || !validatePathWithinScope(current, root))) fail("Symlink/junction redirects protected authority", "EPATH");
    if (i < parts.length - 1 && !statSync(current).isDirectory()) fail("Path ancestor is not a directory", "EPATH");
  }
  return path;
}
function identity(root, rel, state = false) {
  const canonical = getCanonicalPath(checkedPath(root, rel, state));
  if (!canonical || !isInsideOrEqual(root, canonical) || samePath(root, canonical)) fail("Path identity is outside its workspace", "EPATH");
  return canonical;
}
function readBounded(root, rel, limit, state = false) {
  const path = checkedPath(root, rel, state);
  const before = entry(path);
  if (!before) fail("Required bounded file is missing", "ENOENT");
  if (state && before.isSymbolicLink()) fail("Claim authority cannot be a symlink/junction", "EPATH");
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW && !before.isSymbolicLink() ? constants.O_NOFOLLOW : 0));
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size > limit || (state && info.nlink !== 1)) fail("File is not a bounded independent regular file", "EBOUNDS");
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0, count;
    while (length < bytes.length && (count = readSync(descriptor, bytes, length, bytes.length - length, null)) > 0) length += count;
    const after = fstatSync(descriptor);
    const current = statSync(checkedPath(root, rel, state));
    if (length !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs || current.dev !== info.dev || current.ino !== info.ino) fail("File changed during bounded read; reconcile before retrying", "ECLAIMSTATE");
    const body = bytes.subarray(0, length);
    return { body, identity: identity(root, rel, state), digest: hash(body) };
  } finally { closeSync(descriptor); }
}
function hash(bytes) { return createHash("sha256").update(bytes).digest("hex"); }
function json(body, label) {
  try { return JSON.parse(body.toString("utf8")); }
  catch { fail(`Malformed ${label}; explicit operator reconciliation required`); }
}
function exactObject(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
function boundedArray(value, maximum) { return Array.isArray(value) && value.length > 0 && value.length <= maximum; }
function ownerValid(owner) { return typeof owner === "string" && owner.trim() && owner.length <= 256 && !CONTROL.test(owner); }
function timestamp(value) { return typeof value === "string" && Number.isFinite(Date.parse(value)); }
function taskId(task) {
  if (typeof task !== "string" || !TASK_ID.test(task)) fail("--task must be a lowercase alphanumeric/hyphen slug (1-64 characters)", "EARGS");
  return task;
}
function claimRel(task) { return `${STATE}/${taskId(task)}.json`; }
function validateContract(root, contract) {
  const keys = contract?.schemaVersion === 2 ? GOAL_KEYS : CONTRACT_KEYS;
  if (!exactObject(contract, keys) || ![1, 2].includes(contract.schemaVersion) || typeof contract.change !== "string" || !CHANGE_ID.test(contract.change) || !boundedArray(contract.requirements, 64) || contract.requirements.some((id) => typeof id !== "string" || !REQUIREMENT_ID.test(id)) || new Set(contract.requirements).size !== contract.requirements.length || !boundedArray(contract.files, 64) || !boundedArray(contract.checks, 16)) fail("Invalid bounded task contract", "ECONTRACT");
  if (contract.schemaVersion === 2) validateOutcome(contract, fail);
  const files = contract.files.map((file) => {
    const rel = literalPath(file);
    if (rel.split("/").some((part) => [".workflow", ".git"].includes(part.toLowerCase())) || isSecretOrCredentialPath(rel.toLowerCase())) fail("Task scope names reserved state, Git or credential authority", "ECONTRACT");
    const path = checkedPath(root, rel);
    if (entry(path) && !statSync(path).isFile()) fail("Task scope must name files, not directories", "ECONTRACT");
    return identity(root, rel);
  });
  if (new Set(files.map((path) => process.platform === "win32" ? path.toLowerCase() : path)).size !== files.length) fail("Task scope has duplicate canonical files", "ECONTRACT");
  if (contract.checks.some((argv) => !boundedArray(argv, 32) || argv.some((arg) => typeof arg !== "string" || CONTROL.test(arg) || Buffer.byteLength(arg, "utf8") > 1024) || !argv[0].trim())) fail("Task checks must be bounded argv arrays, never shell command strings", "ECONTRACT");
  return files;
}
function requirements(body, ids) {
  const rows = new Map();
  for (const row of body.toString("utf8").split(/\r?\n/)) {
    const match = /^\|\s*(R\d+[a-z]?)\s*\|/.exec(row);
    if (!match) continue;
    if (rows.has(match[1])) fail("Ambiguous requirement identity in manifest", "ECONTRACT");
    rows.set(match[1], row);
  }
  return ids.map((id) => {
    if (!rows.has(id)) fail("Task contract names an unknown manifest requirement", "ECONTRACT");
    return rows.get(id);
  });
}
function loadContract(root, contractPath) {
  const rel = literalPath(contractPath);
  const file = readBounded(root, rel, CONTRACT_LIMIT);
  const contract = json(file.body, "task contract");
  const fileIdentities = validateContract(root, contract);
  const manifestPath = `openspec/changes/${contract.change}/manifest.md`;
  const manifest = readBounded(root, manifestPath, MANIFEST_LIMIT);
  const rows = requirements(manifest.body, contract.requirements);
  return { contract, contractPath: rel, contractIdentity: file.identity, contractDigest: file.digest, manifestPath, manifestIdentity: manifest.identity, manifestDigest: manifest.digest, fileIdentities, rows };
}
function gitBase(root) {
  // Discovery stops at the workspace root: a parent-owned .git (a user's home,
  // a shared TMPDIR repo, a monorepo root) must not become this claim's base.
  // Direct presence of root/.git avoids upward discovery into parent repositories;
  // the null-base test proves the unrelated case, the git-fixture test the owned one.
  if (!entry(join(root, ".git"))) return null;
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith("GIT_")) delete env[key];
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_CEILING_DIRECTORIES = root;
  try {
    const base = execFileSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "rev-parse", "--verify", "HEAD"], { cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 10000, maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (!/^[a-f0-9]{40,64}$/.test(base)) fail("Git did not return a valid base commit");
    return base;
  } catch (error) {
    if (error?.code === "ECLAIMSTATE") throw error;
    return null;
  }
}
function readRecord(root, task) {
  const rel = claimRel(task);
  if (!entry(checkedPath(root, rel, true))) return null;
  const record = json(readBounded(root, rel, CLAIM_LIMIT, true).body, "task claim");
  const invalid = () => fail("Legacy or malformed task claim; explicit operator reconciliation required");
  const goal = record?.contract?.schemaVersion === 2;
  const isV2WithCompletion = exactObject(record, goal ? [...RECORD_KEYS, "failures"] : RECORD_KEYS);
  const isV2Legacy = !goal && exactObject(record, RECORD_KEYS_V2);
  if (!isV2WithCompletion && !isV2Legacy) invalid();
  if (isV2Legacy) record.completion = null;
  if (record.version !== 2 || record.task !== task || !ownerValid(record.owner) || typeof record.token !== "string" || !TOKEN.test(record.token) || !Number.isSafeInteger(record.generation) || record.generation < 1 || !timestamp(record.startedAt) || (record.endsAt !== null && !timestamp(record.endsAt)) || typeof record.workspaceRoot !== "string" || !samePath(root, record.workspaceRoot) || (record.baseCommit !== null && (typeof record.baseCommit !== "string" || !/^[a-f0-9]{40,64}$/.test(record.baseCommit))) || !HASH.test(record.contractDigest) || !HASH.test(record.manifestDigest) || !Array.isArray(record.history) || record.history.length > 64 || record.history.length !== record.generation - 1) invalid();
  const files = validateContract(root, record.contract);
  if (goal) validateFailures(record, invalid);
  if (typeof record.contractPath !== "string" || typeof record.contractIdentity !== "string" || typeof record.manifestIdentity !== "string" || record.manifestPath !== `openspec/changes/${record.contract.change}/manifest.md` || !isInsideOrEqual(root, record.contractIdentity) || samePath(root, record.contractIdentity) || !isInsideOrEqual(root, record.manifestIdentity) || samePath(root, record.manifestIdentity) || !Array.isArray(record.fileIdentities) || record.fileIdentities.length !== files.length || record.fileIdentities.some((file, i) => typeof file !== "string" || !samePath(file, files[i]))) invalid();
  literalPath(record.contractPath);
  for (let i = 0; i < record.history.length; i++) {
    const previous = record.history[i];
    if (!exactObject(previous, HISTORY_KEYS) || !ownerValid(previous.owner) || previous.generation !== i + 1 || !HASH.test(previous.contractDigest) || !timestamp(previous.startedAt) || !timestamp(previous.endsAt) || previous.disposition !== "released") invalid();
  }
  if (record.completion !== null) {
    validateCompletion(record, files, invalid);
  }
  return record;
}
function publicClaim(record) {
  const { token: _token, ...projection } = record;
  return projection;
}
function ensureState(root) {
  for (const rel of [".workflow", STATE]) {
    const path = checkedPath(root, rel, true);
    try { mkdirSync(path); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    if (!entry(path)?.isDirectory()) fail("Claim state must be a plain directory", "EPATH");
    checkedPath(root, rel, true);
  }
}
function transition(root, action) {
  ensureState(root);
  const lock = checkedPath(root, LOCK, true);
  try { mkdirSync(lock); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    fail("Workspace claim transition is busy or held; abandoned authority requires explicit operator reconciliation", "ECLAIMBUSY");
  }
  let uncertain = false;
  const publish = (record) => {
    const bytes = Buffer.from(JSON.stringify(record, null, 2) + "\n");
    if (bytes.length > CLAIM_LIMIT) fail("Claim state exceeds its byte bound; operator archival required", "EBOUNDS");
    const target = checkedPath(root, claimRel(record.task), true);
    const pending = checkedPath(root, `${STATE}/${record.task}.${randomUUID()}.pending`, true);
    uncertain = true;
    const fd = openSync(pending, "wx", 0o600);
    try { writeFileSync(fd, bytes); fsyncSync(fd); }
    finally { closeSync(fd); }
    checkedPath(root, claimRel(record.task), true);
    renameSync(pending, target);
    uncertain = false;
  };
  try { return action(publish); }
  finally {
    // A failed publication leaves both its lock and any pending bytes for reconciliation.
    if (!uncertain) rmdirSync(checkedPath(root, LOCK, true));
  }
}
function records(root) {
  const results = new Map();
  for (const name of readdirSync(checkedPath(root, STATE, true))) {
    if (!name.endsWith(".json") || !TASK_ID.test(name.slice(0, -5))) fail("Uncertain claim directory entry; explicit operator reconciliation required");
    const task = name.slice(0, -5);
    results.set(task, readRecord(root, task));
  }
  return results;
}

/** Acquisition alone returns the new generation's release token. */
export function claimTask(root, task, owner, contractPath) {
  taskId(task);
  if (!ownerValid(owner)) fail("--owner must be a non-empty bounded identity string", "EARGS");
  const canonical = workspace(root);
  return transition(canonical, (publish) => {
    const all = records(canonical);
    const previous = all.get(task);
    if (previous?.completion) fail(`Task "${task}" is permanently completed and cannot be reacquired`, "ECLAIMED");
    if (previous && previous.endsAt === null) fail("already-claimed", 409);
    if (previous?.history.length >= 64) fail("Claim history is full; explicit operator archival required", "EBOUNDS");
    const loaded = loadContract(canonical, contractPath);
    for (const other of all.values()) {
      if (other.endsAt === null && loaded.fileIdentities.some((file) => other.fileIdentities.some((owned) => samePath(file, owned)))) fail("Another active task owns an overlapping canonical file", "ECLAIMED");
    }
    const history = previous ? [...previous.history, {
      owner: previous.owner, generation: previous.generation, contractDigest: previous.contractDigest,
      startedAt: previous.startedAt, endsAt: previous.endsAt, disposition: "released",
    }] : [];
    const { rows: _rows, ...pinned } = loaded;
    const failures = resumeFailures(previous, loaded, owner, fail);
    const record = {
      version: 2, task, owner: owner.trim(), token: randomUUID(), generation: (previous?.generation ?? 0) + 1,
      startedAt: new Date().toISOString(), endsAt: null, workspaceRoot: canonical, baseCommit: gitBase(canonical),
      ...pinned, history, completion: null,
      ...(loaded.contract.schemaVersion === 2 ? { failures } : {}),
    };
    publish(record);
    return record;
  });
}

/** A fresh random token fences every generation; release never returns it. */
export function releaseTask(root, task, token) {
  taskId(task);
  const canonical = workspace(root);
  return transition(canonical, (publish) => {
    const record = readRecord(canonical, task);
    if (!record) fail(`No active claim for task "${task}"`, "ENOCLAIM");
    if (record.completion) fail(`Task "${task}" is already completed; completed tasks cannot be released`, "EENDED");
    if (record.endsAt !== null) fail(`Claim for task "${task}" already ended`, "EENDED");
    if (typeof token !== "string" || record.token !== token) fail("Claim token mismatch; refusing release without holder proof", "ETOKEN");
    record.endsAt = new Date().toISOString();
    publish(record);
    return publicClaim(record);
  });
}

export function readClaim(root, task) {
  taskId(task);
  const canonical = workspace(root);
  if (entry(checkedPath(canonical, LOCK, true))) fail("Claim transition is held; explicit operator reconciliation required", "ECLAIMBUSY");
  const record = readRecord(canonical, task);
  return record ? publicClaim(record) : null;
}

export function isClaimed(root, task) {
  const record = readClaim(root, task);
  return Boolean(record && record.endsAt === null);
}

/**
 * A token-owning agent can complete a task only after executing all pinned checks
 * successfully on unchanged scoped files and pinned contract/manifest.
 */
function snapshotScopedFiles(canonical, contractFiles, fileIdentities) {
  const files = [];
  for (let i = 0; i < contractFiles.length; i++) {
    const rel = literalPath(contractFiles[i]);
    const ident = identity(canonical, rel);
    if (!samePath(ident, fileIdentities[i])) {
      fail("Task file identity changed; reconcile explicitly", "ECONTRACT");
    }
    const p = checkedPath(canonical, rel);
    const e = entry(p);
    let digest = null;
    if (e) {
      if (!e.isFile()) fail("Scoped task product must be a regular file", "ECONTRACT");
      digest = readBounded(canonical, rel, CLAIM_LIMIT).digest;
    }
    files.push({ path: rel, identity: fileIdentities[i], exists: Boolean(e), digest });
  }
  return files;
}

function checkFailure(error) {
  if (error.code === "ENOBUFS" || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return ["Task check output exceeded maximum buffer bound", "EBOUNDS"];
  if (error.code === "ETIMEDOUT" || error.killed) return ["Task check timed out", "ETIMEOUT"];
  if (error.code === "ENOENT") return ["Task check command not found", "ENOENT"];
  if (typeof error.status === "number" && error.status !== 0) return [`Task check failed with exit code ${error.status}`, "ECHECKFAILED"];
  if (error.signal) return [`Task check terminated by signal ${error.signal}`, "ECHECKFAILED"];
  return ["Task check execution failed", "ECHECKFAILED"];
}

function reportFailure(root, { task, token, kind, requirement }) {
  const canonical = workspace(root);
  return transition(canonical, publish => {
    const record = readRecord(canonical, taskId(task));
    if (!record || record.endsAt !== null || !record.failures) fail("Active goal contract required", "ENOCLAIM");
    if (record.token !== token) fail("Claim token mismatch", "ETOKEN");
    if (kind === "check") fail("Check failures are recorded by complete", "EARGS");
    requireAttempt(record, fail);
    return recordFailure(record, publish, kind, requirement, fail);
  });
}

export { checkedPath, readBounded, taskId, validateContract, snapshotScopedFiles, workspace };

export function runTaskCheck(cwd, argv, timeout = MAX_TOTAL_TIMEOUT_MS, maxBuffer = MAX_OUTPUT_BYTES) {
  const started = Date.now();
  try {
    let [command, ...args] = argv;
    if (process.platform === "win32" && /^npm(?:\.cmd)?$/i.test(command)) {
      const runner = resolveNpmRunner();
      if (!runner.usesNode) throw Object.assign(new Error("npm-cli.js not found"), { code: "ENOENT" });
      command = runner.command;
      args.unshift(...runner.prefixArgs);
    }
    execFileSync(command, args, {
      cwd, windowsHide: true, timeout, killSignal: "SIGKILL", maxBuffer, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const [message, code] = checkFailure(error);
    throw Object.assign(new Error(message, { cause: error }), { code });
  }
  return { argv, exitCode: 0, durationMs: Math.max(0, Date.now() - started) };
}

export function completeTask(root, task, token, options = {}) {
  taskId(task);
  if (typeof token !== "string" || !TOKEN.test(token)) fail("Claim token mismatch; refusing completion without holder proof", "ETOKEN");
  if (options !== undefined) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      fail("Completion options must be an object", "EARGS");
    }
    for (const key of Object.keys(options)) {
      if (key !== "totalTimeoutMs" && key !== "maxOutputBytes") {
        fail(`Unknown completion option: ${key}`, "EARGS");
      }
    }
  }
  let totalTimeoutMs = MAX_TOTAL_TIMEOUT_MS;
  if (options?.totalTimeoutMs !== undefined) {
    if (!Number.isSafeInteger(options.totalTimeoutMs) || options.totalTimeoutMs <= 0 || options.totalTimeoutMs > MAX_TOTAL_TIMEOUT_MS) {
      fail(`totalTimeoutMs must be a positive integer <= ${MAX_TOTAL_TIMEOUT_MS}`, "EARGS");
    }
    totalTimeoutMs = options.totalTimeoutMs;
  }
  let maxOutputBytes = MAX_OUTPUT_BYTES;
  if (options?.maxOutputBytes !== undefined) {
    if (!Number.isSafeInteger(options.maxOutputBytes) || options.maxOutputBytes <= 0 || options.maxOutputBytes > MAX_OUTPUT_BYTES) {
      fail(`maxOutputBytes must be a positive integer <= ${MAX_OUTPUT_BYTES}`, "EARGS");
    }
    maxOutputBytes = options.maxOutputBytes;
  }
  const canonical = workspace(root);
  return transition(canonical, (publish) => {
    const record = readRecord(canonical, task);
    if (!record) fail(`No active claim for task "${task}"`, "ENOCLAIM");
    if (record.completion) {
      if (record.token !== token) fail("Claim token mismatch; refusing completion without holder proof", "ETOKEN");
      if (!samePath(record.workspaceRoot, canonical)) fail("Workspace root mismatch for completed task", "ECONTRACT");
      const currentContract = readBounded(canonical, record.contractPath, CONTRACT_LIMIT);
      if (currentContract.identity !== record.contractIdentity || currentContract.digest !== record.contractDigest) {
        fail("Pinned contract identity or digest changed; reconcile explicitly", "ECONTRACT");
      }
      const currentManifest = readBounded(canonical, record.manifestPath, MANIFEST_LIMIT);
      if (currentManifest.identity !== record.manifestIdentity || currentManifest.digest !== record.manifestDigest) {
        fail("Pinned manifest identity or digest changed; reconcile explicitly", "ECONTRACT");
      }
      const currentFiles = snapshotScopedFiles(canonical, record.contract.files, record.fileIdentities);
      for (let i = 0; i < currentFiles.length; i++) {
        const curr = currentFiles[i];
        const fd = record.completion.fileDigests[i];
        if (curr.exists !== (fd.digest !== null)) {
          fail("Scoped product file existence changed since completion", "ECLAIMSTATE");
        }
        if (curr.digest !== fd.digest) {
          fail("Scoped product file bytes changed since completion", "ECLAIMSTATE");
        }
      }
      return publicClaim(record);
    }
    if (record.endsAt !== null) fail(`Claim for task "${task}" already ended`, "EENDED");
    if (record.token !== token) fail("Claim token mismatch; refusing completion without holder proof", "ETOKEN");

    if (record.failures) requireAttempt(record, fail);
    const beforeContract = readBounded(canonical, record.contractPath, CONTRACT_LIMIT);
    if (beforeContract.identity !== record.contractIdentity || beforeContract.digest !== record.contractDigest) {
      fail("Pinned contract identity or digest changed; reconcile explicitly", "ECONTRACT");
    }
    const parsedContract = json(beforeContract.body, "task contract");
    if (JSON.stringify(parsedContract) !== JSON.stringify(record.contract)) {
      fail("Pinned contract content changed", "ECONTRACT");
    }

    const beforeManifest = readBounded(canonical, record.manifestPath, MANIFEST_LIMIT);
    if (beforeManifest.identity !== record.manifestIdentity || beforeManifest.digest !== record.manifestDigest) {
      fail("Pinned manifest identity or digest changed; reconcile explicitly", "ECONTRACT");
    }

    const beforeFiles = snapshotScopedFiles(canonical, record.contract.files, record.fileIdentities);

    const startTime = Date.now();
    const deadline = startTime + totalTimeoutMs;
    const checkResults = [];

    for (const argv of record.contract.checks) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) fail("Task checks exceeded total wall-clock timeout", "ETIMEOUT");
      try {
        checkResults.push(runTaskCheck(canonical, argv, remaining, maxOutputBytes));
      } catch (error) {
        const { message, code } = error;
        if (!record.failures) fail(message, code);
        const reason = failureKey(checkResults.length + 1, error.cause);
        const next = recordFailure(record, publish, "check", reason, fail);
        fail(`${message}; recovery: ${next.action}, remaining: ${next.remaining}`, code);
      }
    }

    const totalDurationMs = Math.max(0, Date.now() - startTime);

    const afterContract = readBounded(canonical, record.contractPath, CONTRACT_LIMIT);
    if (afterContract.identity !== record.contractIdentity || afterContract.digest !== record.contractDigest) {
      fail("Pinned contract was mutated during check execution", "ECONTRACT");
    }
    const afterManifest = readBounded(canonical, record.manifestPath, MANIFEST_LIMIT);
    if (afterManifest.identity !== record.manifestIdentity || afterManifest.digest !== record.manifestDigest) {
      fail("Pinned manifest was mutated during check execution", "ECONTRACT");
    }

    const afterFiles = snapshotScopedFiles(canonical, record.contract.files, record.fileIdentities);
    for (let i = 0; i < afterFiles.length; i++) {
      const prev = beforeFiles[i];
      const curr = afterFiles[i];
      if (curr.exists !== prev.exists) {
        fail(`Scoped file existence mutated during check execution: ${curr.path}`, "ECLAIMSTATE");
      }
      if (curr.digest !== prev.digest) {
        fail(`Scoped file bytes mutated during check execution: ${curr.path}`, "ECLAIMSTATE");
      }
    }

    const completedAt = new Date().toISOString();
    record.endsAt = completedAt;
    record.completion = {
      disposition: "completed",
      completedAt,
      contractDigest: record.contractDigest,
      manifestDigest: record.manifestDigest,
      fileIdentities: record.fileIdentities,
      fileDigests: afterFiles.map(({ path, identity: id, digest }) => ({ path, identity: id, digest })),
      checks: checkResults,
      totalDurationMs,
    };
    publish(record);
    return publicClaim(record);
  });
}

export function verifiedGoal(root, task) {
  const record = readClaim(root, task);
  if (!record) fail("Missing task claim", "ENOCLAIM");
  if (record.contract.schemaVersion !== 2 || !record.completion) fail("Completed goal contract required", "ECONTRACT");
  const canonical = record.workspaceRoot;
  const revision = gitBase(canonical);
  if (revision !== record.baseCommit || (!revision && entry(join(canonical, ".git")))) fail("Unverified or changed revision", "ESTALE");
  const loaded = loadContract(canonical, record.contractPath);
  if (["contractIdentity", "contractDigest", "manifestIdentity", "manifestDigest"].some(k => loaded[k] !== record[k]) ||
      JSON.stringify(loaded.contract) !== JSON.stringify(record.contract)) fail("Pinned evidence changed", "ESTALE");
  const files = snapshotScopedFiles(canonical, record.contract.files, record.fileIdentities);
  if (files.some((file, i) => file.digest !== record.completion.fileDigests[i].digest)) fail("Scoped evidence changed", "ESTALE");
  return record;
}

export function isCompleted(root, task) {
  const record = readClaim(root, task);
  return Boolean(record && record.completion);
}

/** An active packet is a projection of pinned task authority, never generic instructions. */
export function contextPacket(root, { change, task } = {}) {
  if (typeof change !== "string" || !CHANGE_ID.test(change)) fail("--change must be an alphanumeric slug", "EARGS");
  taskId(task);
  const canonical = workspace(root);
  const claim = readClaim(canonical, task);
  if (!claim) fail("No task claim; acquire explicit task authority first", "ENOCLAIM");
  if (claim.endsAt !== null) fail("Ended task cannot provide active execution authority", "EENDED");
  if (claim.contract.change !== change) fail("Requested change does not match the task contract", "ECONTRACT");
  const loaded = loadContract(canonical, claim.contractPath);
  for (const field of ["contractIdentity", "contractDigest", "manifestIdentity", "manifestDigest"]) {
    if (loaded[field] !== claim[field]) fail("Pinned contract or requirement identity changed; reconcile explicitly", "ECONTRACT");
  }
  if (JSON.stringify(loaded.contract) !== JSON.stringify(claim.contract)) fail("Pinned contract content changed", "ECONTRACT");
  if (claim.failures) {
    return {
      version: 3, change, task, generation: claim.generation, contract: loaded.contract,
      requirements: loaded.rows, recovery: recovery(claim),
    };
  }
  return {
    version: 2, change, task, claim, contract: claim.contract,
    workspaceRoot: claim.workspaceRoot, baseCommit: claim.baseCommit,
    requirementsSource: { path: claim.manifestPath, identity: claim.manifestIdentity, digest: claim.manifestDigest },
    goalAncestry: { requirements: loaded.rows }, scope: { files: claim.contract.files }, verification: claim.contract.checks,
  };
}

export function runClaimCommand(command, root, flags, positionalCount = 1) {
  try {
    const allowed = {
      claim: ["root", "task", "owner", "contract"], release: ["root", "task", "token"], context: ["root", "task", "change"],
      complete: ["root", "task", "token"],
      "report-failure": ["root", "task", "token", "kind", "requirement"],
    }[command];
    if (!allowed || positionalCount !== 1 || !flags || Object.keys(flags).some((key) => !allowed.includes(key) || typeof flags[key] !== "string")) fail("Unknown flags, extra positional arguments or missing flag values", "EARGS");
    if (command === "claim") {
      if (typeof flags.contract !== "string") fail("Use --task SLUG --owner IDENTITY --contract PROJECT_RELATIVE_JSON", "EARGS");
      console.log(JSON.stringify({ ok: true, claim: claimTask(root, flags.task, flags.owner, flags.contract) }, null, 2));
    } else if (command === "release") {
      if (typeof flags.token !== "string") fail("Use --task SLUG --token TOKEN", "EARGS");
      console.log(JSON.stringify({ ok: true, released: releaseTask(root, flags.task, flags.token) }, null, 2));
    } else if (command === "report-failure") {
      console.log(JSON.stringify({ ok: true, recovery: reportFailure(root, flags) }));
    } else if (command === "complete") {
      if (typeof flags.token !== "string" || typeof flags.task !== "string") fail("Use --task SLUG --token TOKEN", "EARGS");
      console.log(JSON.stringify({ ok: true, completed: completeTask(root, flags.task, flags.token) }, null, 2));
    } else {
      console.log(JSON.stringify(contextPacket(root, { change: flags.change, task: flags.task }), null, 2));
    }
    return 0;
  } catch (error) {
    // Do not echo native JSON parse diagnostics or argv; either may contain authority.
    console.error(`workflow ${command} error: ${error.message}`);
    return (error.code === "ECLAIMED" || error.code === 409) ? 3 : 1;
  }
}
