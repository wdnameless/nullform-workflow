// Bounded OMP dispatch core for the Antigravity stdio MCP bridge.
// Operator pins project + write-approval at bridge launch (env/argv of the
// bridge process only). MCP callers can never supply model, shell, binary,
// cwd, or arbitrary flags: unknown argument keys are rejected.
import { spawn } from "node:child_process";
import { existsSync, realpathSync, readdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, extname, join, resolve, relative, sep, isAbsolute } from "node:path";

export const BRIDGE_ENV = "DAILY_CLIENTS_BRIDGE_ACTIVE";
export const MAX_PROMPT_CHARS = 8000;
export const MAX_OUTPUT_CHARS = 20000;
export const MAX_CONCURRENT_TASKS = 3;
export const DEFAULT_MAX_TIMEOUT_MS = 120_000;
export const READ_TOOLS = "read,grep,glob";
export const WRITE_TOOLS = "read,grep,glob,edit,write"; // no bash, no task/subagent
export const ALLOWED_KEYS = new Set(["prompt", "mode", "timeoutMs", "paths"]);

export class BridgeError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, msg) => { throw new BridgeError(code, msg); };

export function assertNotRecursive(env = process.env) {
  if (env[BRIDGE_ENV]) fail("recursive_bridge", `${BRIDGE_ENV} already set: nested bridge refused (OMP owns dispatch)`);
}

export function resolvePinnedProject(value) {
  if (!value || typeof value !== "string") fail("project_not_pinned", "operator must pin project via DAILY_CLIENTS_PROJECT or --project");
  if (!isAbsolute(value)) fail("project_not_absolute", `pinned project must be an absolute path: ${value}`);
  let real;
  try { real = realpathSync(value); } catch { fail("project_missing", `pinned project does not exist: ${value}`); }
  if (!statSync(real).isDirectory()) fail("project_not_dir", `pinned project is not a directory: ${value}`);
  return resolve(value);
}

export function parseOperatorCommand(value) {
  // Operator-launch-only binary override (never caller-controlled), e.g.
  // DAILY_CLIENTS_OMP_BIN='"C:/Program Files/nodejs/node.exe" fake.mjs'.
  // Double quotes group paths with spaces; never a shell, splits to argv only.
  if (!value) return ["omp"];
  const parts = []; let cur = "", quoted = false, saw = false;
  for (const ch of String(value)) {
    if (ch === '"') { quoted = !quoted; saw = true; }
    else if (!quoted && /\s/.test(ch)) { if (cur || saw) { parts.push(cur); cur = ""; saw = false; } }
    else { cur += ch; saw = true; }
  }
  if (cur || saw) parts.push(cur);
  if (!parts.length || parts.some((p) => /[|&;$`<>\n\r]/.test(p))) fail("bad_omp_bin", "DAILY_CLIENTS_OMP_BIN must be a plain argv prefix, no shell metacharacters");
  return parts;
}

// Keep only the tail, capped during append (never unbounded accumulation).
export function appendCapped(current, chunk) {
  const s = `${current}${chunk}`;
  return s.length > MAX_OUTPUT_CHARS ? s.slice(-MAX_OUTPUT_CHARS) : s;
}

export function quoteWindowsArg(arg) {
  const a = String(arg);
  return /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
}

function isWindows(opts) { return (opts.platform ?? process.platform) === "win32"; }
function isBatchFile(p) { return /\.(cmd|bat)$/i.test(p); }
// cmd.exe re-parses its command line (%VAR% expansion, & | < > ^ separators,
// quote break-out), so batch shims are only safe for inert args. Reject
// anything else up front; .exe targets never take this path.
const BATCH_UNSAFE_RE = /["%\r\n&|<>^]|[\u0000-\u001F\u007F]/;
function wrapBatch(file, args, opts) {
  for (const a of args) {
    if (BATCH_UNSAFE_RE.test(String(a))) fail("unsafe_batch_arg", `refusing to pass arg through cmd.exe batch wrapper: ${JSON.stringify(String(a).slice(0, 40))}`);
  }
  const env = opts.env ?? process.env;
  const cmdExe = env.ComSpec || (env.SystemRoot ? join(env.SystemRoot, "System32", "cmd.exe") : "cmd.exe");
  const line = [file, ...args].map(quoteWindowsArg).join(" ");
  return { file: cmdExe, args: ["/d", "/s", "/c", `"${line}"`] };
}

// Resolve a bare/.cmd command to an absolute executable BEFORE shell:false
// spawn (bare names otherwise fail or, for .cmd shims, are rejected by Node).
// PATH search incl. PATHEXT on Windows; .cmd/.bat get a quoted cmd.exe wrapper.
// Unresolved names pass through unchanged so spawn reports ENOENT honestly.
export function resolveSpawnTarget(command, args = [], opts = {}) {
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const win = isWindows(opts);
  const hasSep = /[/\\]/.test(command);
  let found = null;
  if (isAbsolute(command)) found = exists(command) ? command : null;
  else if (hasSep) { const abs = resolve(opts.cwd ?? process.cwd(), command); found = exists(abs) ? abs : null; }
  else {
    const dirs = String(env.PATH ?? "").split(delimiter).filter(Boolean);
    const exts = win
      ? (extname(command) ? [""] : String(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase()))
      : [""];
    outer: for (const dir of dirs) for (const ext of exts) { const cand = join(dir, ext ? `${command}${ext}` : command); if (exists(cand)) { found = cand; break outer; } }
  }
  const target = found ?? command;
  if (win && isBatchFile(target)) return wrapBatch(target, args, opts);
  return { file: target, args: [...args] };
}

// Windows: taskkill /PID <pid> /T /F kills the whole tree; fall back to
// child.kill on any taskkill failure. Elsewhere SIGTERM (+SIGKILL grace).
export function terminateChild(child, opts = {}) {
  if (!child) return false;
  const killSpawn = opts.spawnImpl ?? spawn;
  const fallback = () => { try { return child.kill("SIGTERM"); } catch { return false; } };
  const pid = child.pid;
  if (isWindows(opts) && Number.isInteger(pid) && pid > 0) {
    try {
      const k = killSpawn("taskkill", ["/PID", String(pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
      if (k?.on) { k.on("error", () => fallback()); k.on("close", (code) => { if (code !== 0) fallback(); }); }
      else fallback();
      return true;
    } catch { return fallback(); }
  }
  const ok = fallback();
  const grace = setTimeout(() => { try { if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL"); } catch {} }, opts.graceMs ?? 1000);
  grace.unref?.();
  return ok;
}

export function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export function validatePaths(paths, project) {
  if (paths === undefined) return [];
  if (!Array.isArray(paths) || paths.length > 20) fail("bad_paths", "paths must be an array of at most 20 relative paths");
  let base;
  try { base = realpathSync(project); } catch { base = resolve(project); }
  return paths.map((p) => {
    if (typeof p !== "string" || !p || p.includes("\0") || isAbsolute(p) || /^[a-zA-Z]:/.test(p) || /^[\\/]/.test(p)) fail("path_outside_project", `path must be project-relative: ${p}`);
    const segments = p.split(/[\\/]+/);
    if (segments.includes("..")) fail("path_outside_project", `path escapes pinned project: ${p}`);
    const abs = resolve(base, p.replace(/\\/g, "/"));
    if (!isInside(base, abs)) fail("path_outside_project", `path escapes pinned project: ${p}`);
    // Symlink escape: if the target (or its nearest existing ancestor) resolves outside, reject.
    let cur = abs;
    while (!existsSync(cur)) { const parent = resolve(cur, ".."); if (parent === cur) break; cur = parent; }
    if (existsSync(cur) && !isInside(base, realpathSync(cur))) fail("path_outside_project", `path resolves outside pinned project: ${p}`);
    return relative(base, abs).split(sep).join("/");
  });
}

export function validateTaskArgs(args, opts = {}) {
  const { project, allowWrite = false, maxTimeoutMs = DEFAULT_MAX_TIMEOUT_MS } = opts;
  if (!args || typeof args !== "object" || Array.isArray(args)) fail("bad_args", "arguments must be an object");
  for (const k of Object.keys(args)) if (!ALLOWED_KEYS.has(k)) fail("forbidden_arg", `caller may not set '${k}' (no raw shell / model / flags / cwd from caller)`);
  const { prompt, mode = "read", timeoutMs, paths } = args;
  if (typeof prompt !== "string" || !prompt.trim()) fail("bad_prompt", "prompt is required");
  if (prompt.length > MAX_PROMPT_CHARS) fail("prompt_too_long", `prompt exceeds ${MAX_PROMPT_CHARS} chars`);
  if (prompt.includes("\0") || prompt.trimStart().startsWith("-")) fail("bad_prompt", "prompt must not start with '-' and must not contain NUL");
  if (mode !== "read" && mode !== "write") fail("bad_mode", "mode must be 'read' or 'write'");
  if (mode === "write" && !allowWrite) fail("write_not_approved", "write-capable mode requires explicit local operator approval at bridge launch (--allow-write / DAILY_CLIENTS_ALLOW_WRITE=1)");
  const cap = Number.isFinite(maxTimeoutMs) && maxTimeoutMs > 0 ? maxTimeoutMs : DEFAULT_MAX_TIMEOUT_MS;
  let timeout = cap;
  if (timeoutMs !== undefined) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) fail("bad_timeout", "timeoutMs must be a positive integer");
    timeout = Math.min(timeoutMs, cap);
  }
  return { prompt, mode, timeoutMs: timeout, paths: validatePaths(paths, project) };
}

export function buildOmpArgs(task, project) {
  const prompt = task.paths?.length ? `${task.prompt}\n\nFocus paths (relative to pinned project):\n${task.paths.map((p) => `- ${p}`).join("\n")}` : task.prompt;
  const args = [
    "-p",
    "--no-tools", `--tools=${task.mode === "write" ? WRITE_TOOLS : READ_TOOLS}`,
    "--no-context-files", "--no-skills", "--no-extensions",
    "--no-session", `--max-time=${Math.ceil(task.timeoutMs / 1000)}`,
    `--cwd=${project}`,
  ];
  // Operator pre-approved write at launch -> allow the allowlisted edit/write tools
  // headlessly. Shell/task tools are absent from --tools, so nothing to auto-approve there.
  if (task.mode === "write") args.push("--auto-approve");
  // Prompt last, as a single argv (leading '-' already rejected in validateTaskArgs).
  args.push(prompt);
  return args;
}

function truncate(s) { return s.length > MAX_OUTPUT_CHARS ? `${s.slice(0, MAX_OUTPUT_CHARS)}…[truncated]` : s; }

export function workflowStatus(project, tasks = []) {
  const out = { project, bridgeActive: Boolean(process.env[BRIDGE_ENV]), tasks, openspec: null };
  const changesDir = resolve(project, "openspec", "changes");
  if (existsSync(changesDir)) {
    out.openspec = { changes: readdirSync(changesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => {
      const tf = resolve(changesDir, d.name, "tasks.md");
      let done = 0, total = 0;
      if (existsSync(tf)) for (const line of readFileSync(tf, "utf8").split(/\r?\n/)) { const m = line.match(/^\s*-\s*\[( |x|X)\]/); if (m) { total++; if (m[1].toLowerCase() === "x") done++; } }
      return { name: d.name, tasksDone: done, tasksTotal: total };
    }) };
  }
  return out;
}

// Pure spawn-injectable task manager: lifecycle running->terminal.
// At most maxConcurrent (default 3) running tasks; further starts are
// rejected explicitly with code "bridge_busy" (no unbounded queue).
export function createTaskManager(opts) {
  const { project, allowWrite = false, maxTimeoutMs, ompCommand = ["omp"], spawnImpl = spawn, env = process.env, platform, maxConcurrent = MAX_CONCURRENT_TASKS, killImpl } = opts;
  const terminate = killImpl ?? ((child) => terminateChild(child, { platform, spawnImpl }));
  assertNotRecursive(env);
  const tasks = new Map(); let seq = 0;
  const pub = (t) => t && ({
    id: t.id, status: t.status, mode: t.mode, project, timeoutMs: t.timeoutMs,
    startedAt: t.startedAt, endedAt: t.endedAt ?? null,
    exitCode: t.exitCode ?? null, signal: t.signal ?? null, error: t.error ?? null,
    ...(t.includeOutput ? { stdout: truncate(t.stdout), stderr: truncate(t.stderr), output: truncate(`${t.stdout}${t.stderr}`) } : {}),
  });
  function finish(t, status, extra = {}) {
    if (t.status === "completed" || t.status === "failed" || t.status === "cancelled" || t.status === "timeout") return;
    clearTimeout(t.timer); Object.assign(t, { status, endedAt: new Date().toISOString() }, extra);
  }
  function start(args) {
    const task = validateTaskArgs(args, { project, allowWrite, maxTimeoutMs });
    const running = [...tasks.values()].filter((x) => x.status === "running").length;
    if (running >= maxConcurrent) fail("bridge_busy", `bridge busy: ${running}/${maxConcurrent} tasks running, retry later`);
    const t = { id: `omp-${++seq}-${Date.now().toString(36)}`, ...task, status: "running", startedAt: new Date().toISOString(), stdout: "", stderr: "", child: null, timer: null, includeOutput: false };
    tasks.set(t.id, t);
    const [bin, ...prefix] = ompCommand;
    const childEnv = { ...env, [BRIDGE_ENV]: t.id };
    let child;
    try {
      const target = resolveSpawnTarget(bin, [...prefix, ...buildOmpArgs(task, project)], { env: childEnv, platform });
      // shell:false always; argv is built here, never from caller strings.
      child = spawnImpl(target.file, target.args, { cwd: project, shell: false, stdio: ["ignore", "pipe", "pipe"], env: childEnv, windowsHide: true });
    } catch (e) {
      finish(t, "failed", { error: `${e.code ? `${e.code}: ` : ""}${e.message}` });
      if (e instanceof BridgeError) throw e; // e.g. unsafe_batch_arg: caller sees rejection, task not left running
      return pub(t);
    }
    t.child = child;
    child.stdout?.on("data", (d) => { t.stdout = appendCapped(t.stdout, d); });
    child.stderr?.on("data", (d) => { t.stderr = appendCapped(t.stderr, d); });
    child.on("error", (e) => finish(t, "failed", { error: String(e?.message ?? e) }));
    child.on("close", (code, signal) => {
      if (t.status !== "running") return;
      finish(t, code === 0 ? "completed" : "failed", { exitCode: code, signal });
    });
    // finish() first: status is terminal even if close never fires.
    t.timer = setTimeout(() => { finish(t, "timeout", { error: `exceeded ${task.timeoutMs}ms` }); terminate(child); }, task.timeoutMs);
    t.timer.unref?.();
    return pub(t);
  }
  function get(id, withOutput = false) {
    const t = tasks.get(id); if (!t) fail("unknown_task", `unknown task id: ${id}`);
    t.includeOutput = withOutput; return pub(t);
  }
  return {
    start,
    status: (id) => get(id, false),
    result: (id) => get(id, true),
    list: () => [...tasks.values()].map((t) => pub(t)),
    cancel(id) {
      const t = tasks.get(id); if (!t) fail("unknown_task", `unknown task id: ${id}`);
      if (t.status === "running") { finish(t, "cancelled", {}); terminate(t.child); }
      return pub(t);
    },
    cancelAll() {
      const out = [];
      for (const t of tasks.values()) if (t.status === "running") { finish(t, "cancelled", {}); terminate(t.child); out.push(pub(t)); }
      return out;
    },
    workflowStatus: () => workflowStatus(project, [...tasks.values()].map((t) => pub(t))),
  };
}
