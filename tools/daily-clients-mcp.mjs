#!/usr/bin/env node
// Local stdio MCP bridge: Antigravity (caller) -> bounded OMP task (worker).
// OMP stays the owner of chat/dispatch: this bridge only starts OMP as a
// headless child (`omp -p`) inside the operator-pinned project. It never
// takes a model/shell/binary/cwd from the MCP caller.
// Operator launch example (Antigravity MCP config, .mcp.json / agy mcp add):
//   node D:/.../tools/daily-clients-mcp.mjs --project D:/path/to/project
//   # write-capable adds operator approval: --allow-write
// Env equivalents: DAILY_CLIENTS_PROJECT, DAILY_CLIENTS_ALLOW_WRITE=1,
// DAILY_CLIENTS_MAX_TIMEOUT_MS, DAILY_CLIENTS_OMP_BIN (operator only).
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  assertNotRecursive, createTaskManager, parseOperatorCommand,
  resolvePinnedProject, BridgeError, DEFAULT_MAX_TIMEOUT_MS,
} from "./daily-clients-core.mjs";

export const SERVER_INFO = { name: "daily-clients-omp-bridge", version: "1.0.0" };
export const PROTOCOL_VERSION = "2025-11-25";

export const TOOLS = [
  {
    name: "omp_start",
    description: "Start a bounded headless OMP task in the operator-pinned project (max 3 concurrent; bridge_busy beyond that). Default mode=read (read/grep/glob only, no shell, no subagents). mode=write needs operator approval given at bridge launch, not by the caller. Caller cannot set model, shell, binary, cwd or flags.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        prompt: { type: "string", maxLength: 8000 },
        mode: { type: "string", enum: ["read", "write"] },
        timeoutMs: { type: "integer", minimum: 1 },
        paths: { type: "array", items: { type: "string" }, maxItems: 20 },
      },
      required: ["prompt"],
    },
  },
  { name: "omp_status", description: "Status of a task started by omp_start.", inputSchema: { type: "object", additionalProperties: false, properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "omp_result", description: "Status plus captured stdout/stderr (truncated) of a task.", inputSchema: { type: "object", additionalProperties: false, properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "omp_cancel", description: "Cancel a running task (kills the OMP child process tree).", inputSchema: { type: "object", additionalProperties: false, properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "workflow_status", description: "Real workflow status: pinned project, bridge tasks, and openspec/changes task counts read from disk.", inputSchema: { type: "object", additionalProperties: false, properties: {} } },
];

const text = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });
const errText = (e) => ({ content: [{ type: "text", text: `${e.code ?? "error"}: ${e.message}` }], isError: true });

// Pure handler: one JSON-RPC message -> response object | null (notification).
export function handleMessage(msg, manager) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "invalid request" } };
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const err = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  try {
    switch (method) {
      case "initialize": return ok({ protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO });
      case "ping": return ok({});
      case "tools/list": return ok({ tools: TOOLS });
      case "tools/call": {
        const name = params?.name, a = params?.arguments ?? {};
        if (typeof name !== "string") return err(-32602, "tools/call requires params.name");
        switch (name) {
          case "omp_start": return ok(text(manager.start(a)));
          case "omp_status": return ok(text(manager.status(a.id)));
          case "omp_result": return ok(text(manager.result(a.id)));
          case "omp_cancel": return ok(text(manager.cancel(a.id)));
          case "workflow_status": return ok(text(manager.workflowStatus()));
          default: return err(-32602, `unknown tool: ${name}`);
        }
      }
      default:
        if (id === undefined) return null; // notification, ignore
        return err(-32601, `method not found: ${method}`);
    }
  } catch (e) {
    if (id === undefined) return null;
    if (e instanceof BridgeError) return method === "tools/call" ? ok(errText(e)) : err(-32602, `${e.code}: ${e.message}`);
    return err(-32603, String(e?.message ?? e));
  }
}

export function parseLaunchArgs(argv, env = process.env) {
  let project, allowWrite = env.DAILY_CLIENTS_ALLOW_WRITE === "1";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--project") project = argv[++i];
    else if (argv[i].startsWith("--project=")) project = argv[i].slice("--project=".length);
    else if (argv[i] === "--allow-write") allowWrite = true;
    else throw new BridgeError("bad_launch_arg", `unknown launch arg: ${argv[i]} (usage: --project <dir> [--allow-write])`);
  }
  return { project: resolvePinnedProject(project ?? env.DAILY_CLIENTS_PROJECT), allowWrite };
}

export function main(argv = process.argv.slice(2), env = process.env) {
  assertNotRecursive(env);
  const { project, allowWrite } = parseLaunchArgs(argv, env);
  const maxTimeoutMs = Number.parseInt(env.DAILY_CLIENTS_MAX_TIMEOUT_MS ?? "", 10) || DEFAULT_MAX_TIMEOUT_MS;
  const manager = createTaskManager({ project, allowWrite, maxTimeoutMs, ompCommand: parseOperatorCommand(env.DAILY_CLIENTS_OMP_BIN), env });
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`); return; }
    const res = handleMessage(msg, manager);
    if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
  });
  // EOF on stdin (client gone): cancel running children, brief grace, exit.
  let exiting = false;
  const shutdown = () => {
    if (exiting) return; exiting = true;
    try { manager.cancelAll(); } catch {}
    setTimeout(() => process.exit(0), 250);
  };
  rl.on("close", shutdown);
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.stderr.write(`daily-clients-mcp: pinned=${project} allowWrite=${allowWrite}\n`);
  return manager;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try { main(); } catch (e) { process.stderr.write(`daily-clients-mcp: ${e.code ?? "error"}: ${e.message}\n`); process.exit(1); }
}
