#!/usr/bin/env node
/**
 * tools/ua-viewer.mjs — запуск полного интерактивного дашборда
 * Understand-Anything (Egonex-AI, MIT) для проекта: `nullform ua serve`.
 *
 * Почему обёртка, а не вендоринг: viewer — это React-сборка (~2 МБ JS),
 * тянуть её в zero-dep npm-пакет нельзя. Вместо этого запускаем официальный
 * релизный тарболл через npx (кешируется после первой загрузки), а граф
 * берём из `.ua/knowledge-graph.json` проекта — его строит их же пайплайн
 * `/understand`. Нет графа — честно отказываем, а не показываем чужое демо.
 * Где npm запрещает remote-тарболлы — скачиваем curl во временный кэш.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { locateUaGraph } from "./ua-graph.mjs";

export const UA_VIEWER_VERSION = "2.9.8";
export const UA_VIEWER_TARBALL =
  `https://github.com/Egonex-AI/Understand-Anything/releases/download/v${UA_VIEWER_VERSION}/understand-anything-viewer.tgz`;
/** sha256 ассета v2.9.8 (807775 байт) — пин против latest и подмены. */
export const UA_VIEWER_SHA256 = "37393fc364e7c71b13ea657b9b2bca91c8232474dd7e6efb9f627e72a87ef65c";
export const UA_DEFAULT_PORT = 5173;
const URL_RE = /http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/;

/** Токен-URL из stdout viewer; null пока его нет. */
export function parseUaUrl(output) {
  const m = URL_RE.exec(String(output || ""));
  return m ? m[0] : null;
}

/** Первый свободный 127.0.0.1-порт от `from` вверх. */
export function findFreePort(from = UA_DEFAULT_PORT, { tries = 50 } = {}) {
  return new Promise((resolvePort, reject) => {
    const attempt = (port, left) => {
      if (left <= 0) {
        reject(new Error(`no free port in ${from}..${from + tries - 1}`));
        return;
      }
      const srv = createServer();
      srv.once("error", () => attempt(port + 1, left - 1));
      srv.listen(port, "127.0.0.1", () => srv.close(() => resolvePort(port)));
    };
    attempt(from, tries);
  });
}
const defaultExec = (cmd, args) => {
  try {
    if (process.platform === "win32") {
      const line = [cmd, ...args].map(quoteCmdArg).join(" ");
      return spawnSync("cmd.exe", ["/d", "/s", "/c", line], { encoding: "utf8", timeout: 15000, shell: false, windowsHide: true });
    }
    return spawnSync(cmd, args, { encoding: "utf8", timeout: 15000, shell: false, windowsHide: true });
  } catch {
    return { status: 1 };
  }
};

/** Квотирование аргумента для cmd.exe: без shell:true, инъекций нет. */
export function quoteCmdArg(value) {
  const s = String(value);
  if (!/[\s&|<>^()%!";,]/.test(s)) return s;
  return `"${s.replace(/(\\*)$/, "$1$1").replace(/"/g, '""')}"`;
}

/** Команда запуска viewer: на win32 npx — это .cmd, нужен cmd.exe. */
export function buildRunnerCommand(args) {
  if (process.platform === "win32") {
    return { cmd: "cmd.exe", args: ["/d", "/s", "/c", ["npx", ...args].map(quoteCmdArg).join(" ")] };
  }
  return { cmd: "npx", args: [...args] };
}
export function checkUaPrereqs({ root = process.cwd(), execFn = defaultExec } = {}) {
  const major = Number(String(process.versions?.node || "0").split(".")[0]) || 0;
  const nodeOk = major >= 18;
  const npxRes = execFn(process.platform === "win32" ? "npx.cmd" : "npx", ["--version"]);
  const npxOk = npxRes && npxRes.status === 0;
  const graphRel = locateUaGraph(root);
  return {
    ok: nodeOk && npxOk && Boolean(graphRel),
    checks: [
      { id: "node", ok: nodeOk, detail: nodeOk ? `node ${process.versions.node}` : `node ${process.versions.node} < 18` },
      { id: "npx", ok: npxOk, detail: npxOk ? "npx available" : "npx not found in PATH" },
      { id: "graph", ok: Boolean(graphRel), detail: graphRel || "no .ua/knowledge-graph.json (run /understand first)" },
    ],
  };
}

const USAGE = `nullform ua — полный граф Understand-Anything для проекта
  nullform ua check [--root DIR]              проверить Node/npx/граф
  nullform ua serve [--root DIR] [--port N] [--open]
`;

/**
 * CLI. deps: { stdout, stderr, spawnFn, openFn } — подменяются в тестах.
 * serve держит процесс до выхода viewer или Ctrl+C.
 */
export async function runUaCommand(args = [], deps = {}) {
  const output = deps.stdout || process.stdout;
  const errOut = deps.stderr || process.stderr;
  const [sub, ...rest] = args;
  if (sub === "-h" || sub === "--help" || !sub) {
    output.write(USAGE);
    return sub ? 0 : 2;
  }
  let root = deps.cwd || process.cwd();
  let port = null;
  let open = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--open") open = true;
    else if (a === "--root") root = rest[++i] || root;
    else if (a === "--port") port = Number(rest[++i]);
    else {
      errOut.write(`Error: unknown ua option "${a}"\n${USAGE}`);
      return 2;
    }
  }
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    errOut.write(`Error: --port must be 1..65535 (got "${rest[rest.indexOf("--port") + 1]}")\n`);
    return 2;
  }
  root = resolve(root);

  if (sub === "check") {
    const res = checkUaPrereqs({ root, execFn: deps.execFn });
    for (const c of res.checks) output.write(`${c.ok ? "ok" : "FAIL"} ${c.id}: ${c.detail}\n`);
    return res.ok ? 0 : 1;
  }
  if (sub !== "serve") {
    errOut.write(`Error: unknown ua subcommand "${sub}"\n${USAGE}`);
    return 2;
  }

  const pre = checkUaPrereqs({ root, execFn: deps.execFn });
  if (!pre.ok) {
    for (const c of pre.checks.filter((c) => !c.ok)) errOut.write(`ua: ${c.id}: ${c.detail}\n`);
    return 1;
  }
  const servePort = port ?? await findFreePort(UA_DEFAULT_PORT);
  const spawnFn = deps.spawnFn || spawn;
  let started;
  try {
    started = await startViewerProcess({
      root, port: servePort, spawnFn, stdout: output, stderr: errOut,
      open, openFn: deps.openFn, downloadFn: deps.downloadFn, extractFn: deps.extractFn, hashFn: deps.hashFn,
    });
  } catch (err) {
    errOut.write(`ua: ${err.message}\n`);
    return 1;
  }
  if (!started.url) {
    errOut.write("ua: viewer exited before printing its URL\n");
    return 1;
  }
  const stop = () => { try { started.child?.kill(); } catch { /* already gone */ } };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const code = await new Promise((done) => started.child.on("exit", done));
  return code === 0 ? 0 : code || 1;
}

const REMOTE_REFUSED_RE = /EALLOWREMOTE|remote.+disabled|allow.?remote/i;
const joinTmp = (name) => resolve(tmpdir(), name);

/** Скачать тарболл viewer через curl (настоящий .exe — cmd.exe не нужен). */
export function defaultDownload(url, dest, { timeoutMs = 120000 } = {}) {
  const curl = process.platform === "win32" ? "curl.exe" : "curl";
  let res;
  try {
    res = spawnSync(curl, ["-fsSL", "-o", dest, url], { encoding: "utf8", timeout: timeoutMs, shell: false, windowsHide: true });
  } catch (err) {
    throw new Error(`curl unavailable: ${err.message}`);
  }
  if (!res || res.status !== 0) throw new Error(`curl download failed (exit ${res?.status ?? "?"})`);
  return dest;
}

/** sha256 файла или null, если файла нет/не читается. */
export function sha256File(path) {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Тарболл в кэше: совпал по sha256 — переиспользуем без скачивания;
 * иначе качаем и проверяем. Отсутствие файла после downloadFn (стабы в
 * тестах) проверку не валит — только явное несовпадение.
 */
export function ensureViewerTarball(dest, { downloadFn = defaultDownload, hashFn = sha256File, expectedSha256 = UA_VIEWER_SHA256 } = {}) {
  if (expectedSha256 && hashFn(dest) === expectedSha256) return { dest, downloaded: false };
  downloadFn(UA_VIEWER_TARBALL, dest);
  const got = hashFn(dest);
  if (expectedSha256 && got && got !== expectedSha256) {
    throw new Error(`viewer tarball sha256 mismatch: got ${got}, expected ${expectedSha256}`);
  }
  return { dest, downloaded: true };
}

/** Имена записей tar не должны выходить за destDir. */
export function validateTarEntries(names) {
  for (const raw of names) {
    const name = String(raw || "").replace(/\\/g, "/");
    if (!name || name.startsWith("/") || /^[a-z]:/i.test(name) || /(^|\/)\.\.(\/|$)/.test(name)) {
      throw new Error(`unsafe tar entry: ${name}`);
    }
  }
}

/** Распаковать тарболл viewer, вернуть путь к bin/viewer.mjs. */
export function defaultExtract(tgz, destDir) {
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  const executable = process.platform === "win32" && process.env.SystemRoot
    ? resolve(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  const tar = (args) => {
    try {
      return spawnSync(executable, args, { encoding: "utf8", timeout: 60000, shell: false, windowsHide: true });
    } catch (err) {
      throw new Error(`tar unavailable: ${err.message}`);
    }
  };
  const list = tar(["-tzf", tgz]);
  if (!list || list.status !== 0) throw new Error(`tar list failed (exit ${list?.status ?? "?"})`);
  validateTarEntries(String(list.stdout || "").split("\n").map((s) => s.trim()).filter(Boolean));
  const res = tar(["-xzf", tgz, "-C", destDir]);
  if (!res || res.status !== 0) throw new Error(`tar extract failed (exit ${res?.status ?? "?"})`);
  const binJs = resolve(destDir, "package/bin/viewer.mjs");
  if (!existsSync(binJs)) throw new Error("viewer tarball has no package/bin/viewer.mjs");
  return binJs;
}
/**
 * Запустить viewer и вернуть {url, child} — резолвится на анонсе URL,
 */
export function startViewerProcess({ root, port, spawnFn = spawn, stdout = null, stderr = null, open = false, openFn = null, downloadFn = defaultDownload, extractFn = defaultExtract, hashFn = sha256File }) {
  const output = stdout;
  const errOut = stderr;
  const viewerArgs = (ref) => [ref, root, "--no-open", "--port", String(port)];
  const launch = (runner) => new Promise((done) => {
    const child = spawnFn(runner.cmd, runner.args, {
      stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true,
      detached: process.platform !== "win32",
    });
    let buf = "";
    let stderrText = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        errOut?.write?.("ua: viewer did not print its URL in 120s (first npx fetch can be slow)\n");
        try { child.kill(); } catch { /* already gone */ }
        done({ url: null, child, code: 1, stderrText });
      }
    }, 120000);
    if (timer.unref) timer.unref();
    child.stdout?.on("data", (chunk) => {
      buf += String(chunk);
      const found = parseUaUrl(buf);
      if (found && !settled) {
        settled = true;
        clearTimeout(timer);
        output?.write?.(`ua: ${found}\n`);
        if (open) openBrowser(found, openFn);
        done({ url: found, child, code: null, stderrText });
      }
    });
    child.stderr?.on("data", (chunk) => {
      stderrText = `${stderrText}${String(chunk)}`.slice(-2000);
      errOut?.write?.(`ua: ${String(chunk).trimEnd()}\n`);
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        errOut?.write?.(`ua: failed to start viewer: ${err.message}\n`);
        done({ url: null, child, code: 1, stderrText });
      }
    });
    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        done({ url: null, child, code, stderrText });
      }
    });
  });
  return (async () => {
    let attempt = await launch(buildRunnerCommand(viewerArgs(UA_VIEWER_TARBALL)));
    if (!attempt.url && REMOTE_REFUSED_RE.test(attempt.stderrText)) {
      errOut?.write?.("ua: npx remote fetch refused here; falling back to curl-cached viewer tarball…\n");
      const cached = joinTmp("understand-anything-viewer.tgz");
      const pkgDir = joinTmp("ua-viewer-pkg");
      // Локальный .tgz npx не исполняет (только notice) — запускаем node напрямую.
      const ensured = ensureViewerTarball(cached, { downloadFn, hashFn });
      const cachedBin = resolve(pkgDir, "package/bin/viewer.mjs");
      const binJs = !ensured.downloaded && existsSync(cachedBin) ? cachedBin : extractFn(cached, pkgDir);
      attempt = await launch({ cmd: process.execPath, args: [binJs, root, "--no-open", "--port", String(port)] });
    }
    return attempt;
  })();
}
function openBrowser(url, openFn) {
  if (openFn) {
    openFn(url);
    return;
  }
  const args = process.platform === "win32"
    ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    const child = spawn(args[0], args[1], { stdio: "ignore", shell: false, windowsHide: true });
    child.on("error", () => {});
    if (child.unref) child.unref();
  } catch { /* opener is best-effort */ }
}
