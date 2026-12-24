import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bridge = join(here, "..", "daily-clients-mcp.mjs");
const project = mkdtempSync(join(tmpdir(), "daily-clients-mcp-proj-"));
const fake = join(mkdtempSync(join(tmpdir(), "daily-clients-fake-")), "fake-omp.mjs");
writeFileSync(fake, `if (process.argv.some((a) => a.includes("hang"))) { setInterval(() => {}, 1000); } else { process.stdout.write(JSON.stringify(process.argv.slice(2))); process.stderr.write("fake-err"); }\n`);
const noBridgeEnv = { ...process.env }; delete noBridgeEnv.DAILY_CLIENTS_BRIDGE_ACTIVE;

function startBridge(extraEnv = {}) {
  const child = spawn(process.execPath, [bridge, "--project", project], {
    env: { ...noBridgeEnv, DAILY_CLIENTS_OMP_BIN: `"${process.execPath}" ${fake}`, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = ""; const waiters = new Map(); let seq = 0;
  child.stdout.on("data", (d) => {
    buf += d;
    for (const [id, res] of [...waiters]) {
      const line = buf.split("\n").find((l) => { try { return JSON.parse(l).id === id; } catch { return false; } });
      if (line) { waiters.delete(id); res(JSON.parse(line)); }
    }
  });
  const call = (method, params) => new Promise((res, rej) => {
    const id = ++seq; waiters.set(id, res);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => rej(new Error(`timeout waiting ${method}`)), 10000);
  });
  return { child, call };
}
const toolJson = (resp) => JSON.parse(resp.result.content[0].text);
async function poll(call, id) {
  for (let i = 0; i < 100; i++) { const s = toolJson(await call("tools/call", { name: "omp_status", arguments: { id } })); if (s.status !== "running") return s; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error("task never finished");
}

test("stdio MCP lifecycle: initialize, tools/list, start/status/result, workflow_status", async () => {
  const { child, call } = startBridge();
  try {
    const init = await call("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(init.result.serverInfo.name, "daily-clients-omp-bridge");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const tools = (await call("tools/list", {})).result.tools.map((t) => t.name);
    assert.deepEqual(tools.sort(), ["omp_cancel", "omp_result", "omp_start", "omp_status", "workflow_status"]);

    const started = toolJson(await call("tools/call", { name: "omp_start", arguments: { prompt: "summarize this" } }));
    assert.equal(started.status, "running");
    assert.equal((await poll(call, started.id)).status, "completed");
    const result = toolJson(await call("tools/call", { name: "omp_result", arguments: { id: started.id } }));
    const argv = JSON.parse(result.stdout);
    assert.ok(argv.includes("--tools=read,grep,glob") && argv.includes("-p"));
    assert.equal(argv.at(-1), "summarize this");
    assert.ok(!argv.some((a) => a.includes("bash")));

    const ws = toolJson(await call("tools/call", { name: "workflow_status", arguments: {} }));
    assert.equal(ws.project.replaceAll("\\", "/"), project.replaceAll("\\", "/"));
    assert.ok(Array.isArray(ws.tasks) && ws.tasks.length === 1);
  } finally { child.kill(); }
});

test("MCP rejects caller model/shell/write-without-approval as tool errors, not crashes", async () => {
  const { child, call } = startBridge();
  try {
    await call("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    for (const args of [{ prompt: "x", model: "gpt-evil" }, { prompt: "x", shell: "bash -c id" }, { prompt: "x", mode: "write" }, { prompt: "x", paths: ["..\\..\\windows"] }]) {
      const r = await call("tools/call", { name: "omp_start", arguments: args });
      assert.equal(r.result.isError, true, JSON.stringify(args));
    }
    const unknown = await call("tools/call", { name: "omp_nope", arguments: {} });
    assert.equal(unknown.error.code, -32602);
    const badMethod = await call("nope/method", {});
    assert.equal(badMethod.error.code, -32601);
  } finally { child.kill(); }
});

test("stdin EOF cancels running tasks and bridge exits", async () => {
  const { child, call } = startBridge();
  await call("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  const started = toolJson(await call("tools/call", { name: "omp_start", arguments: { prompt: "hang please" } }));
  assert.equal(started.status, "running");
  const closed = new Promise((res) => child.on("close", (code) => res(code)));
  child.stdin.end(); // EOF: client gone
  const code = await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error("bridge did not exit on EOF")), 8000))]);
  assert.equal(code, 0);
});

test("bridge refuses nested start when BRIDGE_ACTIVE env is set (recursion guard)", async () => {
  const child = spawn(process.execPath, [bridge, "--project", project], {
    env: { ...noBridgeEnv, DAILY_CLIENTS_BRIDGE_ACTIVE: "omp-outer" }, stdio: ["ignore", "pipe", "pipe"],
  });
  const code = await new Promise((res) => child.on("close", res));
  assert.notEqual(code, 0);
});
