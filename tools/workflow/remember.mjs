import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { createHindsightProxy, loadUpstreamConfig, redactText } from "../daily-mcp-hindsight-proxy.mjs";
import { validatePathWithinScope } from "../worktree-snapshot.mjs";
import { verifiedGoal } from "./claims.mjs";

const TASK_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const CLAIM_TOKEN = /\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/i;
const RECEIPT_LIMIT = 128 * 1024;
const ALLOWED = new Set(["task", "project", "decision", "config", "send", "timeoutMs", "upstreamName", "fetchImpl", "env"]);

function fail(message, code) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function digestOf(value) {
  return hash(Buffer.from(JSON.stringify(value)));
}


function entry(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function checkedPath(root, rel) {
  if (typeof rel !== "string" || !rel || rel.length > 512 || CONTROL.test(rel) || isAbsolute(rel)) {
    fail("Pinned evidence path is invalid", "ECONTRACT");
  }
  const normalized = rel.replace(/\\/g, "/");
  if (normalized.split("/").some((part) => !part || part === "." || part === "..")) {
    fail("Pinned evidence path is invalid", "ECONTRACT");
  }
  const path = resolve(root, normalized);
  if (!validatePathWithinScope(path, root)) fail("Pinned evidence path escapes workspace", "EPATH");
  return path;
}

function validateDecision(decision) {
  if (typeof decision !== "string" || !decision.trim() || decision.length > 1000 || CONTROL.test(decision)) {
    fail("--decision must be a bounded non-empty single decision statement", "EARGS");
  }
  const text = decision.trim();
  if (/^\s*(user|assistant|human|system|chatgpt|claude)\s*:/im.test(text) || /\b(user|assistant|human)\s*:\s/.test(text)) {
    fail("--decision must not be a raw chat transcript", "EARGS");
  }
  const credential = /(?:^|[^\p{L}\d])(?:credentials?|passwords?|passphrases?|secrets?|tokens?|bearer|api[ _-]?keys?|private[ _-]?keys?|парол[ьяеи]|токен[а-я]*|секрет[а-я]*|ключ[а-я]*\s+api)(?![\p{L}\d])/iu;
  if (CLAIM_TOKEN.test(text) || credential.test(text)) fail("--decision must not contain claim tokens or credentials", "ESECRET");
  if (redactText(text) !== text) fail("--decision appears to contain a secret; refusing to remember it", "ESECRET");
  return text;
}

function ensureMemoryDir(root) {
  for (const rel of [".workflow", ".workflow/memory"]) {
    const path = checkedPath(root, rel);
    try {
      mkdirSync(path);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const info = entry(path);
    if (!info?.isDirectory() || info.isSymbolicLink()) fail("Memory receipt directory must be a plain directory", "EPATH");
  }
  return checkedPath(root, ".workflow/memory");
}

function writeReceipt(target, core, recordedAt, hindsight) {
  const document = { ...core, recordedAt, hindsight };
  const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`);
  if (bytes.length > RECEIPT_LIMIT) fail("Memory receipt exceeds its bound", "EBOUNDS");
  const pending = `${target}.${randomUUID()}.pending`;
  const descriptor = openSync(pending, "wx", 0o600);
  try {
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(pending, target);
}

function readFileSyncText(path) {
  const descriptor = openSync(path, constants.O_RDONLY);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > RECEIPT_LIMIT) fail("Memory receipt is not a bounded regular file", "EBOUNDS");
    return readFileSync(descriptor, "utf8");
  } finally {
    closeSync(descriptor);
  }
}

function readExistingReceipt(path, core) {
  const info = entry(path);
  if (!info) return null;
  if (info.isSymbolicLink() || !info.isFile()) fail("Memory receipt path is invalid", "EPATH");
  let document = null;
  try {
    document = JSON.parse(readFileSyncText(path));
  } catch {
    fail("Existing memory receipt is malformed; reconcile explicitly", "ECLAIMSTATE");
  }
  if (!document || document.receiptDigest !== core.receiptDigest || typeof document.recordedAt !== "string" || !Number.isFinite(Date.parse(document.recordedAt))) {
    fail("Existing memory receipt is inconsistent; reconcile explicitly", "ECLAIMSTATE");
  }
  const { recordedAt, hindsight, ...saved } = document;
  if (digestOf(saved) !== digestOf(core) || !["pending", "skipped", "failed", "sent"].includes(hindsight?.status)) {
    fail("Invalid memory receipt", "ECLAIMSTATE");
  }
  return { recordedAt, hindsight };
}

function buildResult(core, mode, receiptPath, recordedAt, hindsight, deduplicated) {
  return {
    ok: hindsight.status !== "failed",
    mode,
    project: core.project,
    task: core.task,
    change: core.change,
    requirements: core.requirements,
    decision: core.decision,
    revision: core.revision,
    evidence: core.evidence,
    receipt: { path: receiptPath, digest: core.receiptDigest, recordedAt },
    hindsight,
    ...(deduplicated ? { deduplicated: true } : {}),
  };
}

function memoryContent(core) {
  return [
    `Project: ${core.project}`,
    `Task: ${core.task}`,
    `Change: ${core.change}`,
    `Requirements: ${core.requirements.join(", ")}`,
    `Decision: ${core.decision}`,
    `Revision: ${core.revision ?? "none"}`,
    `CompletedAt: ${core.completedAt}`,
    `ContractDigest: ${core.evidence.contractDigest}`,
    `ManifestDigest: ${core.evidence.manifestDigest}`,
    `ReceiptDigest: ${core.receiptDigest}`,
  ].join("\n");
}

async function sendToHindsight(upstream, content, options) {
  const proxy = createHindsightProxy({
    url: upstream.url,
    headers: upstream.headers,
    knownSecrets: upstream.knownSecrets,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
    write: () => {},
  });
  const call = async (id, method, params) => {
    const messages = await proxy.handleMessage({ jsonrpc: "2.0", id, method, params });
    const message = (Array.isArray(messages) ? messages : []).find((item) => item && typeof item === "object" && item.id === id);
    if (!message || message.error) throw new Error("hindsight unavailable");
    return message.result;
  };
  try {
    await call(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "nullform-workflow-remember", version: "1.0" } });
    await proxy.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    const listed = await call(2, "tools/list", {});
    const tools = Array.isArray(listed?.tools) ? listed.tools : [];
    const tool = tools.find(item => item?.name === "retain");
    const fields = tool?.inputSchema?.properties;
    if (!fields?.content) throw new Error("hindsight retain tool unavailable");
    const args = { content };
    if (fields.document_id) args.document_id = options.digest;
    if (fields.bank_id) args.bank_id = "main";
    const result = await call(3, "tools/call", { name: tool.name, arguments: args });
    if (result?.isError || !Array.isArray(result?.content) || !result.content.length) throw new Error("hindsight unavailable");
    return tool.name;
  } finally {
    proxy.close();
  }
}

export async function remember(root, flags) {
  if (!flags || typeof flags !== "object" || Array.isArray(flags)) fail("Remember flags must be an object", "EARGS");
  for (const key of Object.keys(flags)) {
    if (!ALLOWED.has(key)) fail(`Unknown remember flag: ${key}`, "EARGS");
  }
  if (typeof flags.task !== "string" || !TASK_ID.test(flags.task)) fail("--task must be a lowercase alphanumeric/hyphen slug (1-64 characters)", "EARGS");
  if (typeof flags.project !== "string" || !PROJECT.test(flags.project)) fail("--project must be a bounded slug", "EARGS");
  const decision = validateDecision(flags.decision);
  const send = flags.send === true || flags.send === "true";
  if (flags.send !== undefined && flags.send !== true && flags.send !== "true" && flags.send !== false && flags.send !== "false") {
    fail("--send must be a bare flag", "EARGS");
  }
  let timeoutMs = 30000;
  if (flags.timeoutMs !== undefined) {
    const value = typeof flags.timeoutMs === "string" && /^\d+$/.test(flags.timeoutMs) ? Number(flags.timeoutMs) : flags.timeoutMs;
    if (!Number.isSafeInteger(value) || value < 1000 || value > 120000) fail("--timeout-ms must be an integer between 1000 and 120000", "EARGS");
    timeoutMs = value;
  }
  if (flags.fetchImpl !== undefined && typeof flags.fetchImpl !== "function") fail("fetchImpl must be a function", "EARGS");
  if (flags.env !== undefined && (flags.env === null || typeof flags.env !== "object" || Array.isArray(flags.env))) fail("env must be an object", "EARGS");
  const record = verifiedGoal(root, flags.task);
  const canonicalRoot = record.workspaceRoot;
  const files = record.completion.fileDigests.map(({ path, digest }) => ({ path, digest }));
  const revision = record.baseCommit;
  const checks = record.completion.checks.map((check, index) => ({ index: index + 1, exitCode: check.exitCode, argvDigest: digestOf(check.argv) }));
  const core = {
    schemaVersion: 1,
    project: flags.project,
    task: flags.task,
    change: record.contract.change,
    requirements: [...record.contract.requirements],
    decision,
    revision,
    generation: record.generation,
    completedAt: record.completion.completedAt,
    evidence: {
      contractPath: record.contractPath,
      contractDigest: record.contractDigest,
      manifestPath: record.manifestPath,
      manifestDigest: record.manifestDigest,
      files,
      checks,
    },
  };
  core.receiptDigest = digestOf(core);
  const content = memoryContent(core);
  if (redactText(content) !== content || CLAIM_TOKEN.test(content)) fail("Unsafe memory metadata", "ESECRET");
  let upstream = null;
  let configFailed = false;
  if (send) {
    if (typeof flags.config !== "string" || !flags.config.trim()) fail("--config is required with --send", "EARGS");
    try {
      const configPath = isAbsolute(flags.config) ? flags.config : resolve(canonicalRoot, flags.config);
      upstream = loadUpstreamConfig(configPath, { env: flags.env ?? process.env, upstreamName: typeof flags.upstreamName === "string" && flags.upstreamName ? flags.upstreamName : undefined });
    } catch {
      configFailed = true;
    }
    if (upstream && redactText(content, upstream.knownSecrets) !== content) {
      fail("Memory content appears to contain a secret; refusing to send it", "ESECRET");
    }
  }
  const mode = send ? "send" : "preview";
  const name = `${core.task}-${core.receiptDigest.slice(0, 16)}.json`;
  const rel = `.workflow/memory/${name}`;
  const target = join(ensureMemoryDir(canonicalRoot), name);
  const lock = `${target}.lock`;
  mkdirSync(lock);
  try {
    const existing = readExistingReceipt(target, core);
    if (existing?.hindsight.status === "pending") fail("Pending send requires operator reconciliation", "ECLAIMBUSY");
    if (existing && (!send || existing.hindsight.status === "sent")) {
      return buildResult(core, mode, rel, existing.recordedAt, existing.hindsight, true);
    }
    const recordedAt = existing?.recordedAt ?? new Date().toISOString();
    let hindsight = { status: "skipped" };
    if (configFailed) hindsight = { status: "failed", error: "hindsight configuration unavailable" };
    else if (send) {
      writeReceipt(target, core, recordedAt, { status: "pending" });
      try {
        const tool = await sendToHindsight(upstream, content, { timeoutMs, fetchImpl: flags.fetchImpl, digest: core.receiptDigest });
        hindsight = { status: "sent", tool, at: new Date().toISOString() };
      } catch {
        hindsight = { status: "failed", error: "hindsight unavailable" };
      }
    }
    writeReceipt(target, core, recordedAt, hindsight);
    return buildResult(core, mode, rel, recordedAt, hindsight, false);
  } finally {
    rmdirSync(lock);
  }
}
