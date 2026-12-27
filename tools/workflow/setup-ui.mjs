import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { CONCRETE_HARNESSES } from "../installation/state.mjs";
import { sanitizeError } from "../self-update.mjs";
import { runSetup } from "../harness-setup.mjs";
import { resolveConfigUserHome } from "./config.mjs";
import { buildSetupState, saveSetupConfig } from "./onboarding.mjs";

const UI_DIR = fileURLToPath(new URL("./ui/", import.meta.url));
const MAX_BODY_BYTES = 256 * 1024;
const CSP = "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";

function loadUiAssets() {
  return {
    html: readFileSync(join(UI_DIR, "setup.html"), "utf8"),
    css: readFileSync(join(UI_DIR, "setup.css"), "utf8"),
    js: readFileSync(join(UI_DIR, "setup.js"), "utf8"),
  };
}

function jsonError(message, code) {
  return Object.assign(new Error(message), { code });
}

function send(res, status, body, contentType, extraHeaders = {}) {
  res.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    ...extraHeaders,
  });
  res.end(body);
}

function sendJson(res, status, payload) {
  send(res, status, `${JSON.stringify(payload)}\n`, "application/json; charset=utf-8");
}

function hostAllowed(req, port) {
  const host = String(req.headers.host || "").toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejectBody(jsonError("Request body is too large", "PAYLOAD_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolveBody(text ? JSON.parse(text) : {});
      } catch {
        rejectBody(jsonError("Request body must be valid JSON", "INVALID_JSON"));
      }
    });
    req.on("error", (error) => rejectBody(error));
  });
}

function normalizeProjectRoot(raw, harness, cwd) {
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    throw jsonError("projectRoot must be a string", "INVALID_ARGUMENT");
  }
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (/[\x00-\x1f\x7f]/.test(trimmed)) throw jsonError("projectRoot contains control characters", "INVALID_ARGUMENT");
  if (trimmed) return resolve(cwd, trimmed);
  if (harness === "cursor") return resolve(cwd);
  return undefined;
}

async function installHarnessFromUi(body, context) {
  const harness = typeof body.harness === "string" ? body.harness : "";
  if (!CONCRETE_HARNESSES.includes(harness)) {
    throw jsonError(`Unsupported harness "${harness}". Choose one of: ${CONCRETE_HARNESSES.join(", ")}`, "INVALID_HARNESS");
  }
  const projectRoot = normalizeProjectRoot(body.projectRoot || context.projectRoot, harness, context.cwd);
  let stdout = "";
  let stderr = "";
  const code = await runSetup(
    {
      harness,
      yes: true,
      userHome: context.userHome,
      ...(projectRoot ? { projectRoot } : {}),
      env: context.env,
    },
    {
      env: context.env,
      userHome: context.userHome,
      stdout: { write: (chunk) => { stdout += chunk; } },
      stderr: { write: (chunk) => { stderr += chunk; } },
      isTTY: false,
    },
  );
  if (code !== 0) {
    const line = (stderr || stdout).trim().split(/\r?\n/).filter(Boolean).pop() || "install_failed";
    throw jsonError(sanitizeError(line).slice(0, 400), "INSTALL_FAILED");
  }
  context.projectRoot = projectRoot;
  return { ...statePayload(context), harness };
}

function statePayload(context) {
  const state = buildSetupState({
    cwd: context.cwd,
    userHome: context.userHome,
    env: context.env,
    projectRoot: context.projectRoot,
    includeDoctor: true,
  });
  return {
    ...state,
    suggestedHarness: context.defaultHarness,
    installProjectRoot: context.projectRoot || "",
    defaultScope: context.scope || state.defaultScope,
  };
}

async function handleApi(req, res, url, context) {
  if (req.headers["x-nullform-token"] !== context.token) {
    sendJson(res, 403, { ok: false, error: "FORBIDDEN", detail: "Missing or invalid setup token. Reload the setup page." });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/state") {
    sendJson(res, 200, statePayload(context));
    return;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED", detail: "Use GET or POST." });
    return;
  }
  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] || ""))) {
    sendJson(res, 415, { ok: false, error: "UNSUPPORTED_MEDIA_TYPE", detail: "Content-Type must be application/json." });
    return;
  }
  const body = await readJsonBody(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw jsonError("Expected a JSON object", "INVALID_ARGUMENT");
  }
  if (url.pathname === "/api/config") {
    if (body.scope === "project" && body.projectRoot && body.projectRoot !== (context.projectRoot || context.cwd)) {
      throw jsonError("Project changed. Reload the setup page before saving.", "INVALID_ARGUMENT");
    }
    const result = saveSetupConfig({
      cwd: context.projectRoot || context.cwd,
      userHome: context.userHome,
      env: context.env,
      scope: body.scope,
      patch: body.patch,
    });
    sendJson(res, 200, { ok: true, changed: result.changed, scope: result.scope, path: result.path });
    return;
  }
  if (url.pathname === "/api/install") {
    const result = await installHarnessFromUi(body, context);
    sendJson(res, 200, result);
    return;
  }
  sendJson(res, 404, { ok: false, error: "NOT_FOUND", detail: "Unknown API route." });
}

function apiErrorStatus(code) {
  return new Set(["INVALID_ARGUMENT", "INVALID_HARNESS", "INVALID_JSON", "INVALID_CONFIG", "INVALID_SCOPE", "INVALID_PATCH", "PAYLOAD_TOO_LARGE"]).has(code)
    ? 400
    : 500;
}

async function handleRequest(req, res, context) {
  const url = new URL(req.url, `http://127.0.0.1:${context.port}`);
  if (!hostAllowed(req, context.port)) {
    sendJson(res, 403, { ok: false, error: "FORBIDDEN_HOST", detail: "Host is not allowed." });
    return;
  }
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const html = context.assets.html.replaceAll("__NULLFORM_TOKEN__", context.token);
    send(res, 200, html, "text/html; charset=utf-8", { "content-security-policy": CSP });
    return;
  }
  if (req.method === "GET" && url.pathname === "/setup.css") {
    send(res, 200, context.assets.css, "text/css; charset=utf-8", { "content-security-policy": "default-src 'none'" });
    return;
  }
  if (req.method === "GET" && url.pathname === "/setup.js") {
    send(res, 200, context.assets.js, "text/javascript; charset=utf-8", { "content-security-policy": "default-src 'none'" });
    return;
  }
  if (req.method === "GET" && url.pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  if (url.pathname.startsWith("/api/")) {
    try {
      await handleApi(req, res, url, context);
    } catch (error) {
      const code = error.code || "INTERNAL_ERROR";
      const detail = sanitizeError(error.message || String(error));
      sendJson(res, apiErrorStatus(code), { ok: false, error: code, detail });
    }
    return;
  }
  sendJson(res, 404, { ok: false, error: "NOT_FOUND", detail: "Not found." });
}

function truthy(value) {
  return /^(?:1|true|yes|on)$/i.test(String(value || "").trim());
}

function openBrowser(url, env) {
  const platform = process.platform;
  let command;
  let args;
  if (platform === "win32") {
    command = "cmd";
    args = ["/c", "start", "", url];
  } else if (platform === "darwin") {
    command = "open";
    args = [url];
  } else {
    command = "xdg-open";
    args = [url];
  }
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true, env });
  child.on("error", () => {});
  child.unref();
}

function waitForShutdown() {
  return new Promise((resolveShutdown) => {
    const stop = () => {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      resolveShutdown();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

export async function startSetupUi(options = {}) {
  const cwd = resolve(options.cwd || process.cwd());
  const env = options.env || process.env;
  const userHome = resolveConfigUserHome(options.userHome, env);
  const port = options.port === undefined ? 0 : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw jsonError("Port must be an integer between 0 and 65535", "INVALID_ARGUMENT");
  }
  if (options.defaultHarness && !CONCRETE_HARNESSES.includes(options.defaultHarness)) {
    throw jsonError(`Choose a supported harness: ${CONCRETE_HARNESSES.join(", ")}`, "INVALID_HARNESS");
  }
  const token = randomBytes(24).toString("hex");
  const assets = loadUiAssets();
  const context = {
    cwd,
    env,
    userHome,
    token,
    assets,
    port: 0,
    scope: options.scope || null,
    defaultHarness: options.defaultHarness || null,
    projectRoot: options.projectRoot ? resolve(cwd, options.projectRoot) : undefined,
  };
  const server = createServer((req, res) => {
    handleRequest(req, res, context).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: "INTERNAL_ERROR", detail: sanitizeError(error.message) });
      else res.end();
    });
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", () => resolveListen());
  });
  context.port = server.address().port;
  const url = `http://127.0.0.1:${context.port}/`;
  return {
    server,
    url,
    port: context.port,
    token,
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
  };
}

export async function runSetupUiCommand(options = {}) {
  const out = options.stdout || process.stdout;
  const errOut = options.stderr || process.stderr;
  const env = options.env || process.env;
  try {
    const handle = await startSetupUi({ ...options, env });
    out.write(`Nullform setup UI: ${handle.url}\n`);
    out.write("Local-only. Press Ctrl+C to stop the setup server.\n");
    if (options.open !== false && !truthy(env.NF_NO_OPEN) && !truthy(env.CI)) {
      try {
        openBrowser(handle.url, env);
      } catch {
        out.write("Open the URL above in your browser.\n");
      }
    }
    await waitForShutdown();
    await handle.close();
    return 0;
  } catch (error) {
    errOut.write(`setup ui error: ${sanitizeError(error.message)}\n`);
    return 1;
  }
}

