// daily-mcp-embed-preload.mjs — cross-process 60/min limiter for Google embedding fetches.
// Usage: node --import ./tools/daily-mcp-embed-preload.mjs <mcp-server-entry>
// Env: DAILY_MCP_EMBED_RPM (default 60, clamped to max 60), DAILY_MCP_EMBED_STATE_FILE
// (default <tmpdir>/omp-daily-mcp-embed-state.json, shared by all local MCP processes).
// Only generativelanguage.googleapis.com :embedContent/:batchEmbedContents calls
// (incl. every retry, which re-enters fetch) are counted; all other fetch calls
// pass through untouched. No npm-package edits. Corrupt state fails closed.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const EMBED_RPM_DEFAULT = 60;
export const EMBED_RPM_MAX = 60;
export const EMBED_WINDOW_MS = 60_000;

const EMBED_RE = /:(?:batchEmbedContents|embedContent)(?:\b|$)/;

export function embedStateFile(env = process.env) {
  return env.DAILY_MCP_EMBED_STATE_FILE || join(tmpdir(), 'omp-daily-mcp-embed-state.json');
}

function parseRpm(value) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isInteger(n) || n < 1) return EMBED_RPM_DEFAULT;
  return Math.min(n, EMBED_RPM_MAX);
}

/** True iff this fetch would hit a Google generative-language embedding endpoint. */
export function isGoogleEmbeddingRequest(input, _init = undefined) {
  let raw;
  if (typeof input === 'string' || input instanceof URL) raw = String(input);
  else if (input && typeof input === 'object' && typeof input.url === 'string') raw = input.url;
  else return false;
  let url;
  try { url = new URL(raw); } catch { return false; }
  const host = url.hostname.toLowerCase();
  if (host !== 'generativelanguage.googleapis.com' && !host.endsWith('.generativelanguage.googleapis.com')) return false;
  return EMBED_RE.test(url.pathname);
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Sliding-window limiter persisted in a shared state file, so the limit is
 * aggregate across processes. Reservation is serialized with a mkdir lock
 * carrying an owner token: release only ever removes a lock whose token is
 * ours (claimed atomically via rename), stale locks are claimed by renaming
 * the directory to a unique path (never an unconditional rm of the original).
 * Corrupt/non-array/non-finite state fails closed. Lock acquisition and
 * acquire() are bounded by real elapsed time and attempt counts, so a frozen
 * injected clock cannot spin forever. now/sleep injectable for offline tests.
 */
export function createEmbedLimiter(opts = {}) {
  const rpm = parseRpm(opts.rpm ?? process.env.DAILY_MCP_EMBED_RPM);
  const windowMs = opts.windowMs ?? EMBED_WINDOW_MS;
  const stateFile = opts.stateFile ?? embedStateFile(opts.env ?? process.env);
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const lockDir = `${stateFile}.lock`;
  const staleMs = opts.staleMs ?? 5000;
  const lockTimeoutMs = opts.lockTimeoutMs ?? 10_000;
  const maxLockAttempts = opts.maxLockAttempts ?? Math.max(100, Math.ceil(lockTimeoutMs / 5) * 2);
  const maxAcquireAttempts = opts.maxAcquireAttempts ?? 1000;
  const acquireTimeoutMs = opts.acquireTimeoutMs ?? windowMs + lockTimeoutMs + 5000;

  function readStamps() {
    if (!existsSync(stateFile)) return [];
    let data;
    try { data = JSON.parse(readFileSync(stateFile, 'utf8')); }
    catch { throw new Error('daily-mcp embed limiter: corrupt state file'); }
    if (!Array.isArray(data) || data.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
      throw new Error('daily-mcp embed limiter: corrupt state file');
    }
    return data;
  }

  function writeStamps(stamps) {
    mkdirSync(dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(stamps));
    try { renameSync(tmp, stateFile); }
    catch { try { unlinkSync(stateFile); } catch {} renameSync(tmp, stateFile); }
  }

  function readOwner(dir) {
    try { return readFileSync(join(dir, 'owner'), 'utf8').trim(); } catch { return null; }
  }

  /** Atomically claim `dir` by renaming it to a unique path; returns claim path or null. */
  function claimDir(dir) {
    const claim = `${dir}.claim.${process.pid}.${randomUUID()}`;
    try { renameSync(dir, claim); return claim; } catch { return null; }
  }

  function releaseLock(token) {
    if (!token || readOwner(lockDir) !== token) return; // never delete a foreign lock
    const claim = claimDir(lockDir);
    if (!claim) return;
    if (readOwner(claim) !== token) { // stolen between check and rename: put it back
      try { renameSync(claim, lockDir); } catch { /* a new lockDir exists; leave claim for stale-breaker */ }
      return;
    }
    try { rmSync(claim, { recursive: true, force: true }); } catch {}
  }

  async function acquireLock() {
    mkdirSync(dirname(stateFile), { recursive: true });
    const realStart = Date.now();
    for (let attempt = 0; ; attempt++) {
      if (attempt > maxLockAttempts || Date.now() - realStart > lockTimeoutMs) {
        throw new Error('daily-mcp embed limiter: lock timeout');
      }
      let token = null;
      try {
        mkdirSync(lockDir);
        token = randomUUID();
        writeFileSync(join(lockDir, 'owner'), token);
        return token;
      } catch (err) {
        if (token) { releaseLock(token); throw err; }
        if (err?.code !== 'EEXIST') throw err;
      }
      // Lock held by someone: claim it only if stale, via atomic rename.
      try {
        if (now() - statSync(lockDir).mtimeMs > staleMs) {
          const claim = claimDir(lockDir);
          if (claim) rmSync(claim, { recursive: true, force: true });
          continue;
        }
      } catch { /* holder released meanwhile; retry */ }
      await sleep(5);
    }
  }

  /** Returns 0 when reserved, else ms until the oldest in-window stamp expires. */
  async function tryReserve() {
    const token = await acquireLock();
    try {
      const t = now();
      const stamps = readStamps().filter((n) => t - n < windowMs);
      if (stamps.length < rpm) { stamps.push(t); writeStamps(stamps); return 0; }
      writeStamps(stamps); // persist pruning so waiters compute from the same file
      return Math.max(1, Math.min(...stamps) + windowMs - t + 1);
    } finally { releaseLock(token); }
  }

  return {
    rpm, windowMs, stateFile,
    async acquire() {
      const realStart = Date.now();
      for (let attempt = 0; ; attempt++) {
        if (attempt > maxAcquireAttempts || Date.now() - realStart > acquireTimeoutMs) {
          throw new Error('daily-mcp embed limiter: acquire timeout');
        }
        const wait = await tryReserve();
        if (wait === 0) return;
        const remaining = acquireTimeoutMs - (Date.now() - realStart);
        if (remaining <= 0) throw new Error('daily-mcp embed limiter: acquire timeout');
        await sleep(Math.min(wait, remaining));
      }
    },
  };
}

/**
 * Wrap target.fetch so embedding calls wait for a reservation. Idempotent.
 * Returns a restore() function. Non-embedding calls delegate untouched.
 */
export function installEmbedLimiter(target = globalThis, opts = {}) {
  const original = target.fetch;
  if (typeof original !== 'function') throw new Error('daily-mcp embed limiter: no global fetch');
  if (original.__dailyMcpEmbedLimiter) return () => {};
  const limiter = opts.limiter ?? createEmbedLimiter(opts);
  const wrapped = async function (...args) {
    if (isGoogleEmbeddingRequest(args[0], args[1])) await limiter.acquire();
    return original.apply(this, args);
  };
  wrapped.__dailyMcpEmbedLimiter = true;
  target.fetch = wrapped;
  return () => { if (target.fetch === wrapped) target.fetch = original; };
}

// Auto-install only under `node --import` (or explicit opt-in); plain imports
// in tests stay side-effect free unless they call installEmbedLimiter.
const underImport = process.execArgv.some((a) => a === '--import' || a.startsWith('--import='));
if ((underImport || process.env.DAILY_MCP_EMBED_PRELOAD === '1') && process.env.DAILY_MCP_EMBED_PRELOAD !== '0') {
  installEmbedLimiter(globalThis);
}
