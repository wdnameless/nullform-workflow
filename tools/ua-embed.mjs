#!/usr/bin/env node
/**
 * tools/ua-embed.mjs — UA viewer как встроенная вкладка дашборда.
 *
 * Сервер дашборда отдаёт стейт синхронно, а viewer стартует до двух минут
 * (первая загрузка). Поэтому `getUaViewerUrl` синхронен: возвращает готовый
 * URL либо пинает фоновый запуск и отдаёт null — клиент подхватит URL
 * следующим опросом. Один корень — один viewer-процесс; остановка сервера
 * убивает детей (на win32 — taskkill деревом, на POSIX — группой).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { locateUaGraph } from "./ua-graph.mjs";
import { findFreePort, parseUaUrl, startViewerProcess, UA_DEFAULT_PORT } from "./ua-viewer.mjs";

const viewers = new Map(); // absRoot -> { status, url, child, error, at }
let hooksInstalled = false;

/** pidfile viewer-процесса корня: переживает крэш сервера, чистит сирот. */
export function uaViewerPidPath(key) {
  const h = createHash("sha256").update(String(key)).digest("hex").slice(0, 16);
  return join(tmpdir(), `ua-viewer-${h}.pid`);
}

function pidAlive(pid) {
  if (!pid || pid === process.pid) return false;
  if (process.platform === "win32") {
    try {
      const res = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], { encoding: "utf8", timeout: 10000, shell: false, windowsHide: true });
      return res?.status === 0 && String(res.stdout || "").includes(String(pid));
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPidTree(pid) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { encoding: "utf8", timeout: 15000, shell: false, windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

/** Убить viewer прошлого (умершего) сервера дашборда для этого корня. */
export function killStaleViewer(key) {
  const path = uaViewerPidPath(key);
  try {
    if (!existsSync(path)) return;
    const pid = Number(String(readFileSync(path, "utf8")).trim());
    if (pidAlive(pid)) killPidTree(pid);
  } catch { /* pidfile — подсказка, не обязательство */ } finally {
    try { rmSync(path, { force: true }); } catch { /* already gone */ }
  }
}

/**
 * Готовый URL viewer для корня или null. Первый вызов при наличии графа
 * запускает viewer в фоне. Никогда не бросает и не ждёт.
 */
export function getUaViewerUrl(absRoot, deps = {}) {
  const key = String(absRoot);
  const known = viewers.get(key);
  if (known && known.status !== "failed") return known.status === "ready" ? known.url : null;
  if (known && Date.now() - (known.at || 0) < 60000) return null;
  let graph = null;
  try {
    graph = locateUaGraph(key);
  } catch {
    return null;
  }
  if (!graph) {
    viewers.set(key, { status: "none", url: null, child: null, error: null });
    return null;
  }
  installExitHook();
  viewers.set(key, { status: "starting", url: null, child: null, error: null });
  launchInBackground(key, deps).catch(() => {});
  return null;
}

/** Прицепить uaViewerUrl к санитизированному archGraph (только точный матч). */
export function attachUaViewerUrl(state, absRoot, deps = {}) {
  try {
    const url = getUaViewerUrl(absRoot, deps);
    if (url && state?.archGraph && parseUaUrl(url) === url) state.archGraph.uaViewerUrl = url;
  } catch {
    // встройка опциональна: дашборд обязан жить без неё
  }
  return state;
}

async function launchInBackground(key, deps) {
  killStaleViewer(key);
  try {
    const port = await findFreePort(deps.port || UA_DEFAULT_PORT);
    const started = await startViewerProcess({
      root: resolve(key),
      port,
      spawnFn: deps.spawnFn,
      stdout: null,
      stderr: null,
      downloadFn: deps.downloadFn,
      extractFn: deps.extractFn,
      hashFn: deps.hashFn,
    });
    if (started.url && parseUaUrl(started.url) === started.url) {
      viewers.set(key, { status: "ready", url: started.url, child: started.child, error: null, at: Date.now() });
      if (started.child?.pid) {
        try { writeFileSync(uaViewerPidPath(key), String(started.child.pid)); } catch { /* подсказка, не обязательство */ }
      }
      started.child?.on?.("exit", () => {
        try { rmSync(uaViewerPidPath(key), { force: true }); } catch { /* already gone */ }
        if (viewers.get(key)?.child === started.child) viewers.set(key, { status: "failed", url: null, child: null, error: "exit", at: Date.now() });
      });
    } else {
      viewers.set(key, { status: "failed", url: null, child: null, error: "no-url", at: Date.now() });
    }
  } catch (err) {
    viewers.set(key, { status: "failed", url: null, child: null, error: String(err?.message || err), at: Date.now() });
  }
}

/** Остановить все viewer-процессы. Дергается при остановке сервера. */
export function stopUaViewers() {
  for (const [key, rec] of viewers) {
    killViewer(rec?.child);
    try { rmSync(uaViewerPidPath(key), { force: true }); } catch { /* already gone */ }
    viewers.delete(key);
  }
}

function killViewer(child) {
  if (!child) return;
  try {
    if (child.pid) {
      killPidTree(child.pid);
      return;
    }
    child.kill("SIGKILL");
  } catch { /* already gone */ }
}

function installExitHook() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.on("exit", () => stopUaViewers());
}
