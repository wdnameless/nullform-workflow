import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimTask, completeTask } from "../workflow/claims.mjs";
import { remember } from "../workflow/remember.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "workflow-remember-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function completedFixture(t, overrides = {}) {
  const root = sandbox(t);
  const changeDir = join(root, "openspec", "changes", "demo");
  mkdirSync(changeDir, { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "logic.mjs"), "export const value = 42;\n");
  writeFileSync(join(changeDir, "manifest.md"), "| R01 | deliver verified completion |\n| R02 | refuse bypass |\n");
  const contract = {
    schemaVersion: 2,
    change: "demo",
    requirements: ["R01", "R02"],
    files: ["src/logic.mjs"],
    goal: "Deliver verified completion",
    acceptance: [{ requirement: "R01", check: 1 }],
    invariants: [{ requirement: "R02", check: 2 }],
    budget: { attempts: 3, contextResets: 1 },
    checks: [
      [process.execPath, "-e", "process.exit(0)"],
      [process.execPath, "-e", "process.exit(0)"],
    ],
    ...overrides,
  };
  writeFileSync(join(root, "contract.json"), JSON.stringify(contract, null, 2));
  const claim = claimTask(root, "worker-task", "agent-a", "contract.json");
  completeTask(root, "worker-task", claim.token);
  return { root, token: claim.token, contract };
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "application/json" : null) },
    text: async () => JSON.stringify(payload),
  };
}

function fakeHindsightFetch(calls) {
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.id === undefined) return jsonResponse({}, 202);
    if (body.method === "initialize") {
      return jsonResponse({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake", version: "1" } } });
    }
    if (body.method === "tools/list") {
      return jsonResponse({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "retain", inputSchema: { type: "object", properties: { content: { type: "string" } }, required: ["content"] } }] } });
    }
    if (body.method === "tools/call") {
      return jsonResponse({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "stored" }] } });
    }
    return jsonResponse({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown" } });
  };
}

function operatorConfig(root) {
  const path = join(root, "operator-mcp.json");
  const authorization = ["Bearer", "test", "secret", "token", "123456"].join(" ");
  writeFileSync(path, JSON.stringify({ mcpServers: { hindsight: { type: "http", url: "https://up.test/mcp/", headers: { Authorization: authorization } } } }));
  return path;
}

test("preview writes a local receipt pinned to current evidence without disclosing the claim token", async (t) => {
  const { root, token } = completedFixture(t);
  const result = await remember(root, { task: "worker-task", project: "demo-project", decision: "Pinned checks decide completion" });
  assert.equal(result.ok, true);
  assert.equal(result.mode, "preview");
  assert.equal(result.hindsight.status, "skipped");
  assert.equal(result.change, "demo");
  assert.deepEqual(result.requirements, ["R01", "R02"]);
  assert.equal(result.evidence.contractDigest, digest(readFileSync(join(root, "contract.json"))));
  assert.equal(result.evidence.manifestDigest, digest(readFileSync(join(root, "openspec", "changes", "demo", "manifest.md"))));
  assert.equal(result.evidence.files[0].digest, digest(readFileSync(join(root, "src", "logic.mjs"))));
  assert.equal(result.evidence.checks.length, 2);
  assert.ok(result.evidence.checks.every((check) => check.exitCode === 0 && /^[a-f0-9]{64}$/.test(check.argvDigest)));
  const receiptPath = join(root, result.receipt.path);
  assert.ok(existsSync(receiptPath));
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  assert.equal(receipt.receiptDigest, result.receipt.digest);
  assert.equal(receipt.hindsight.status, "skipped");
  assert.doesNotMatch(JSON.stringify(result), new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(readFileSync(receiptPath, "utf8"), new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const repeat = await remember(root, { task: "worker-task", project: "demo-project", decision: "Pinned checks decide completion" });
  assert.equal(repeat.receipt.digest, result.receipt.digest);
  assert.equal(repeat.receipt.recordedAt, result.receipt.recordedAt);
});

test("preview refuses uncompleted, unknown and legacy v1 tasks", async (t) => {
  const root = sandbox(t);
  const changeDir = join(root, "openspec", "changes", "demo");
  mkdirSync(changeDir, { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "logic.mjs"), "export const value = 1;\n");
  writeFileSync(join(changeDir, "manifest.md"), "| R01 | deliver verified completion |\n| R02 | refuse bypass |\n");
  const v2 = {
    schemaVersion: 2, change: "demo", requirements: ["R01", "R02"], files: ["src/logic.mjs"],
    goal: "Deliver verified completion", acceptance: [{ requirement: "R01", check: 1 }],
    invariants: [{ requirement: "R02", check: 2 }], budget: { attempts: 3, contextResets: 1 },
    checks: [[process.execPath, "-e", "process.exit(0)"], [process.execPath, "-e", "process.exit(0)"]],
  };
  writeFileSync(join(root, "contract.json"), JSON.stringify(v2));
  claimTask(root, "active-task", "agent-a", "contract.json");
  await assert.rejects(remember(root, { task: "active-task", project: "demo", decision: "Not yet verified" }), { code: "ECONTRACT" });
  await assert.rejects(remember(root, { task: "missing-task", project: "demo", decision: "No claim exists" }), { code: "ENOCLAIM" });
  const v1Root = sandbox(t);
  const v1Dir = join(v1Root, "openspec", "changes", "demo");
  mkdirSync(v1Dir, { recursive: true });
  mkdirSync(join(v1Root, "src"), { recursive: true });
  writeFileSync(join(v1Root, "src", "logic.mjs"), "export const value = 1;\n");
  writeFileSync(join(v1Dir, "manifest.md"), "| R01 | deliver verified completion |\n");
  writeFileSync(join(v1Root, "contract.json"), JSON.stringify({ schemaVersion: 1, change: "demo", requirements: ["R01"], files: ["src/logic.mjs"], checks: [[process.execPath, "-e", "process.exit(0)"]] }));
  const v1Claim = claimTask(v1Root, "legacy-task", "agent-a", "contract.json");
  completeTask(v1Root, "legacy-task", v1Claim.token);
  await assert.rejects(remember(v1Root, { task: "legacy-task", project: "demo", decision: "Legacy contract" }), { code: "ECONTRACT" });
});

test("stale scoped bytes or contract changes refuse remembering", async (t) => {
  const staleFile = completedFixture(t);
  writeFileSync(join(staleFile.root, "src", "logic.mjs"), "export const value = 7;\n");
  await assert.rejects(remember(staleFile.root, { task: "worker-task", project: "demo", decision: "Stale file decision" }), { code: "ESTALE" });
  const staleContract = completedFixture(t);
  const contractPath = join(staleContract.root, "contract.json");
  const mutated = JSON.parse(readFileSync(contractPath, "utf8"));
  mutated.goal = "Changed goal";
  writeFileSync(contractPath, JSON.stringify(mutated, null, 2));
  await assert.rejects(remember(staleContract.root, { task: "worker-task", project: "demo", decision: "Stale contract decision" }), { code: "ESTALE" });
});

test("secrets, claim tokens and raw chats are refused without a receipt", async (t) => {
  const { root, token } = completedFixture(t);
  await assert.rejects(remember(root, { task: "worker-task", project: "demo", decision: "Rotate Bearer abcdefgh12345678 now" }), { code: "ESECRET" });
  const calls = [];
  for (const prefix of ["deploy credential is", "password", "API key is", "пароль", "токен доступа"]) {
    const decision = `${prefix} ${"example".repeat(3)}`;
    await assert.rejects(remember(root, { task: "worker-task", project: "demo", decision, send: true,
      config: operatorConfig(root), fetchImpl: fakeHindsightFetch(calls) }), { code: "ESECRET" });
  }
  assert.equal(calls.length, 0);
  assert.equal(existsSync(join(root, ".workflow/memory")), false);
  await assert.rejects(remember(root, { task: "worker-task", project: "demo", decision: `Holder token is ${token}` }), { code: "ESECRET" });
  await assert.rejects(remember(root, { task: "worker-task", project: "demo", decision: "User: ship it\nAssistant: done\nUser: ship it again" }), { code: "EARGS" });
  await assert.rejects(remember(root, { task: "worker-task", project: "demo", decision: "   " }), { code: "EARGS" });
  assert.equal(existsSync(join(root, ".workflow", "memory")), false);
});

test("explicit send retains through the real proxy offline and deduplicates", async (t) => {
  const { root, token } = completedFixture(t);
  const config = operatorConfig(root);
  const calls = [];
  const flags = { task: "worker-task", project: "demo-project", decision: "Pinned checks decide completion", config, send: true, fetchImpl: fakeHindsightFetch(calls) };
  const result = await remember(root, flags);
  assert.equal(result.ok, true);
  assert.equal(result.mode, "send");
  assert.equal(result.hindsight.status, "sent");
  assert.equal(result.hindsight.tool, "retain");
  const call = calls.find((item) => item.method === "tools/call");
  assert.ok(call);
  assert.equal(call.params.name, "retain");
  assert.match(call.params.arguments.content, /Decision: Pinned checks decide completion/);
  assert.match(call.params.arguments.content, new RegExp(result.evidence.contractDigest));
  assert.doesNotMatch(JSON.stringify(call), new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(JSON.stringify(call), /test-secret-token-123456/);
  const receipt = JSON.parse(readFileSync(join(root, result.receipt.path), "utf8"));
  assert.equal(receipt.hindsight.status, "sent");
  const before = calls.length;
  await remember(root, { ...flags, send: false });
  const repeat = await remember(root, flags);
  assert.equal(repeat.deduplicated, true);
  assert.equal(repeat.hindsight.status, "sent");
  assert.equal(calls.length, before);
});

test("unavailable Hindsight service preserves the local receipt", async (t) => {
  const { root } = completedFixture(t);
  const config = operatorConfig(root);
  const failingFetch = async () => { throw new Error("connect ECONNREFUSED"); };
  const result = await remember(root, { task: "worker-task", project: "demo-project", decision: "Pinned checks decide completion", config, send: true, fetchImpl: failingFetch });
  assert.equal(result.ok, false);
  assert.equal(result.hindsight.status, "failed");
  assert.equal(result.hindsight.error, "hindsight unavailable");
  const receiptPath = join(root, result.receipt.path);
  assert.ok(existsSync(receiptPath));
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  assert.equal(receipt.receiptDigest, result.receipt.digest);
  assert.equal(receipt.hindsight.status, "failed");
  assert.doesNotMatch(JSON.stringify(result), /ECONNREFUSED|up\.test|test-secret-token/);
  const missingConfig = await remember(root, { task: "worker-task", project: "demo-project", decision: "Pinned checks decide completion", config: join(root, "absent.json"), send: true, fetchImpl: failingFetch });
  assert.equal(missingConfig.ok, false);
  assert.equal(missingConfig.hindsight.error, "hindsight configuration unavailable");
  assert.ok(existsSync(join(root, missingConfig.receipt.path)));
});

test("a decision containing a configured secret value is refused before sending", async (t) => {
  const { root } = completedFixture(t);
  const config = operatorConfig(root);
  const calls = [];
  await assert.rejects(
    remember(root, { task: "worker-task", project: "demo-project", decision: "Rotate plainsecretvalue99 today", config, send: true, fetchImpl: fakeHindsightFetch(calls), env: { ...process.env, OPERATOR_SECRET_TOKEN: "plainsecretvalue99" } }),
    { code: "ESECRET" },
  );
  assert.equal(calls.length, 0);
  assert.equal(existsSync(join(root, ".workflow", "memory")), false);
});
