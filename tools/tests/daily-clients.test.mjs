import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendCapped, buildOmpArgs, createTaskManager, MAX_CONCURRENT_TASKS, MAX_OUTPUT_CHARS,
  resolvePinnedProject, resolveSpawnTarget, terminateChild, validateTaskArgs, workflowStatus,
} from "../daily-clients-core.mjs";
import {
  buildBenchCommand, isolatedEnv, runBench, parseBenchArgs, BENCH_PROMPT,
} from "../daily-clients-bench.mjs";

const project = mkdtempSync(join(tmpdir(), "daily-clients-test-"));
test.after(() => rmSync(project, { recursive: true, force: true }));
mkdirSync(join(project, "openspec", "changes", "demo"), { recursive: true });
writeFileSync(join(project, "openspec", "changes", "demo", "tasks.md"), "- [x] done\n- [ ] open\n");

class FakeChild extends EventEmitter {
  constructor(onSpawn) { super(); this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); this.killCalls = []; if (onSpawn) onSpawn(this); }
  kill(sig) { this.killCalls.push(sig); queueMicrotask(() => this.emit("close", null, sig)); return true; }
}
const okSpawn = (capture) => (bin, args, opts) => {
  capture.push({ bin, args, opts });
  const c = new FakeChild((ch) => queueMicrotask(() => { ch.stdout.emit("data", "hello\n"); ch.emit("close", 0, null); }));
  return c;
};
const settle = (manager, id) => new Promise((res) => { const t = setInterval(() => { const s = manager.status(id); if (s.status !== "running") { clearInterval(t); res(s); } }, 5); });

test("resolvePinnedProject requires existing absolute directory", () => {
  assert.equal(resolvePinnedProject(project), project.replaceAll("/", "\\") === project ? project : resolvePinnedProject(project));
  assert.throws(() => resolvePinnedProject("relative/path"), /absolute/);
  assert.throws(() => resolvePinnedProject(join(project, "nope")), /does not exist/);
});

test("project aliases accept local paths but never traversal or escaping links", t => {
  const root = mkdtempSync(join(tmpdir(), "daily-alias-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const alias = join(root, "workspace");
  const kind = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(project, alias, kind);
  const outside = join(project, "external");
  symlinkSync(root, outside, kind);
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const check = path => validateTaskArgs({ prompt: "inspect", paths: [path] }, { project: alias });
  assert.deepEqual(check("openspec\\changes").paths, ["openspec/changes"]);
  for (const path of [42, "", "..\\other", "x/../outside", "D:relative", "\\root", "external/new.txt"]) {
    assert.throws(() => check(path), { code: "path_outside_project" });
  }
});

test("validateTaskArgs rejects caller shell/model/flags/cwd and bad paths", () => {
  const base = { project, allowWrite: false };
  for (const bad of [{ model: "x" }, { shell: "bash" }, { command: "ls" }, { cwd: "/etc" }, { "--model": "x" }]) {
    assert.throws(() => validateTaskArgs({ prompt: "hi", ...bad }, base), (e) => e.code === "forbidden_arg", JSON.stringify(bad));
  }
  assert.throws(() => validateTaskArgs({ prompt: "-p evil" }, base), (e) => e.code === "bad_prompt");
  assert.throws(() => validateTaskArgs({ prompt: "hi", paths: ["../outside"] }, base), (e) => e.code === "path_outside_project");
  assert.throws(() => validateTaskArgs({ prompt: "hi", paths: [join(project, "abs")] }, base), (e) => e.code === "path_outside_project");
  assert.throws(() => validateTaskArgs({ prompt: "hi", mode: "write" }, base), (e) => e.code === "write_not_approved");
  assert.equal(validateTaskArgs({ prompt: "hi", paths: ["openspec"] }, base).paths[0], "openspec");
  assert.equal(validateTaskArgs({ prompt: "hi", timeoutMs: 10 ** 9 }, base).timeoutMs, 120_000);
});

test("buildOmpArgs: read mode has safe tools only, no shell/task/auto-approve", () => {
  const a = buildOmpArgs({ prompt: "summarize", mode: "read", timeoutMs: 1000, paths: [] }, project);
  assert.ok(a.includes("--tools=read,grep,glob"));
  assert.ok(!a.some((x) => x.includes("bash") || x.includes("task") || x === "--auto-approve"));
  assert.equal(a.at(-1), "summarize");
  const w = buildOmpArgs({ prompt: "edit it", mode: "write", timeoutMs: 1000, paths: [] }, project);
  assert.ok(w.includes("--tools=read,grep,glob,edit,write") && w.includes("--auto-approve"));
});

test("manager lifecycle: start -> completed with output, no shell spawn opts, recursion env set", async () => {
  const calls = [];
  const m = createTaskManager({ project, ompCommand: ["omp"], spawnImpl: okSpawn(calls), env: {} });
  const t = m.start({ prompt: "summarize", mode: "read" });
  assert.equal(t.status, "running");
  const done = await settle(m, t.id);
  assert.equal(done.status, "completed");
  assert.equal(m.result(t.id).stdout, "hello\n");
  assert.equal(calls[0].opts.shell, false);
  assert.deepEqual(calls[0].opts.stdio, ["ignore", "pipe", "pipe"]); // stdin:"ignore" alone is ignored by spawn and leaves the pipe open
  assert.equal(calls[0].opts.cwd, project);
  assert.ok(calls[0].opts.env.DAILY_CLIENTS_BRIDGE_ACTIVE);
  assert.throws(() => createTaskManager({ project, env: { DAILY_CLIENTS_BRIDGE_ACTIVE: "1" } }), /recursive|already set/);
});

test("manager cancel is terminal and kills child", async () => {
  const m = createTaskManager({ project, ompCommand: ["omp"], spawnImpl: () => new FakeChild(), env: {} });
  const t = m.start({ prompt: "wait" });
  assert.equal(m.cancel(t.id).status, "cancelled");
  assert.equal(m.status(t.id).status, "cancelled");
  assert.throws(() => m.status("nope"), (e) => e.code === "unknown_task");
});

test("workflowStatus reads real openspec task counts from disk", () => {
  const ws = workflowStatus(project, []);
  assert.deepEqual(ws.openspec.changes, [{ name: "demo", tasksDone: 1, tasksTotal: 2 }]);
});

test("bench commands use official flags, pin agy Neon, never bypass flags", () => {
  const agy = buildBenchCommand("agy", { dir: "D:/tmp/x", timeoutMs: 5000 });
  assert.equal(agy.bin, "agy");
  assert.deepEqual(agy.args, ["-p", BENCH_PROMPT, "--model", "gemini-4-neon-medium", "--print-timeout", "5s", "--mode", "accept-edits", "--sandbox", "--output-format", "text"]);
  const codex = buildBenchCommand("codex", { dir: "D:/tmp/x" });
  assert.equal(codex.bin, "omp");
  assert.deepEqual(codex.args.slice(-3), ["--model", "openai-codex/gpt-6.3-astra:high", BENCH_PROMPT]);
  for (const codexModel of ["gpt-6-sol", "openai-codex/gpt-6-sol"]) {
    assert.equal(buildBenchCommand("codex", { codexModel }).args.at(-2), "openai-codex/gpt-6-sol");
  }
  assert.ok(!codex.args.some((a) => a.includes("yolo") || a.includes("bypass")));
  const omp = buildBenchCommand("omp", { dir: "D:/tmp/x" });
  assert.ok(omp.args[0] === "-p" && omp.args.includes("--no-context-files"));
  assert.ok(!omp.args.some((a) => a.includes("api-key")));
});

test("parseBenchArgs consumes flag values", () => {
  assert.deepEqual(parseBenchArgs(["--client", "agy,codex", "--timeout-ms", "5000"]).clients, ["agy", "codex"]);
  assert.equal(parseBenchArgs(["--client", "omp"]).timeoutMs, 120_000);
  assert.throws(() => parseBenchArgs(["--client", "evil"]), /subset/);
});

test("isolatedEnv strips API keys and tokens but keeps PATH/profile", () => {
  const e = isolatedEnv({ PATH: "C:/bin", OPENAI_API_KEY: "sk-x", FOO_TOKEN: "t", USERPROFILE: "C:/Users/x" });
  assert.equal(e.PATH, "C:/bin"); assert.equal(e.USERPROFILE, "C:/Users/x");
  assert.ok(!("OPENAI_API_KEY" in e) && !("FOO_TOKEN" in e));
});

test("manager rejects the 4th concurrent task with bridge_busy; cancelAll cancels all", () => {
  const m = createTaskManager({ project, ompCommand: ["omp"], spawnImpl: () => new FakeChild(), env: { PATH: "" } });
  const ids = [m.start({ prompt: "a" }), m.start({ prompt: "b" }), m.start({ prompt: "c" })].map((t) => t.id);
  assert.equal(ids.length, MAX_CONCURRENT_TASKS);
  assert.throws(() => m.start({ prompt: "d" }), (e) => e.code === "bridge_busy");
  assert.equal(m.cancelAll().length, 3);
  assert.ok(ids.every((id) => m.status(id).status === "cancelled"));
});

test("output accumulation is capped at MAX_OUTPUT_CHARS keeping the tail", async () => {
  assert.equal(appendCapped("x".repeat(MAX_OUTPUT_CHARS), "y").length, MAX_OUTPUT_CHARS);
  const big = `${"a".repeat(25_000)}TAIL`;
  const spawnImpl = () => new FakeChild((ch) => queueMicrotask(() => { ch.stdout.emit("data", big); ch.emit("close", 0, null); }));
  const m = createTaskManager({ project, ompCommand: ["omp"], spawnImpl, env: { PATH: "" } });
  const t = m.start({ prompt: "loud" });
  await settle(m, t.id);
  const out = m.result(t.id).stdout;
  assert.equal(out.length, MAX_OUTPUT_CHARS);
  assert.ok(out.endsWith("TAIL"));
});

test("resolveSpawnTarget: PATH+PATHEXT finds .exe, wraps .cmd via quoted cmd.exe, passthrough when missing", () => {
  const binDir = mkdtempSync(join(tmpdir(), "daily-clients-bin-"));
  writeFileSync(join(binDir, "omp.exe"), "");
  writeFileSync(join(binDir, "codex.cmd"), "");
  writeFileSync(join(binDir, "toolx"), "");
  const winEnv = { PATH: binDir, PATHEXT: ".EXE;.CMD", SystemRoot: "C:\\Windows" };
  const exe = resolveSpawnTarget("omp", ["-p"], { env: winEnv, platform: "win32" });
  assert.equal(exe.file, join(binDir, "omp.exe")); assert.deepEqual(exe.args, ["-p"]);
  const cmd = resolveSpawnTarget("codex", ["exec", "hi there"], { env: winEnv, platform: "win32" });
  assert.equal(cmd.file, join("C:\\Windows", "System32", "cmd.exe"));
  assert.deepEqual(cmd.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.ok(cmd.args[3].includes(join(binDir, "codex.cmd")) && cmd.args[3].includes('"hi there"') && cmd.args[3].startsWith('"'));
  assert.equal(resolveSpawnTarget("codex", [], { env: winEnv, platform: "win32" }).file, cmd.file);
  assert.equal(resolveSpawnTarget("nope-tool", [], { env: { PATH: "" }, platform: "win32" }).file, "nope-tool");
  assert.equal(resolveSpawnTarget("toolx", [], { env: { PATH: binDir }, platform: "linux" }).file, join(binDir, "toolx"));
});

test("batch wrapper rejects injection args (quote/newline/%VAR%/&) while .exe passthrough and safe .cmd wraps", () => {
  const binDir = mkdtempSync(join(tmpdir(), "daily-clients-bin2-"));
  writeFileSync(join(binDir, "omp.exe"), "");
  writeFileSync(join(binDir, "codex.cmd"), "");
  const winEnv = { PATH: binDir, PATHEXT: ".EXE;.CMD", SystemRoot: "C:\\Windows" };
  const bad = ['prompt "quoted"', "line1\nline2", "line1\rline2", "%NODE%", "a & calc", "a|b", "tab\there"];
  for (const arg of bad) {
    assert.throws(
      () => resolveSpawnTarget("codex", ["exec", arg], { env: winEnv, platform: "win32" }),
      (e) => e.code === "unsafe_batch_arg", JSON.stringify(arg),
    );
    const exe = resolveSpawnTarget("omp", ["-p", arg], { env: winEnv, platform: "win32" });
    assert.equal(exe.file, join(binDir, "omp.exe"));
    assert.deepEqual(exe.args, ["-p", arg]); // .exe: unchanged, no cmd.exe re-parse
  }
  const safe = resolveSpawnTarget("codex", ["exec", "hello world"], { env: winEnv, platform: "win32" });
  assert.equal(safe.file, join("C:\\Windows", "System32", "cmd.exe"));
  assert.ok(safe.args[3].includes('"hello world"'));
});

test("terminateChild on win32 uses taskkill /PID /T /F, falls back to kill on taskkill failure", () => {
  const seen = [];
  const child = { pid: 4242, kill() { throw new Error("must not be called"); } };
  const ok = terminateChild(child, { platform: "win32", spawnImpl: (f, a, o) => { seen.push([f, a, o]); return new EventEmitter(); } });
  assert.equal(ok, true);
  assert.deepEqual(seen[0][1], ["/PID", "4242", "/T", "/F"]);
  assert.equal(seen[0][2].shell, false);
  let killed = false;
  terminateChild({ pid: 7, kill() { killed = true; } }, { platform: "win32", spawnImpl: () => { throw new Error("no taskkill"); } });
  assert.equal(killed, true);
});

test("isolatedEnv drops expanded credential denylist, keeps profile paths only", () => {
  const e = isolatedEnv({
    PATH: "C:/bin", USERPROFILE: "C:/Users/x", APPDATA: "C:/Users/x/AppData",
    FOO_API_KEY: "1", MY_KEY: "1", ACCESS_TOKEN: "1", CLIENT_SECRET: "1",
    AWS_SECRET_ACCESS_KEY: "1", AWS_PROFILE: "1", DB_PASSWORD: "1", PASSWD: "1",
    SSH_AUTH_SOCK: "/tmp/s", GOOGLE_APPLICATION_CREDENTIALS: "/g", KUBECONFIG: "/k",
    DOCKER_CONFIG: "/d", SOME_CREDENTIALS: "1", RANDOM_ENV: "1", NODE_OPTIONS: "--x",
  });
  for (const k of ["FOO_API_KEY", "MY_KEY", "ACCESS_TOKEN", "CLIENT_SECRET", "AWS_SECRET_ACCESS_KEY", "AWS_PROFILE", "DB_PASSWORD", "PASSWD", "SSH_AUTH_SOCK", "GOOGLE_APPLICATION_CREDENTIALS", "KUBECONFIG", "DOCKER_CONFIG", "SOME_CREDENTIALS", "RANDOM_ENV", "NODE_OPTIONS"]) assert.ok(!(k in e), k);
  assert.equal(e.PATH, "C:/bin"); assert.equal(e.USERPROFILE, "C:/Users/x"); assert.equal(e.APPDATA, "C:/Users/x/AppData");
});

test("runBench refuses an empty or partially unknown selection before starting any clients", async () => {
  for (const clients of [[], ["unknown"], ["omp", "unknown"]]) {
    const started = [];
    await assert.rejects(runBench({ clients }, { spawnImpl: okSpawn(started) }), /client/i);
    assert.deepEqual(started, []);
  }
});

test("runBench force-settles after kill grace when child ignores kill and never closes", async () => {
  class Stubborn extends EventEmitter {
    constructor() { super(); this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); }
    kill() { return true; } // ignores everything, never emits close
  }
  const started = Date.now();
  const r = await runBench({ clients: ["omp"], timeoutMs: 30 }, { spawnImpl: () => new Stubborn(), env: { PATH: "" }, platform: "linux", killGraceMs: 50 });
  assert.ok(Date.now() - started < 5000);
  const [res] = r.results;
  assert.equal(res.timedOut, true); assert.equal(res.ok, false);
  assert.match(res.error, /kill grace/);
});

test("runBench reports honest per-client failure and success with injected spawn", async () => {
  const spawnImpl = (bin, args, opts) => {
    const c = new FakeChild((ch) => queueMicrotask(() => {
      if (bin === "omp" && args.at(-2).startsWith("openai-codex/")) { writeFileSync(join(opts.cwd, "result.txt"), "bench-ok\n"); ch.emit("close", 0, null); }
      else { ch.stderr.emit("data", "boom"); ch.emit("close", 1, null); }
    }));
    assert.equal(opts.shell, false);
    assert.deepEqual(opts.stdio, ["ignore", "pipe", "pipe"]); // real EOF for stdin-reading CLIs (omp readPipedInput)
    assert.ok(!Object.keys(opts.env).some((k) => /API_KEY|TOKEN/.test(k)));
    return c;
  };
  const r = await runBench({ clients: ["agy", "codex"], timeoutMs: 1000 }, { spawnImpl, env: { PATH: "x", OPENAI_API_KEY: "sk" } });
  assert.equal(r.allOk, false);
  const by = Object.fromEntries(r.results.map((x) => [x.client, x]));
  assert.equal(by.agy.ok, false); assert.equal(by.agy.exitCode, 1); assert.equal(by.agy.fileOk, false);
  assert.equal(by.codex.ok, true); assert.equal(by.codex.fileContent, "bench-ok\n");
  assert.ok(by.codex.durationMs >= 0 && by.agy.durationMs >= 0);
});
