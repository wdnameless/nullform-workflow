// daily-mcp-hindsight-proxy.mjs — stdio MCP proxy in front of the remote
// (Streamable HTTP) Hindsight MCP server, with secret redaction both ways.
//
// Why: OMP/the agent talks stdio; Hindsight is remote HTTP carrying an
// Authorization header. The proxy holds the upstream URL+headers from a
// separate operator-provided config (never printed), forwards JSON-RPC over
// fetch (application/json or text/event-stream responses, Mcp-Session-Id and
// MCP-Protocol-Version preserved), and redacts secret patterns plus every
// known credential value before retain (outbound) and before returning
// recall (inbound). Fail closed: unparseable/redaction-failing payloads and
// upstream error bodies are never forwarded raw.
//
// Usage (point OMP's hindsight mcpServers entry at this stdio command):
//   node tools/daily-mcp-hindsight-proxy.mjs --config <operator-mcp.json>
//       [--upstream-name hindsight-upstream|hindsight] [--timeout-ms N]
// Env fallbacks: DAILY_MCP_HINDSIGHT_CONFIG, DAILY_MCP_HINDSIGHT_UPSTREAM,
// DAILY_MCP_HINDSIGHT_TIMEOUT_MS.
// Config shape (same as installed ~/.omp/agent/mcp.json):
//   { "mcpServers": { "hindsight": { "type": "http", "url": "https://…/mcp/",
//       "headers": { "Authorization": "Bearer …" } } } }
// or the same entry named "hindsight-upstream". Header values may use
// ${ENV_VAR} expansion; a missing variable fails closed.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { redactSecret, redactPolicySecrets } from './review/redact.mjs';

export const REDACTED = '[REDACTED]';

const PATTERNS = [
  [/\b(Authorization\s*[:=]\s*)(?:Bearer|Basic|Token|ApiKey)?\s*[A-Za-z0-9._~+\/=-]{4,}/gi, `$1${REDACTED}`],
  [/\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTED],
  [/\b(?:hs|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, REDACTED],
  [/((?:api[_-]?key|x-api-key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|credential)["']?\s*[:=]\s*["']?)[^\s"',}\]]{4,}/gi, `$1${REDACTED}`],
  [/([?&](?:api[_-]?key|apikey|key|token|access_token|signature|secret)=)[^&\s]+/gi, `$1${REDACTED}`],
];

export function redactText(text, knownSecrets = []) {
  let out = typeof text === 'string' ? text : String(text ?? '');
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  for (const secret of knownSecrets) out = redactSecret(out, secret);
  out = redactPolicySecrets(out);
  return out;
}

/** Deep-redact every string in a JSON value. Throws on cycles (fail closed). */
export function redactValue(value, knownSecrets = [], seen = new Set()) {
  if (typeof value === 'string') return redactText(value, knownSecrets);
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error('circular payload');
    seen.add(value);
    const out = value.map((v) => redactValue(v, knownSecrets, seen));
    seen.delete(value);
    return out;
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) throw new Error('circular payload');
    seen.add(value);
    const out = {};
    for (const [k, v] of Object.entries(value)) out[redactText(k, knownSecrets)] = redactValue(v, knownSecrets, seen);
    seen.delete(value);
    return out;
  }
  return value;
}

/** Parse SSE text into JSON values (skips comments, keep-alives, non-JSON). */
export function parseSseEvents(text) {
  const out = [];
  let data = [];
  const flush = () => {
    if (!data.length) return;
    const payload = data.join('\n').trim();
    data = [];
    if (!payload || payload === '[DONE]') return;
    try { out.push(JSON.parse(payload)); } catch { /* non-JSON SSE data: drop */ }
  };
  for (const line of String(text).split(/\r?\n/)) {
    if (line === '') flush();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  flush();
  return out;
}

function expandEnv(value, env) {
  return value.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_, name) => {
    if (typeof env[name] !== 'string' || env[name] === '') throw new Error('missing env var in header');
    return env[name];
  });
}

/** https anywhere; plain http only to loopback hosts. */
export function isAllowedUpstreamUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * Load {url, headers, knownSecrets} from an operator config. Accepts
 * mcpServers.hindsight (original) or mcpServers["hindsight-upstream"].
 * Errors are generic: they never contain the URL or header values.
 */
export function loadUpstreamConfig(configPath, opts = {}) {
  const fail = (m) => { throw new Error(`daily-mcp-hindsight-proxy: invalid upstream config (${m})`); };
  let cfg;
  try { cfg = JSON.parse(readFileSync(configPath, 'utf8')); } catch { fail('unreadable or non-JSON'); }
  const servers = cfg && typeof cfg === 'object' ? cfg.mcpServers : null;
  if (!servers || typeof servers !== 'object') fail('missing mcpServers');
  const name = opts.upstreamName || (servers['hindsight-upstream'] ? 'hindsight-upstream' : 'hindsight');
  const entry = servers[name];
  if (!entry || typeof entry !== 'object') fail('upstream entry not found');
  if (entry.type && entry.type !== 'http') fail('upstream entry is not Streamable HTTP');
  const url = typeof entry.url === 'string' ? entry.url : '';
  if (!isAllowedUpstreamUrl(url)) fail('upstream url must be https, or http to loopback only');
  const env = opts.env ?? process.env;
  const headers = {};
  if (entry.headers !== undefined) {
    if (!entry.headers || typeof entry.headers !== 'object' || Array.isArray(entry.headers)) fail('headers must be an object');
    for (const [k, v] of Object.entries(entry.headers)) {
      if (typeof v !== 'string') fail('header values must be strings');
      headers[k] = expandEnv(v, env);
    }
  }
  const knownSecrets = Object.values(headers).filter((v) => v.length >= 8);
  for (const [k, v] of Object.entries(env)) {
    if (/(API_KEY|TOKEN|SECRET|PASSWORD|AUTHORIZATION)/i.test(k) && typeof v === 'string' && v.length >= 8) knownSecrets.push(v);
  }
  return { url, headers, knownSecrets };
}

export function parseProxyArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    config: env.DAILY_MCP_HINDSIGHT_CONFIG || '',
    upstreamName: env.DAILY_MCP_HINDSIGHT_UPSTREAM || '',
    timeoutMs: Number(env.DAILY_MCP_HINDSIGHT_TIMEOUT_MS) || 60_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const eq = argv[i].indexOf('=');
    const flag = eq >= 0 ? argv[i].slice(0, eq) : argv[i];
    const inline = eq >= 0 ? argv[i].slice(eq + 1) : undefined;
    const value = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === '--config') opts.config = value() || opts.config;
    else if (flag === '--upstream-name') opts.upstreamName = value() || opts.upstreamName;
    else if (flag === '--timeout-ms') { const n = Number(value()); if (Number.isFinite(n) && n > 0) opts.timeoutMs = n; }
    else if (flag === '--help' || flag === '-h') opts.help = true;
    else throw new Error(`daily-mcp-hindsight-proxy: unknown argument ${flag}`);
  }
  return opts;
}

const HELP = `daily-mcp-hindsight-proxy.mjs — stdio MCP proxy to remote Hindsight (Streamable HTTP)
Usage: node tools/daily-mcp-hindsight-proxy.mjs --config <operator-mcp.json> [--upstream-name hindsight-upstream|hindsight] [--timeout-ms N]
Config: {"mcpServers":{"hindsight":{"type":"http","url":"https://…/mcp/","headers":{"Authorization":"Bearer …"}}}}
Env: DAILY_MCP_HINDSIGHT_CONFIG, DAILY_MCP_HINDSIGHT_UPSTREAM, DAILY_MCP_HINDSIGHT_TIMEOUT_MS`;

/**
 * Create the proxy core. write(line) receives one NDJSON line per message
 * (no trailing newline). handleLine/handleMessage resolve to forwarded
 * messages. Standalone GET SSE stream is opt-in (CLI enables it).
 */
export function createHindsightProxy(opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const write = opts.write ?? ((line) => process.stdout.write(`${line}\n`));
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const knownSecrets = opts.knownSecrets ?? [];
  const maxBodyBytes = opts.maxBodyBytes ?? 4 * 1024 * 1024;
  const maxBufferedBytes = opts.maxBufferedBytes ?? 1024 * 1024;
  const nowFn = opts.now ?? Date.now;
  if (opts.url && !isAllowedUpstreamUrl(opts.url)) {
    throw new Error('daily-mcp-hindsight-proxy: upstream url must be https, or http to loopback only');
  }
  let sessionId = null;
  let protocolVersion = null;
  let streamAbort = null;
  let streamStarted = false;
  let closed = false;

  const synthError = (id, message, code = -32603) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  const emit = (msg) => { const line = JSON.stringify(msg); write(line); return msg; };

  function requestHeaders(extra = {}) {
    return {
      ...opts.headers,
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
      ...extra,
    };
  }

  function rememberSession(response) {
    try {
      const v = response?.headers?.get?.('mcp-session-id');
      if (typeof v === 'string' && v) sessionId = v;
    } catch { /* fake headers */ }
  }

  const chunkBytes = (v) => (typeof v === 'string' ? Buffer.byteLength(v) : v?.byteLength ?? 0);
  const cancelReader = (reader) => { try { reader?.cancel?.()?.catch?.(() => {}); } catch {} };
  const checkDeadline = ({ signal, deadlineAt }) => {
    if (signal?.aborted || (deadlineAt != null && nowFn() > deadlineAt)) throw new Error('upstream body deadline exceeded');
  };

  async function readNext(reader, signal) {
    if (!signal) return reader.read();
    let onAbort;
    const aborted = new Promise((_, rej) => {
      onAbort = () => { cancelReader(reader); rej(new Error('upstream body aborted')); };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    try { return await Promise.race([reader.read(), aborted]); }
    finally { signal.removeEventListener('abort', onAbort); }
  }

  /** Bounded whole-body read: max bytes + overall deadline, reader cancelled on violation. */
  async function readBoundedText(response, ctx) {
    const body = response?.body;
    if (!body || typeof body.getReader !== 'function') {
      const text = typeof response?.text === 'function' ? await response.text() : '';
      checkDeadline(ctx);
      if (Buffer.byteLength(text) > maxBodyBytes) throw new Error('upstream body too large');
      return text;
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = '', total = 0;
    try {
      for (;;) {
        checkDeadline(ctx);
        const { done, value } = await readNext(reader, ctx.signal);
        if (done) break;
        total += chunkBytes(value);
        if (total > maxBodyBytes) throw new Error('upstream body too large');
        text += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      checkDeadline(ctx);
      return text;
    } catch (err) { cancelReader(reader); throw err; }
  }

  /**
   * Incremental SSE consume: onMessage fires as each complete event arrives
   * (never waits for EOF). Buffered/unemitted bytes and total bytes (when
   * capped) are bounded; deadline/idle violations cancel the reader.
   */
  async function consumeSse(response, { signal, deadlineAt = null, idleTimeoutMs = null, maxTotalBytes = null, onMessage }) {
    const body = response?.body;
    if (!body || typeof body.getReader !== 'function') {
      const text = typeof response?.text === 'function' ? await response.text() : '';
      checkDeadline({ signal, deadlineAt });
      if (Buffer.byteLength(text) > (maxTotalBytes ?? maxBodyBytes)) throw new Error('upstream body too large');
      for (const m of parseSseEvents(text)) onMessage(m);
      return;
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buf = '', total = 0, lastProgress = nowFn();
    const feed = (text) => {
      buf += text;
      if (Buffer.byteLength(buf) > maxBufferedBytes) throw new Error('upstream SSE buffer too large');
      let m;
      while ((m = /\r?\n\r?\n/.exec(buf))) {
        const chunk = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        for (const msg of parseSseEvents(chunk)) onMessage(msg);
        lastProgress = nowFn();
      }
    };
    try {
      for (;;) {
        checkDeadline({ signal, deadlineAt });
        if (idleTimeoutMs != null && nowFn() - lastProgress > idleTimeoutMs) throw new Error('upstream SSE idle timeout');
        const { done, value } = await readNext(reader, signal);
        if (done) break;
        total += chunkBytes(value);
        if (maxTotalBytes != null && total > maxTotalBytes) throw new Error('upstream body too large');
        feed(typeof value === 'string' ? value : decoder.decode(value, { stream: true }));
      }
      feed(decoder.decode());
      if (buf.trim()) for (const msg of parseSseEvents(buf)) onMessage(msg);
    } catch (err) { cancelReader(reader); throw err; }
  }

  function startStandaloneStream() {
    if (streamStarted || closed || !sessionId) return;
    streamStarted = true;
    streamAbort = new AbortController();
    (async () => {
      try {
        const res = await fetchImpl(opts.url, {
          method: 'GET',
          headers: requestHeaders({ Accept: 'text/event-stream' }),
          signal: streamAbort.signal,
        });
        rememberSession(res);
        if (!res?.ok) return; // e.g. 405: server offers no standalone stream
        await consumeSse(res, {
          signal: streamAbort.signal, idleTimeoutMs: timeoutMs,
          onMessage: (raw) => {
            if (closed) return;
            for (const msg of Array.isArray(raw) ? raw : [raw]) {
              try { emit(redactValue(msg, knownSecrets)); } catch { /* fail closed: drop */ }
            }
          },
        });
      } catch { /* stream ended/aborted/unsupported: never surface internals */ }
    })();
  }

  async function handleMessage(message) {
    const first = Array.isArray(message) ? message[0] : message;
    const id = first && typeof first === 'object' && 'id' in first ? first.id : undefined;
    const isNotification = id === undefined;
    if (!first || typeof first !== 'object' || typeof first.method !== 'string') {
      return isNotification ? [] : [emit(synthError(id, 'invalid request', -32600))];
    }
    if (first.method === 'initialize') {
      const pv = first.params?.protocolVersion;
      if (typeof pv === 'string' && pv) protocolVersion = pv;
    }
    let payload;
    try { payload = redactValue(message, knownSecrets); }
    catch { return isNotification ? [] : [emit(synthError(id, 'payload rejected'))]; }

    const controller = new AbortController();
    const deadlineAt = nowFn() + timeoutMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(opts.url, {
        method: 'POST',
        headers: requestHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      return isNotification ? [] : [emit(synthError(id, 'upstream unavailable'))];
    }
    rememberSession(response);
    const status = response?.status ?? 0;
    if (status === 202 || status === 204) { clearTimeout(timer); return []; }
    if (!response?.ok) {
      // Fail closed: upstream error bodies may echo credentials — never forward.
      clearTimeout(timer);
      return isNotification ? [] : [emit(synthError(id, `upstream error ${status || 'unknown'}`))];
    }

    let messages;
    try {
      const ct = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
      let raw;
      if (ct.includes('text/event-stream')) {
        raw = [];
        await consumeSse(response, {
          signal: controller.signal, deadlineAt, maxTotalBytes: maxBodyBytes,
          onMessage: (m) => raw.push(m),
        });
      } else {
        raw = [JSON.parse(await readBoundedText(response, { signal: controller.signal, deadlineAt }))];
      }
      messages = raw.flatMap((m) => (Array.isArray(m) ? m : [m]));
    } catch {
      clearTimeout(timer);
      return isNotification ? [] : [emit(synthError(id, 'upstream unavailable'))];
    }
    clearTimeout(timer);
    const out = [];
    for (const msg of messages) {
      try { out.push(emit(redactValue(msg, knownSecrets))); }
      catch { if (!isNotification) out.push(emit(synthError(id, 'upstream response rejected'))); }
    }
    if (opts.enableStandaloneStream && sessionId) startStandaloneStream();
    return out;
  }

  async function handleLine(line) {
    const text = String(line).trim();
    if (!text) return [];
    let message;
    try { message = JSON.parse(text); }
    catch { return [emit(synthError(null, 'parse error', -32700))]; }
    return handleMessage(message);
  }

  return {
    handleLine, handleMessage,
    get sessionId() { return sessionId; },
    close() { closed = true; streamAbort?.abort(); },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  let args;
  try { args = parseProxyArgs(); }
  catch (err) { process.stderr.write(`${err.message}\n`); process.exit(2); }
  if (args.help) { process.stdout.write(`${HELP}\n`); process.exit(0); }
  if (!args.config) { process.stderr.write('daily-mcp-hindsight-proxy: --config <path> required\n'); process.exit(2); }
  let upstream;
  try { upstream = loadUpstreamConfig(args.config, { upstreamName: args.upstreamName || undefined }); }
  catch (err) { process.stderr.write(`${err.message}\n`); process.exit(2); }
  const proxy = createHindsightProxy({
    url: upstream.url, headers: upstream.headers, knownSecrets: upstream.knownSecrets,
    timeoutMs: args.timeoutMs, enableStandaloneStream: true,
  });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on('line', (line) => { chain = chain.then(() => proxy.handleLine(line)).catch(() => {}); });
  rl.on('close', () => proxy.close());
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { proxy.close(); process.exit(0); });
}
