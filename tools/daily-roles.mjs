#!/usr/bin/env node
/**
 * tools/daily-roles.mjs — global OMP model-role editor.
 *
 * Shows the current assignments (modelRoles + task.agentModelOverrides +
 * task.maxConcurrency) and edits them safely:
 *   - selectors are validated against the LIVE catalog (`omp models --json`),
 *     exact `provider/model[:effort]` only — fallback lists are refused, so a
 *     role can never silently fall back across providers (Astra ↔ Muse);
 *   - edits go through the YAML Document API (loadYaml from
 *     installation/config.mjs), preserving comments and every unrelated key;
 *   - the chat default (modelRoles.default) is never touched unless the user
 *     names it explicitly via --role;
 *   - preview by default; writes only with --apply, refused when the file
 *     changed since it was read (--if-match / re-read hash check).
 *
 * No second registry: config.yml is the only store.
 *
 * Usage:
 *   node tools/daily-roles.mjs show [--config P] [--json]
 *   node tools/daily-roles.mjs models [--provider P]
 *   node tools/daily-roles.mjs set --daily [--apply] [--if-match SHA]
 *   node tools/daily-roles.mjs set --agent NAME=provider/model[:effort]
 *                                   [--role NAME=provider/model[:effort]] [--apply]
 *
 * Exit: 0 ok · 1 validation/usage/unsafe · 2 stale file (refused write)
 */
import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadYaml } from "./installation/config.mjs";
import { runOmp } from "./doctor-shared.mjs";

/** Bundled OMP task agents (5) ∪ harness agents (8) − overlap (reviewer, sonic) = 11. */
export const KNOWN_TASK_AGENTS = Object.freeze([
  "orchestrator", "designer", "fixer", "oracle", "librarian", "explorer",
  "reviewer", "sonic", "scout", "security-reviewer", "task",
]);

export const DAILY_MODEL = "opencode-go/muse-ember-1.1-free";
export const DAILY_CONCURRENCY = 3;
/** Generic helper roles pinned by --daily (modelRoles.default is never touched). */
export const DAILY_ROLES = Object.freeze(["smol", "slow", "plan", "designer", "task", "advisor"]);

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const canonical = (v) =>
  JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => (a < b ? -1 : 1)))
      : val);

// ---------------------------------------------------------------- selectors

/** Parse `provider/model[:effort]`; fallback lists (commas) are refused. */
export function parseSelector(value) {
  const v = String(value ?? "").trim();
  if (v.includes(",")) {
    throw new Error(`"${v}": fallback lists are not allowed — a role takes a single provider/model[:effort] (no cross-provider fallback)`);
  }
  const m = v.match(/^([A-Za-z0-9._-]+)\/([^\s/:,]+)(?::([a-z]+))?$/);
  if (!m) throw new Error(`"${v}": expected provider/model[:effort]`);
  return { provider: m[1], model: m[2], effort: m[3] ?? null, selector: `${m[1]}/${m[2]}` };
}

/** Index a live-catalog `models` array by selector (chat models only). */
export function buildCatalogIndex(models) {
  const idx = new Map();
  for (const e of models ?? []) {
    if (!e?.provider || !e?.id) continue;
    if (e.kind && e.kind !== "chat") continue;
    idx.set(`${e.provider}/${e.id}`, e);
  }
  return idx;
}

/**
 * Validate a selector against the catalog. Returns the normalized
 * `provider/model[:effort]` string to write (effort must be offered by the model).
 */
export function validateSelector(index, value) {
  const p = parseSelector(value);
  const entry = index.get(p.selector);
  if (!entry) throw new Error(`model ${p.selector} not in live catalog (run: omp models --json)`);
  if (p.effort && !(entry.thinking ?? []).includes(p.effort)) {
    throw new Error(`effort "${p.effort}" not offered by ${p.selector} (thinking: ${(entry.thinking ?? []).join(", ") || "none"})`);
  }
  return p.effort ? `${p.selector}:${p.effort}` : p.selector;
}

function fetchLiveCatalog() {
  const res = runOmp(["models", "--json"], { timeout: 120000 });
  if (res.error || res.status !== 0) {
    throw new Error(`omp models --json failed: ${(res.error?.message || res.stderr || "").trim() || "exit " + res.status}`);
  }
  let parsed;
  try { parsed = JSON.parse(res.stdout); } catch { throw new Error("omp models --json: unparseable output"); }
  const models = Array.isArray(parsed) ? parsed : parsed?.models;
  if (!Array.isArray(models) || models.length === 0) throw new Error("omp models --json: empty catalog");
  return models;
}

function loadCatalog(catalogPath) {
  if (!catalogPath) return fetchLiveCatalog();
  const parsed = JSON.parse(readFileSync(catalogPath, "utf8"));
  const models = Array.isArray(parsed) ? parsed : parsed?.models;
  if (!Array.isArray(models) || models.length === 0) throw new Error(`catalog file has no models[]: ${catalogPath}`);
  return models;
}

// ---------------------------------------------------------------- yaml edits

function getIn(obj, path) {
  let cur = obj;
  for (const k of path) { if (cur == null || typeof cur !== "object") return undefined; cur = cur[k]; }
  return cur;
}

function setInObj(obj, path, value) {
  let cur = obj;
  for (const k of path.slice(0, -1)) {
    if (cur[k] == null || typeof cur[k] !== "object" || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  cur[path[path.length - 1]] = value;
}

/**
 * Apply `changes` ([{path:[...], value}]) to YAML text via a Document, so
 * comments and unrelated keys survive. Refuses (throws) on parse errors,
 * non-mapping roots, or when the re-parsed result differs from the intended
 * object — the caller must not write anything in that case.
 */
export function applyYamlChanges(text, changes, yaml = loadYaml()) {
  const doc = yaml.parseDocument(text);
  if (doc.errors.length) throw new Error(`invalid YAML: ${doc.errors[0].message.split("\n")[0]}`);
  const before = doc.toJS();
  if (!before || typeof before !== "object" || Array.isArray(before)) {
    throw new Error("config root is not a mapping — refusing to edit");
  }
  for (const { path, value } of changes) {
    for (let i = 1; i < path.length; i++) {
      // Intermediate maps must be real YAMLMap nodes for setIn navigation.
      if (doc.getIn(path.slice(0, i)) === undefined) doc.setIn(path.slice(0, i), new yaml.YAMLMap());
    }
    doc.setIn(path, value);
  }
  const crlf = text.includes("\r\n");
  let out = doc.toString();
  if (crlf) out = out.replace(/\r?\n/g, "\r\n");

  const reparsed = yaml.parseDocument(out);
  if (reparsed.errors.length) throw new Error("edited YAML fails to re-parse — refusing to write");
  const expected = structuredClone(before);
  for (const { path, value } of changes) setInObj(expected, path, value);
  if (canonical(reparsed.toJS()) !== canonical(expected)) {
    throw new Error("post-edit verification failed (unrelated keys would change) — refusing to write");
  }
  return out;
}

// ---------------------------------------------------------------- args

function parseArgs(argv) {
  const opts = { command: null, config: null, catalog: null, json: false, apply: false, daily: false, agents: [], roles: [], ifMatch: null, provider: null };
  const need = (i, flag) => { if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "show" || a === "set" || a === "models") opts.command = a;
    else if (a === "--config") opts.config = need(i++, a);
    else if (a === "--catalog") opts.catalog = need(i++, a);
    else if (a === "--if-match") opts.ifMatch = need(i++, a);
    else if (a === "--provider") opts.provider = need(i++, a);
    else if (a === "--agent") opts.agents.push(need(i++, a));
    else if (a === "--role") opts.roles.push(need(i++, a));
    else if (a === "--json") opts.json = true;
    else if (a === "--apply") opts.apply = true;
    else if (a === "--daily") opts.daily = true;
    else if (a === "-h" || a === "--help" || a === "help") opts.command = "help";
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

const HELP = `daily-roles — global OMP model-role editor (no second registry)

  node tools/daily-roles.mjs show [--config PATH] [--json]
      Print current assignments only (modelRoles, task.maxConcurrency,
      task.agentModelOverrides). Reads nothing else, writes nothing.

  node tools/daily-roles.mjs models [--provider NAME]
      List live catalog selectors from \`omp models --json\`.

  node tools/daily-roles.mjs set --daily [--apply] [--if-match SHA256]
      Preset: task.maxConcurrency=3, every named task agent AND every
      pre-existing agentModelOverrides key pinned to ${DAILY_MODEL}, plus the
      generic helper roles (${DAILY_ROLES.join(", ")}) set to ${DAILY_MODEL}
      (single selector, no cross-provider fallback).
      modelRoles.default (chat), web and all other settings are preserved.

  node tools/daily-roles.mjs set --agent NAME=provider/model[:effort] ...
                                  --role NAME=provider/model[:effort] ... [--apply]
      Per-agent overrides (task.agentModelOverrides) and generic modelRoles.
      Selectors are validated against the live catalog (effort must be offered).

  --config PATH   config.yml (default ~/.omp/agent/config.yml)
  --catalog FILE  saved \`omp models --json\` output instead of calling omp
  --apply         write (default: preview only). Refused if the file changed
                  since it was read (--if-match / re-read hash check).
Exit: 0 ok · 1 validation/usage/unsafe · 2 stale file`;

// ---------------------------------------------------------------- commands

function readConfigOrThrow(configPath) {
  if (!existsSync(configPath)) throw new Error(`config not found: ${configPath} (nothing created)`);
  return readFileSync(configPath);
}

function cmdShow(opts, configPath) {
  const buf = readConfigOrThrow(configPath);
  const yaml = loadYaml();
  const doc = yaml.parseDocument(buf.toString("utf8"));
  if (doc.errors.length) throw new Error(`invalid YAML in ${configPath}: ${doc.errors[0].message.split("\n")[0]}`);
  const cfg = doc.toJS() ?? {};
  const modelRoles = cfg.modelRoles ?? {};
  const overrides = cfg.task?.agentModelOverrides ?? {};
  const maxConcurrency = cfg.task?.maxConcurrency;
  const base = sha256(buf);
  if (opts.json) {
    process.stdout.write(JSON.stringify({ config: configPath, base_sha256: base, modelRoles, taskMaxConcurrency: maxConcurrency ?? null, agentModelOverrides: overrides }, null, 2) + "\n");
    return 0;
  }
  const lines = [`config: ${configPath}`, `base_sha256: ${base}`, "", "modelRoles:"];
  for (const [k, v] of Object.entries(modelRoles)) lines.push(`  ${k}: ${v}`);
  if (!Object.keys(modelRoles).length) lines.push("  <unset>");
  lines.push("", `task.maxConcurrency: ${maxConcurrency ?? "<unset>"}`, "", "task.agentModelOverrides:");
  for (const [k, v] of Object.entries(overrides)) lines.push(`  ${k}: ${v}`);
  if (!Object.keys(overrides).length) lines.push("  <unset>");
  process.stdout.write(lines.join("\n") + "\n");
  return 0;
}

function cmdModels(opts) {
  const models = loadCatalog(opts.catalog ? resolve(opts.catalog) : null);
  const rows = models.filter((e) => e.provider && e.id && (!e.kind || e.kind === "chat"))
    .filter((e) => !opts.provider || e.provider === opts.provider)
    .map((e) => `${e.provider}/${e.id}${(e.thinking ?? []).length ? `  (effort: ${e.thinking.join(",")})` : ""}`);
  if (opts.json) process.stdout.write(JSON.stringify({ models: rows }, null, 2) + "\n");
  else process.stdout.write(rows.join("\n") + "\n");
  return 0;
}

function splitAssignment(s, flag) {
  const eq = s.indexOf("=");
  if (eq < 1) throw new Error(`${flag} expects NAME=provider/model[:effort], got "${s}"`);
  return [s.slice(0, eq), s.slice(eq + 1)];
}

function cmdSet(opts, configPath) {
  if (!opts.daily && !opts.agents.length && !opts.roles.length) {
    throw new Error("set needs --daily and/or --agent NAME=selector / --role NAME=selector");
  }
  const buf = readConfigOrThrow(configPath);
  const base = sha256(buf);
  const text = buf.toString("utf8");
  const yaml = loadYaml();
  const doc = yaml.parseDocument(text);
  if (doc.errors.length) throw new Error(`invalid YAML in ${configPath}: ${doc.errors[0].message.split("\n")[0]}`);
  const cfg = doc.toJS() ?? {};
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("config root is not a mapping — refusing to edit");

  const index = buildCatalogIndex(loadCatalog(opts.catalog ? resolve(opts.catalog) : null));
  const wanted = new Map(); // dotted path -> value (later assignments win)
  if (opts.daily) {
    wanted.set("task.maxConcurrency", { path: ["task", "maxConcurrency"], value: DAILY_CONCURRENCY });
    const dailySel = validateSelector(index, DAILY_MODEL);
    // Child agents: known eleven ∪ every pre-existing override key, so an
    // unknown/custom override can never keep routing to another provider.
    const dailyAgents = new Set([...KNOWN_TASK_AGENTS, ...Object.keys(cfg.task?.agentModelOverrides ?? {})]);
    for (const a of dailyAgents) {
      wanted.set(`task.agentModelOverrides.${a}`, { path: ["task", "agentModelOverrides", a], value: dailySel });
    }
    // Generic helper roles: DAILY_ROLES ∪ every pre-existing modelRoles key
    // except default (chat) and web — custom roles can't keep other models.
    const dailyRoles = new Set([
      ...DAILY_ROLES,
      ...Object.keys(cfg.modelRoles ?? {}).filter((r) => r !== "default" && r !== "web"),
    ]);
    for (const r of dailyRoles) {
      wanted.set(`modelRoles.${r}`, { path: ["modelRoles", r], value: dailySel });
    }
  }
  const knownAgents = new Set([...KNOWN_TASK_AGENTS, ...Object.keys(cfg.task?.agentModelOverrides ?? {})]);
  for (const s of opts.agents) {
    const [name, sel] = splitAssignment(s, "--agent");
    if (!knownAgents.has(name)) throw new Error(`unknown agent "${name}" (known: ${[...knownAgents].sort().join(", ")})`);
    wanted.set(`task.agentModelOverrides.${name}`, { path: ["task", "agentModelOverrides", name], value: validateSelector(index, sel) });
  }
  for (const s of opts.roles) {
    const [name, sel] = splitAssignment(s, "--role");
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`invalid role name "${name}"`);
    wanted.set(`modelRoles.${name}`, { path: ["modelRoles", name], value: validateSelector(index, sel) });
  }

  const changes = [];
  for (const [dotted, { path, value }] of wanted) {
    const from = getIn(cfg, path);
    if (from !== value) changes.push({ path, dotted, from: from ?? null, value });
  }

  if (!changes.length) {
    process.stdout.write(opts.json
      ? JSON.stringify({ config: configPath, base_sha256: base, changes: [], applied: false, note: "no changes" }, null, 2) + "\n"
      : "no changes — config already matches\n");
    return 0;
  }

  const plan = changes.map((c) => ({ path: c.dotted, from: c.from, to: c.value }));
  const applied = opts.apply;
  if (opts.json) {
    process.stdout.write(JSON.stringify({ config: configPath, base_sha256: base, changes: plan, applied }, null, 2) + "\n");
  } else {
    const lines = [applied ? `applying ${changes.length} change(s) to ${configPath}:` : `preview — ${changes.length} change(s) to ${configPath} (no write; re-run with --apply):`];
    for (const c of changes) lines.push(`  ${c.dotted}: ${c.from ?? "<unset>"} → ${c.value}`);
    lines.push(`base_sha256: ${base}`);
    process.stdout.write(lines.join("\n") + "\n");
  }
  if (!applied) return 0;

  // Refuse stale/unsafe writes: caller-pinned hash, then a fresh re-read.
  if (opts.ifMatch && opts.ifMatch !== base) {
    process.stderr.write(`error: stale config — --if-match ${opts.ifMatch} != current ${base}; refusing to write\n`);
    return 2;
  }
  const out = applyYamlChanges(text, changes.map(({ path, value }) => ({ path, value })), yaml);
  // Symlinked config: write the realpath target atomically so the link itself
  // is preserved; tmp sits beside the target (same filesystem for rename).
  const target = realpathSync(configPath);
  const origMode = statSync(target).mode & 0o777;
  const fresh = readFileSync(target);
  if (sha256(fresh) !== base) {
    process.stderr.write("error: config changed since it was read — refusing to write\n");
    return 2;
  }
  const tmp = `${target}.daily-roles-${process.pid}.tmp`;
  try {
    writeFileSync(tmp, out, "utf8");
    chmodSync(tmp, origMode); // preserve original file mode across the rename
    if (sha256(readFileSync(target)) !== base) { // final stale recheck
      rmSync(tmp, { force: true });
      process.stderr.write("error: config changed since it was read — refusing to write\n");
      return 2;
    }
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return 0;
}

export function main(argv = process.argv.slice(2)) {
  try {
    const opts = parseArgs(argv);
    if (!opts.command || opts.command === "help") { process.stdout.write(HELP + "\n"); return 0; }
    const configPath = resolve(opts.config ?? join(homedir(), ".omp", "agent", "config.yml"));
    if (opts.command === "show") return cmdShow(opts, configPath);
    if (opts.command === "models") return cmdModels(opts);
    return cmdSet(opts, configPath);
  } catch (e) {
    process.stderr.write(`error: ${e.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
