#!/usr/bin/env node
// Separate operator-run benchmark: SAME synthetic task through official CLIs
//   agy (Neon) | OMP with openai-codex | OMP with Muse
// Each run gets a fresh temp dir (no project context), env stripped of API
// keys/tokens (subscription/OAuth stores under the user profile are untouched;
// parent installs + authenticates the clients interactively), a hard timeout,
// and an honest report (missing binary / nonzero exit / timeout / wrong file
// are failures, never hidden). Flags verified against official docs:
//   agy: -p/--print --model <slug> --print-timeout <dur> --sandbox --mode accept-edits
//        (Neon slugs from `agy models`, e.g. gemini-4-neon-medium)
// Both OMP arms select a model for this process only, never changing chat settings.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { appendCapped, resolveSpawnTarget, terminateChild } from "./daily-clients-core.mjs";

export const BENCH_PROMPT = "Create a file named result.txt in the current directory containing exactly bench-ok followed by a newline. Do not create other files.";
export const EXPECTED = "bench-ok\n";
export const DEFAULT_AGY_MODEL = "gemini-4-neon-medium";
export const CLIENTS = ["agy", "codex", "omp"];
// Credential denylist (matches *_KEY, *_TOKEN, *_SECRET, *_CREDENTIALS,
// *PASSWORD*, AWS_*, and named credential pointers). Enforced doubly by the
// allowlist below: only OS/profile-path variables survive at all.
const CREDENTIAL_RE = /(_KEY|_TOKEN|_SECRET|_CREDENTIALS|PASSWORD|PASSWD|_AUTH_TOKEN|^AWS_|^SSH_AUTH_SOCK$|^GOOGLE_APPLICATION_CREDENTIALS$|^KUBECONFIG$|^DOCKER_CONFIG$|^ANTHROPIC_AUTH)/i;
export function isCredentialEnvKey(k) { return CREDENTIAL_RE.test(k); }
const ENV_ALLOW = new Set([
  "PATH", "PATHEXT", "ComSpec", "SystemRoot", "windir", "OS", "TEMP", "TMP",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "USERNAME", "USERDOMAIN", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
]);

// Allowlist env: keep OS + profile paths only (so subscription login stores
// still work); every credential-shaped var is dropped. No credentials printed.
export function isolatedEnv(base = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || isCredentialEnvKey(k)) continue;
    const canon = [...ENV_ALLOW].find((a) => a.toLowerCase() === k.toLowerCase());
    if (canon) out[k] = v;
  }
  out.NO_COLOR = "1";
  return out;
}

export function buildBenchCommand(client, { timeoutMs = 120_000, agyModel = DEFAULT_AGY_MODEL, codexModel = "gpt-6.3-astra:high", ompModel = "opencode-go/muse-ember-1.1-free" } = {}) {
  const secs = Math.max(1, Math.ceil(timeoutMs / 1000));
  switch (client) {
    case "agy": return { bin: "agy", args: ["-p", BENCH_PROMPT, "--model", agyModel, "--print-timeout", `${secs}s`, "--mode", "accept-edits", "--sandbox", "--output-format", "text"] };
    case "codex":
    case "omp": {
      const model = client === "codex" ? `openai-codex/${codexModel.replace(/^openai-codex\//, "")}` : ompModel;
      return { bin: "omp", args: ["-p", "--no-session", "--no-context-files", "--max-time", String(secs), "--model", model, BENCH_PROMPT] };
    }
    default: throw new Error(`unknown client: ${client}`);
  }
}

function runOne(client, opts, deps) {
  const { spawnImpl = spawn, env = process.env, keep = false, platform, killGraceMs = 1000 } = deps;
  const dir = mkdtempSync(join(tmpdir(), `daily-clients-bench-${client}-`));
  const cmd = buildBenchCommand(client, { ...opts, dir });
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? 120_000;
  return new Promise((resolvePromise) => {
    let stdout = "", stderr = "", timedOut = false, settled = false, timer = null, graceTimer = null;
    const done = (extra) => {
      if (settled) return; settled = true; clearTimeout(timer); clearTimeout(graceTimer);
      let fileOk = false, fileContent = null;
      try { const p = join(dir, "result.txt"); if (existsSync(p)) { fileContent = readFileSync(p, "utf8"); fileOk = fileContent === EXPECTED; } } catch {}
      const ok = !timedOut && extra.exitCode === 0 && !extra.error && fileOk;
      const report = {
        client, bin: cmd.bin, resolvedBin: extra.resolvedBin, args: cmd.args, dir: keep ? dir : undefined,
        durationMs: Date.now() - started, exitCode: extra.exitCode ?? null, signal: extra.signal ?? null,
        timedOut, ok, fileOk, fileContent,
        error: extra.error ?? (timedOut ? "timeout" : fileOk === false && extra.exitCode === 0 ? "result.txt missing or content mismatch" : null),
        stdoutTail: stdout.slice(-2000), stderrTail: stderr.slice(-2000),
      };
      if (!keep) try { rmSync(dir, { recursive: true, force: true }); } catch {}
      resolvePromise(report);
    };
    const childEnv = isolatedEnv(env);
    const target = resolveSpawnTarget(cmd.bin, cmd.args, { env: childEnv, platform });
    let child;
    try { child = spawnImpl(target.file, target.args, { cwd: dir, shell: false, stdio: ["ignore", "pipe", "pipe"], env: childEnv, windowsHide: true }); }
    catch (e) { done({ error: String(e?.message ?? e), resolvedBin: target.file }); return; }
    // On timeout: kill the tree, then FORCE-settle after the grace even if
    // the child never emits close/error (a hung client must not hang the bench).
    timer = setTimeout(() => {
      timedOut = true;
      terminateChild(child, { platform, spawnImpl });
      graceTimer = setTimeout(() => done({ error: `timeout: no exit within ${killGraceMs}ms kill grace`, resolvedBin: target.file }), killGraceMs);
    }, timeoutMs);
    child.stdout?.on("data", (d) => { stdout = appendCapped(stdout, d); });
    child.stderr?.on("data", (d) => { stderr = appendCapped(stderr, d); });
    child.on("error", (e) => done({ error: String(e?.message ?? e), resolvedBin: target.file }));
    child.on("close", (code, signal) => done({ exitCode: code, signal, resolvedBin: target.file }));
  });
}

export async function runBench(opts = {}, deps = {}) {
  const clients = opts.clients ?? CLIENTS;
  if (!clients.length || clients.some(client => !CLIENTS.includes(client))) {
    throw new Error(`Choose at least one client from ${CLIENTS.join(",")}`);
  }
  const results = [];
  for (const c of clients) results.push(await runOne(c, opts, deps)); // sequential: honest per-client timing, no quota burst
  return { task: BENCH_PROMPT, expectedFile: EXPECTED, timeoutMs: opts.timeoutMs ?? 120_000, results, allOk: results.every((r) => r.ok) };
}

export function parseBenchArgs(argv) {
  const o = { clients: ["agy", "codex", "omp"], timeoutMs: 120_000, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--client") o.clients = String(argv[++i]).split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--timeout-ms") o.timeoutMs = Number.parseInt(argv[++i], 10) || o.timeoutMs;
    else if (a === "--agy-model") o.agyModel = argv[++i];
    else if (a === "--codex-model") o.codexModel = argv[++i];
    else if (a === "--omp-model") o.ompModel = argv[++i];
    else if (a === "--keep") o.keep = true;
    else throw new Error(`unknown arg: ${a} (usage: --client agy,codex,omp --timeout-ms <n> [--agy-model <slug>] [--codex-model <m>] [--omp-model <m>] [--keep])`);
  }
  if (o.clients.some((c) => !CLIENTS.includes(c))) throw new Error(`--client must be subset of ${CLIENTS.join(",")}`);
  return o;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const opts = parseBenchArgs(process.argv.slice(2));
    const report = await runBench(opts, { keep: opts.keep });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.allOk ? 0 : 1;
  } catch (e) { process.stderr.write(`daily-clients-bench: ${e.message}\n`); process.exit(2); }
}
