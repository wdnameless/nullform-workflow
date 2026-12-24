import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CONTROL = /[\x00-\x1f\x7f]/;
const QUERY_TIMEOUT_MS = 15000;
const MAX_IDS = 50;
const MAX_TASKS = 256;
const MAX_COMPLETED = 1024;
const MAX_FILES_PER_TASK = 64;
const MAX_SYMBOLS_PER_TASK = 32;
const MAX_BLOCKED_BY = 256;
const MAX_TOTAL_SYMBOLS = 512;
const MAX_INPUT_BYTES = 1024 * 1024;
export const EXPECTED_GORTEX_SHA256 = "e0e366f31ccf79f99ae66e0d0fb3fa006ec8bbda7019bf935329452f74ac0fb7";

export class RouteError extends Error {
  constructor(message) {
    super(message);
    this.name = "RouteError";
    this.code = "EROUTE";
  }
}

function fail(message) {
  throw new RouteError(message);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value, label, max = 512) {
  if (typeof value !== "string" || !value.trim() || value.length > max || CONTROL.test(value)) {
    fail(`route: invalid ${label}`);
  }
  return value.trim();
}

function stringList(value, label, maxItems) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(`route: invalid ${label}`);
  if (value.length > maxItems) fail(`route: too many ${label}`);
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const s = cleanString(item, label);
    if (!seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out;
}

function intValue(value, label, fallback, { allowZero = false } = {}) {
  if (value === undefined || value === null) return fallback;
  const n = typeof value === "string" ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 0 || (n === 0 && !allowZero)) fail(`route: invalid ${label}`);
  return n;
}

function slashPath(p) {
  let out = String(p).trim().replaceAll("\\", "/");
  while (out.startsWith("./")) out = out.slice(2);
  return out;
}

function stripRootPrefix(p, rootBase) {
  const s = slashPath(p);
  const segments = s.split("/");
  if (rootBase && segments.length > 1 && segments[0] === rootBase) return segments.slice(1).join("/");
  return s;
}

function plainFileKey(p, rootBase) {
  return stripRootPrefix(p, rootBase).toLowerCase();
}

function suffixKeys(p, rootBase) {
  const segments = stripRootPrefix(p, rootBase).split("/").filter(Boolean);
  const out = [];
  for (let i = 0; i < segments.length; i++) out.push(segments.slice(i).join("/").toLowerCase());
  return out;
}

function validateRelFile(value, label) {
  const s = cleanString(value, label);
  if (s.startsWith("-") || s.startsWith("/") || s.startsWith("\\") || s.startsWith("~/") || /^[A-Za-z]:/.test(s)) {
    fail(`route: invalid ${label}`);
  }
  if (s.includes("::")) fail(`route: invalid ${label}`);
  const segments = s.replaceAll("\\", "/").split("/");
  if (segments.some(segment => segment === ".." || segment === "")) fail(`route: invalid ${label}`);
  return s;
}

function relFileOk(value) {
  try { validateRelFile(value, "graph file"); return true; }
  catch { return false; }
}

function parseSymbol(symbol) {
  const s = cleanString(symbol, "symbol");
  if (s.startsWith("-")) fail("route: invalid symbol");
  const idx = s.indexOf("::");
  if (idx >= 0) {
    const filePart = s.slice(0, idx);
    const namePart = s.slice(idx + 2);
    validateRelFile(filePart, "symbol file");
    if (!namePart || namePart.includes("::") || namePart.includes("/") || namePart.includes("\\")) fail("route: invalid symbol");
    return { exact: true, id: s, name: namePart };
  }
  if (s.includes("/") || s.includes("\\")) fail("route: invalid symbol");
  return { exact: false, id: null, name: s };
}

function symbolName(symbol) {
  const idx = String(symbol).lastIndexOf("::");
  return idx >= 0 ? String(symbol).slice(idx + 2) : String(symbol);
}

function nodeIdParts(id) {
  if (typeof id !== "string" || !id.trim() || id.length > 512 || CONTROL.test(id) || id.startsWith("-")) return null;
  const idx = id.indexOf("::");
  if (idx >= 0) {
    const filePart = id.slice(0, idx);
    const namePart = id.slice(idx + 2);
    if (!relFileOk(filePart) || !namePart || namePart.includes("::") || namePart.includes("/") || namePart.includes("\\")) return null;
    return { file: filePart, name: namePart };
  }
  return relFileOk(id) ? { file: id, name: null } : null;
}

function dedupe(values, limit = MAX_IDS) {
  const seen = new Set();
  const out = [];
  for (const v of values) {
    if (!seen.has(v)) { seen.add(v); out.push(v); if (out.length >= limit) break; }
  }
  return out;
}

function scanGraphFlags(value, state = { freshFalse: false, truncated: false, pending: false }) {
  if (Array.isArray(value)) {
    for (const item of value) scanGraphFlags(item, state);
  } else if (isObject(value)) {
    for (const [key, v] of Object.entries(value)) {
      const lower = key.toLowerCase();
      if (lower === "fresh" && v === false) state.freshFalse = true;
      if ((lower === "truncated" || lower === "istruncated" || lower === "limitreached" || lower === "hitlimit") && v === true) state.truncated = true;
      if (lower === "pending_file_count" && typeof v === "number" && v > 0) state.pending = true;
      if ((lower === "status" || lower === "state") && typeof v === "string" && /pending|loading|stale/i.test(v)) state.pending = true;
      scanGraphFlags(v, state);
    }
  }
  return state;
}

function parseGraphResponse(value, containerKey) {
  if (!isObject(value)) return { error: { code: "invalid-shape", status: 0 } };
  const flags = scanGraphFlags(value);
  if (flags.freshFalse || flags.pending) return { error: { code: "not-fresh", status: 0 } };
  if (flags.truncated || value.truncated !== false) return { error: { code: value.truncated === true || flags.truncated ? "truncated" : "invalid-shape", status: 0 } };
  if (!isObject(value.freshness) || value.freshness.fresh !== true) return { error: { code: "invalid-shape", status: 0 } };
  const entries = value[containerKey];
  if (!Array.isArray(entries)) return { error: { code: "invalid-shape", status: 0 } };
  return { entries };
}

function parseSymbolCandidates(value, shortName) {
  const parsed = parseGraphResponse(value, "results");
  if (parsed.error) return parsed;
  const ids = [];
  for (const entry of parsed.entries) {
    if (!isObject(entry) || typeof entry.id !== "string" || typeof entry.name !== "string") return { error: { code: "invalid-shape", status: 0 } };
    const parts = nodeIdParts(entry.id);
    if (!parts || parts.name === null || entry.name !== shortName || parts.name !== shortName) return { error: { code: "invalid-shape", status: 0 } };
    ids.push(entry.id);
  }
  return { ids: dedupe(ids) };
}

function parseGraphNodes(value, seedId) {
  const parsed = parseGraphResponse(value, "nodes");
  if (parsed.error) return parsed;
  const ids = [];
  for (const entry of parsed.entries) {
    if (!isObject(entry) || typeof entry.id !== "string") return { error: { code: "invalid-shape", status: 0 } };
    if (!nodeIdParts(entry.id)) return { error: { code: "invalid-shape", status: 0 } };
    if (entry.file_path !== undefined && (typeof entry.file_path !== "string" || !relFileOk(entry.file_path))) return { error: { code: "invalid-shape", status: 0 } };
    if (entry.id !== seedId) ids.push(entry.id);
  }
  return { ids: dedupe(ids) };
}

function resolveGortexBin(root, env) {
  const home = join(root, ".workflow", "gortex", "bin");
  const localExe = join(home, "gortex.exe");
  const localPlain = join(home, "gortex");
  if (typeof env.NULLFORM_GORTEX_BIN === "string" && env.NULLFORM_GORTEX_BIN.trim()) {
    return { bin: env.NULLFORM_GORTEX_BIN.trim(), source: "env", localExe, localPlain };
  }
  if (process.platform === "win32") return existsSync(localExe) ? { bin: localExe, source: "local", localExe, localPlain } : { bin: "gortex", source: "path", localExe, localPlain };
  if (existsSync(localPlain)) return { bin: localPlain, source: "local", localExe, localPlain };
  return existsSync(localExe) ? { bin: localExe, source: "local", localExe, localPlain } : { bin: "gortex", source: "path", localExe, localPlain };
}

function sha256File(path) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", rejectPromise);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

function sameAbsolutePath(a, b, root) {
  const left = resolve(root, a);
  const right = resolve(root, b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function defaultRunner(bin, args, { cwd, env, timeoutMs }) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { cwd, env, timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true });
    return { status: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (error) {
    if (error && typeof error === "object" && "stdout" in error) {
      return {
        status: Number.isSafeInteger(error.code) ? error.code : 1,
        stdout: String(error.stdout ?? ""),
        stderr: String(error.stderr ?? error.message ?? ""),
        spawnCode: typeof error.code === "string" ? error.code : null,
      };
    }
    throw error;
  }
}

function parseJson(stdout) {
  try { return { ok: true, value: JSON.parse(stdout) }; }
  catch { return { ok: false, value: null }; }
}

async function runQuery(runner, bin, args, opts) {
  let result;
  try {
    result = await runner(bin, args, opts);
  } catch (error) {
    return { status: null, value: null, error: { code: typeof error?.code === "string" ? error.code : "runner-error", status: null } };
  }
  const status = Number.isSafeInteger(result?.status) ? result.status : 1;
  const stdout = typeof result?.stdout === "string" ? result.stdout : "";
  const stderr = typeof result?.stderr === "string" ? result.stderr : "";
  if (status !== 0) {
    const pending = status === 4 || status === 75 || /pending|loading/i.test(`${stdout} ${stderr}`);
    return { status, value: null, error: { code: pending ? "pending" : (result?.spawnCode ?? "error"), status } };
  }
  const parsed = parseJson(stdout);
  if (!parsed.ok) return { status, value: null, error: { code: "invalid-json", status } };
  return { status, value: parsed.value, error: null };
}

async function queryImpact(task, ctx) {
  const symbols = [];
  const impactIds = [];
  let topError = null;
  let graph = "unknown";
  if (task.symbols.length === 0) {
    topError = ctx.blocked ?? (ctx.disabled ? { code: "disabled", status: null } : { code: "no-symbols", status: null });
  } else if (ctx.disabled || ctx.blocked) {
    topError = ctx.blocked ?? { code: "disabled", status: null };
    for (const query of task.symbols) {
      symbols.push({ query, resolvedId: null, status: "unknown", dependents: [], callers: [], error: topError });
    }
  } else {
    graph = "known";
    for (const query of task.symbols) {
      const parsedSymbol = parseSymbol(query);
      let resolvedId = parsedSymbol.exact ? parsedSymbol.id : null;
      if (!parsedSymbol.exact) {
        const found = await runQuery(ctx.runner, ctx.bin, ["query", "symbol", parsedSymbol.name, "--limit", "5", "--format", "json", "--require-fresh", "--loading-wait", "5s"], ctx.opts);
        if (found.error) {
          graph = "unknown";
          symbols.push({ query, resolvedId: null, status: "unknown", dependents: [], callers: [], error: found.error });
          continue;
        }
        const candidates = parseSymbolCandidates(found.value, parsedSymbol.name);
        if (candidates.error) {
          graph = "unknown";
          symbols.push({ query, resolvedId: null, status: "unknown", dependents: [], callers: [], error: candidates.error });
          continue;
        }
        if (candidates.ids.length === 0) {
          graph = "unknown";
          symbols.push({ query, resolvedId: null, status: "unknown", dependents: [], callers: [], error: { code: "no-symbol", status: 0 } });
          continue;
        }
        if (candidates.ids.length > 1) {
          graph = "unknown";
          symbols.push({ query, resolvedId: null, status: "unknown", dependents: [], callers: [], error: { code: "ambiguous", status: 0 } });
          continue;
        }
        resolvedId = candidates.ids[0];
      }
      const depRes = await runQuery(ctx.runner, ctx.bin, ["query", "dependents", resolvedId, "--depth", "2", "--limit", "50", "--format", "json", "--require-fresh", "--loading-wait", "5s"], ctx.opts);
      const callRes = await runQuery(ctx.runner, ctx.bin, ["query", "callers", resolvedId, "--depth", "1", "--limit", "50", "--format", "json", "--require-fresh", "--loading-wait", "5s"], ctx.opts);
      let depIds = [];
      let callIds = [];
      let failure = depRes.error ?? callRes.error;
      if (!failure) {
        const depParsed = parseGraphNodes(depRes.value, resolvedId);
        if (depParsed.error) failure = depParsed.error;
        else depIds = depParsed.ids;
      }
      if (!failure) {
        const callParsed = parseGraphNodes(callRes.value, resolvedId);
        if (callParsed.error) failure = callParsed.error;
        else callIds = callParsed.ids;
      }
      if (failure) graph = "unknown";
      symbols.push({ query, resolvedId, status: failure ? "unknown" : "known", dependents: depIds, callers: callIds, error: failure });
      impactIds.push(...depIds, ...callIds, resolvedId);
    }
  }

  let filesAffected = { status: "skipped", tests: [], exitCode: null };
  if (!ctx.disabled && !ctx.blocked && task.files.length > 0) {
    const res = await runQuery(ctx.runner, ctx.bin, ["affected", ...task.files, "--json", "--require-fresh"], ctx.opts);
    if (res.status === 0 && res.value !== null) {
      if (isObject(res.value) && Array.isArray(res.value.affected_tests) && res.value.affected_tests.every(t => typeof t === "string" && relFileOk(t))) {
        filesAffected = { status: "known", tests: dedupe(res.value.affected_tests.map(t => stripRootPrefix(t, ctx.rootBase))), exitCode: 0 };
      } else {
        filesAffected = { status: "unknown", tests: [], exitCode: 0 };
      }
    } else if (res.status === 3) {
      filesAffected = { status: "known", tests: [], exitCode: 3 };
    } else {
      filesAffected = { status: "unknown", tests: [], exitCode: res.status };
    }
  }

  const impactFiles = dedupe(impactIds.map(id => stripRootPrefix(id.includes("::") ? id.slice(0, id.indexOf("::")) : id, ctx.rootBase)));
  return { id: task.id, graph, error: topError, symbols, filesAffected, impactFiles, impactIds: dedupe(impactIds) };
}

function tokenSet(task, impact, rootBase) {
  const tokens = new Set();
  for (const f of task.files) tokens.add(plainFileKey(f, rootBase));
  for (const s of task.symbols) { tokens.add(s.toLowerCase()); tokens.add(symbolName(s).toLowerCase()); }
  for (const entry of impact.symbols) {
    if (entry.resolvedId) { tokens.add(entry.resolvedId.toLowerCase()); tokens.add(symbolName(entry.resolvedId).toLowerCase()); }
    for (const id of [...entry.dependents, ...entry.callers]) {
      tokens.add(id.toLowerCase());
      tokens.add(symbolName(id).toLowerCase());
      const file = id.includes("::") ? id.slice(0, id.indexOf("::")) : id;
      for (const key of suffixKeys(file, rootBase)) tokens.add(key);
    }
    if (entry.resolvedId) {
      const file = entry.resolvedId.slice(0, entry.resolvedId.indexOf("::"));
      for (const key of suffixKeys(file, rootBase)) tokens.add(key);
    }
  }
  return tokens;
}

function conflictReason(a, b) {
  if (a.impact.graph === "unknown" || b.impact.graph === "unknown") return "unknown-graph";
  const aFiles = new Set(a.task.files.map(f => f.toLowerCase()));
  if (b.task.files.some(f => aFiles.has(f.toLowerCase()))) return "file";
  const aSymbols = new Set(a.task.symbols.map(s => s.toLowerCase()));
  if (b.task.symbols.some(s => aSymbols.has(s.toLowerCase()))) return "symbol";
  for (const t of a.tokens) if (b.tokens.has(t)) return "impact";
  return null;
}

function findCycles(tasks, byId, completedSet) {
  const edges = new Map();
  for (const t of tasks) edges.set(t.id, t.blockedBy.filter(d => byId.has(d) && !completedSet.has(d)));
  const index = new Map(tasks.map((t, i) => [t.id, i]));
  const visited = new Set();
  const order = [];
  for (const t of tasks) {
    if (visited.has(t.id)) continue;
    const stack = [[t.id, 0]];
    visited.add(t.id);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const deps = edges.get(frame[0]) ?? [];
      if (frame[1] < deps.length) {
        const next = deps[frame[1]++];
        if (!visited.has(next)) { visited.add(next); stack.push([next, 0]); }
      } else { order.push(frame[0]); stack.pop(); }
    }
  }
  const reverse = new Map(tasks.map(t => [t.id, []]));
  for (const t of tasks) for (const d of edges.get(t.id) ?? []) reverse.get(d).push(t.id);
  const assigned = new Set();
  const cycles = [];
  for (let i = order.length - 1; i >= 0; i--) {
    const start = order[i];
    if (assigned.has(start)) continue;
    const component = [];
    const stack = [start];
    assigned.add(start);
    while (stack.length) {
      const node = stack.pop();
      component.push(node);
      for (const prev of reverse.get(node) ?? []) {
        if (!assigned.has(prev)) { assigned.add(prev); stack.push(prev); }
      }
    }
    const selfLoop = component.length === 1 && (edges.get(component[0]) ?? []).includes(component[0]);
    if (component.length > 1 || selfLoop) {
      component.sort((x, y) => index.get(x) - index.get(y));
      cycles.push(component);
    }
  }
  cycles.sort((a, b) => index.get(a[0]) - index.get(b[0]));
  return cycles;
}

async function loadInput(root, flags) {
  if (isObject(flags.input)) return flags.input;
  if (Array.isArray(flags.tasks)) {
    return { tasks: flags.tasks, completed: flags.completed ?? [], maxConcurrency: flags.maxConcurrency, budget: flags.budget };
  }
  if (typeof flags.input !== "string" || !flags.input.trim()) fail("route: --input FILE is required");
  const path = isAbsolute(flags.input) ? flags.input : resolve(root, flags.input);
  let text;
  try { text = await readFile(path, "utf8"); }
  catch { fail("route: cannot read input file"); }
  if (text.length > MAX_INPUT_BYTES) fail("route: input too large");
  try { return JSON.parse(text); }
  catch { fail("route: invalid input JSON"); }
}

export async function route(root, flags = {}) {
  if (typeof root !== "string" || !root.trim() || CONTROL.test(root)) fail("route: invalid root");
  const absRoot = resolve(root);
  if (!isObject(flags)) fail("route: invalid flags");
  const input = await loadInput(absRoot, flags);
  if (!isObject(input) || !Array.isArray(input.tasks)) fail("route: input.tasks must be an array");
  if (input.tasks.length > MAX_TASKS) fail("route: too many tasks");

  const completed = stringList(input.completed, "completed", MAX_COMPLETED);
  const completedSet = new Set(completed);
  const seen = new Set();
  let totalSymbols = 0;
  const tasks = input.tasks.map(raw => {
    if (!isObject(raw)) fail("route: invalid task");
    const id = cleanString(raw.id, "task id", 128);
    if (seen.has(id) || /\s/.test(id) || id.startsWith("-")) fail("route: invalid or duplicate task id");
    seen.add(id);
    const files = stringList(raw.files, "files", MAX_FILES_PER_TASK).map(f => validateRelFile(f, "files"));
    const symbols = stringList(raw.symbols, "symbols", MAX_SYMBOLS_PER_TASK);
    for (const symbol of symbols) parseSymbol(symbol);
    totalSymbols += symbols.length;
    if (totalSymbols > MAX_TOTAL_SYMBOLS) fail("route: too many symbols");
    return {
      id,
      files,
      symbols,
      blockedBy: stringList(raw.blockedBy, "blockedBy", MAX_BLOCKED_BY),
    };
  });

  const configuredCap = intValue(input.maxConcurrency, "maxConcurrency", 3);
  const flagLimitRaw = flags.limit ?? flags["max-concurrency"] ?? flags.maxConcurrency;
  const limitFlag = flagLimitRaw === undefined || flagLimitRaw === true ? null : intValue(flagLimitRaw, "limit", null);
  const maxConcurrency = Math.min(3, configuredCap, limitFlag ?? configuredCap);
  const budgetInput = intValue(input.budget, "budget", null, { allowZero: true });
  const budgetFlagRaw = flags.budget;
  const budgetFlag = budgetFlagRaw === undefined || budgetFlagRaw === true ? null : intValue(budgetFlagRaw, "budget", null, { allowZero: true });
  const budget = budgetInput === null ? budgetFlag : budgetFlag === null ? budgetInput : Math.min(budgetInput, budgetFlag);

  const byId = new Map(tasks.map(t => [t.id, t]));
  const completedSkipped = tasks.filter(t => completedSet.has(t.id)).map(t => t.id);
  const active = tasks.filter(t => !completedSet.has(t.id));

  const disabled = flags["no-graph"] === true || flags.noGraph === true;
  const customRunner = typeof flags.gortexRunner === "function" ? flags.gortexRunner : null;
  const resolved = disabled ? null : resolveGortexBin(absRoot, process.env);
  const bin = resolved?.bin ?? null;
  let blocked = null;
  if (!disabled && resolved.source !== "env" && (sameAbsolutePath(bin, resolved.localExe, absRoot) || sameAbsolutePath(bin, resolved.localPlain, absRoot))) {
    try {
      const digest = await sha256File(resolve(absRoot, bin));
      if (digest !== EXPECTED_GORTEX_SHA256) blocked = { code: "untrusted-binary", status: null };
    } catch {
      blocked = { code: "untrusted-binary", status: null };
    }
  }
  let runner = null;
  let opts = null;
  if (!disabled) {
    const home = join(absRoot, ".workflow", "gortex");
    try { mkdirSync(home, { recursive: true }); } catch { fail("route: cannot prepare gortex home"); }
    const env = { ...process.env, USERPROFILE: home, HOME: home, DO_NOT_TRACK: "1" };
    opts = { cwd: absRoot, env, timeoutMs: QUERY_TIMEOUT_MS };
    runner = customRunner ? async (_bin, args, o) => customRunner({ bin: _bin, args, ...o }) : (argsBin, args, o) => defaultRunner(argsBin, args, o);
  }
  const ctx = { disabled, blocked, bin, runner, opts, rootBase: basename(absRoot) };

  const impacts = [];
  for (const t of active) impacts.push(await queryImpact(t, ctx));
  const impactById = new Map(impacts.map(i => [i.id, i]));
  const entries = active.map(t => ({ task: t, impact: impactById.get(t.id), tokens: tokenSet(t, impactById.get(t.id), ctx.rootBase) }));

  const schedule = scheduleWaves(entries, active, byId, completedSet, maxConcurrency, budget);
  const graph = disabled ? "disabled" : impacts.some(i => i.graph === "unknown") ? "unknown" : impacts.length ? "known" : "none";
  return {
    ...schedule, completedSkipped,
    limits: { maxConcurrency, configuredMaxConcurrency: configuredCap, limitFlag, budget },
    impact: { graph, gortexBin: disabled ? null : basename(String(bin)), tasks: impacts },
  };
}

function scheduleWaves(entries, active, byId, completedSet, maxConcurrency, budget) {
  const conflicts = [];
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const reason = conflictReason(entries[i], entries[j]);
      if (reason) conflicts.push({ a: entries[i].task.id, b: entries[j].task.id, reason });
    }
  }

  const cycles = findCycles(active, byId, completedSet);
  const cycleMembers = new Map();
  for (const cycle of cycles) for (const id of cycle) cycleMembers.set(id, cycle);

  const deferredMap = new Map();
  for (const t of active) {
    if (cycleMembers.has(t.id)) deferredMap.set(t.id, { id: t.id, reason: "cycle", detail: [...cycleMembers.get(t.id)] });
  }
  for (const t of active) {
    if (deferredMap.has(t.id)) continue;
    const missing = t.blockedBy.filter(d => !byId.has(d) && !completedSet.has(d));
    if (missing.length) deferredMap.set(t.id, { id: t.id, reason: "missing-dependency", detail: missing });
  }
  let propagated = true;
  while (propagated) {
    propagated = false;
    for (const t of active) {
      if (deferredMap.has(t.id)) continue;
      const blockers = t.blockedBy.filter(d => deferredMap.has(d));
      if (blockers.length) { deferredMap.set(t.id, { id: t.id, reason: "dependency-deferred", detail: blockers }); propagated = true; }
    }
  }

  const remaining = entries.filter(e => !deferredMap.has(e.task.id));
  const scheduledSet = new Set();
  const waves = [];
  let scheduledCount = 0;
  const pending = [...remaining];
  while (pending.length > 0) {
    if (budget !== null && scheduledCount >= budget) break;
    const ready = pending.filter(e => e.task.blockedBy.every(d => completedSet.has(d) || scheduledSet.has(d)));
    if (ready.length === 0) break;
    const wave = [];
    for (const entry of ready) {
      if (wave.length >= maxConcurrency) break;
      if (budget !== null && scheduledCount + wave.length >= budget) break;
      if (wave.some(other => conflictReason(other, entry))) continue;
      wave.push(entry);
    }
    if (wave.length === 0) break;
    waves.push(wave.map(e => e.task.id));
    for (const entry of wave) {
      scheduledSet.add(entry.task.id);
      scheduledCount++;
      pending.splice(pending.indexOf(entry), 1);
    }
  }
  for (const entry of pending) {
    if (deferredMap.has(entry.task.id)) continue;
    const blockers = entry.task.blockedBy.filter(d => deferredMap.has(d) || (!completedSet.has(d) && !scheduledSet.has(d)));
    deferredMap.set(entry.task.id, budget !== null && scheduledCount >= budget
      ? { id: entry.task.id, reason: "budget", detail: [] }
      : { id: entry.task.id, reason: "dependency-deferred", detail: blockers });
  }
  const deferred = active.filter(t => deferredMap.has(t.id)).map(t => deferredMap.get(t.id));

  return { waves, scheduled: waves.flat(), deferred, cycles, conflicts };
}
