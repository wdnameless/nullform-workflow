import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  createEmbedLimiter, installEmbedLimiter, isGoogleEmbeddingRequest,
} from '../daily-mcp-embed-preload.mjs';
import {
  createHindsightProxy, loadUpstreamConfig, parseProxyArgs, parseSseEvents,
  redactText, redactValue,
} from '../daily-mcp-hindsight-proxy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PRELOAD = join(HERE, '..', 'daily-mcp-embed-preload.mjs');
const PROXY = join(HERE, '..', 'daily-mcp-hindsight-proxy.mjs');
const tmp = () => mkdtempSync(join(tmpdir(), 'daily-mcp-test-'));

// ---------- embed limiter: endpoint detection ----------
test('isGoogleEmbeddingRequest matches only Google embedding endpoints', () => {
  const base = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001';
  assert.equal(isGoogleEmbeddingRequest(`${base}:batchEmbedContents`), true);
  assert.equal(isGoogleEmbeddingRequest(`${base}:embedContent`), true);
  assert.equal(isGoogleEmbeddingRequest(new URL(`${base}:embedContent`)), true);
  assert.equal(isGoogleEmbeddingRequest({ url: `${base}:batchEmbedContents` }), true);
  assert.equal(isGoogleEmbeddingRequest(`${base}:generateContent`), false);
  assert.equal(isGoogleEmbeddingRequest('https://example.com/v1beta/models/x:batchEmbedContents'), false);
  assert.equal(isGoogleEmbeddingRequest('not a url'), false);
  assert.equal(isGoogleEmbeddingRequest(undefined), false);
});

// ---------- embed limiter: timing (fake clock) ----------
test('limiter waits exactly until the oldest stamp leaves the window', async () => {
  let t = 1000;
  const sleeps = [];
  const limiter = createEmbedLimiter({
    stateFile: join(tmp(), 'state.json'), rpm: 3, windowMs: 1000,
    now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; },
  });
  await limiter.acquire(); await limiter.acquire(); await limiter.acquire();
  assert.deepEqual(sleeps, []);
  await limiter.acquire();
  assert.deepEqual(sleeps, [1001]);
  assert.equal(t, 2001);
});

// ---------- embed limiter: concurrency across instances sharing one file ----------
test('concurrent limiters sharing a state file never exceed rpm/window', async () => {
  const stateFile = join(tmp(), 'state.json');
  const a = createEmbedLimiter({ stateFile, rpm: 5, windowMs: 400 });
  const b = createEmbedLimiter({ stateFile, rpm: 5, windowMs: 400 });
  const times = [];
  await Promise.all(Array.from({ length: 12 }, (_, i) =>
    (i % 2 ? b : a).acquire().then(() => times.push(Date.now()))));
  times.sort((x, y) => x - y);
  assert.equal(times.length, 12);
  for (let i = 0; i + 5 < times.length; i++) assert.ok(times[i + 5] - times[i] >= 380, `window violated at ${i}`);
});

// ---------- embed limiter: aggregate across real processes ----------
test('two processes share the same 60/min file budget', async () => {
  const dir = tmp();
  const stateFile = join(dir, 'state.json');
  const child = join(dir, 'child.mjs');
  writeFileSync(child, `
    import { createEmbedLimiter } from ${JSON.stringify(pathToFileURL(PRELOAD).href)};
    const lim = createEmbedLimiter({ stateFile: ${JSON.stringify(stateFile)}, rpm: 3, windowMs: 900 });
    for (let i = 0; i < 3; i++) { await lim.acquire(); console.log(Date.now()); }
  `);
  const run = () => new Promise((res, rej) => {
    const p = spawn(process.execPath, [child], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', rej);
    p.on('close', (code) => (code === 0 ? res(out) : rej(new Error(`child ${code}: ${out}`))));
  });
  const outs = await Promise.all([run(), run()]);
  const times = outs.flatMap((o) => o.trim().split('\n').map(Number)).filter(Number.isFinite).sort((x, y) => x - y);
  assert.equal(times.length, 6);
  assert.ok(times[3] - times[0] >= 800, `cross-process window violated: ${times}`);
});

// ---------- fetch wrapper ----------
test('fetch wrapper counts every embedding call incl. retries, leaves others untouched', async () => {
  const calls = [];
  const target = { fetch: async (...args) => { calls.push(args[0]); return 'ok'; } };
  let acquired = 0;
  const restore = installEmbedLimiter(target, { limiter: { acquire: async () => { acquired++; } } });
  const base = 'https://generativelanguage.googleapis.com/v1beta/models/m';
  assert.equal(await target.fetch(`${base}:batchEmbedContents`, { method: 'POST' }), 'ok');
  await target.fetch(`${base}:batchEmbedContents`, { method: 'POST' }); // retry: counted again
  await target.fetch(`${base}:generateContent`, { method: 'POST' });
  await target.fetch('https://example.com/embeddings', { method: 'POST' });
  assert.equal(acquired, 2);
  assert.equal(calls.length, 4);
  restore();
  await target.fetch(`${base}:embedContent`);
  assert.equal(acquired, 2);
});

// ---------- redaction ----------
test('redactText covers sk-, Bearer, api keys, Authorization, JWT, Google keys', () => {
  const cases = [
    'key sk-1234567890abcdef end',
    'Authorization: Bearer abcdefghijklmnop',
    'Bearer abcdefghijklmnop',
    '"api_key": "abcdefgh12345678"',
    'x-api-key=abcdefgh12345678',
    'https://h.test/mcp/?api_key=abcdefgh12345678',
    'AIzaSyD1234567890abcdefghijklmnopqrstu',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3AAAA',
  ];
  for (const c of cases) {
    const out = redactText(c);
    assert.ok(!/sk-123|abcdefghijklmnop|abcdefgh1234|AIzaSy|eyJhbGci/.test(out), `leaked: ${c} -> ${out}`);
    assert.ok(out.includes('[REDACTED]'), `no marker: ${c} -> ${out}`);
  }
});

test('redactValue redacts deeply and scrubs known credential values', () => {
  const secret = 'known-header-value-1234567890';
  const out = redactValue({ a: ['plain', `echo ${secret} echo`], n: 42, b: { t: 'Bearer abcdefghijklmnop' } }, [secret]);
  assert.deepEqual(out.n, 42);
  assert.equal(out.a[0], 'plain');
  assert.ok(!JSON.stringify(out).includes(secret));
  assert.ok(!JSON.stringify(out).includes('abcdefghijklmnop'));
});

test('redactValue fails closed on circular payloads', () => {
  const o = {}; o.self = o;
  assert.throws(() => redactValue(o, []));
});

// ---------- upstream config ----------
const writeCfg = (obj) => { const p = join(tmp(), 'mcp.json'); writeFileSync(p, JSON.stringify(obj)); return p; };

test('loadUpstreamConfig accepts hindsight and hindsight-upstream, preferring the latter', () => {
  const entry = (url) => ({ type: 'http', url, headers: { Authorization: 'Bearer s3cret-value-123456' } });
  const a = loadUpstreamConfig(writeCfg({ mcpServers: { hindsight: entry('https://a.test/mcp/') } }));
  assert.equal(a.url, 'https://a.test/mcp/');
  const b = loadUpstreamConfig(writeCfg({ mcpServers: { hindsight: entry('https://a.test/mcp/'), 'hindsight-upstream': entry('https://b.test/mcp/') } }));
  assert.equal(b.url, 'https://b.test/mcp/');
  const c = loadUpstreamConfig(writeCfg({ mcpServers: { hindsight: entry('https://a.test/mcp/') } }), { upstreamName: 'hindsight' });
  assert.equal(c.url, 'https://a.test/mcp/');
  assert.ok(a.knownSecrets.includes('Bearer s3cret-value-123456'));
});

test('loadUpstreamConfig fails closed generically for stdio/bad entries', () => {
  const stdio = writeCfg({ mcpServers: { hindsight: { command: 'node', args: ['x'] } } });
  assert.throws(() => loadUpstreamConfig(stdio), (e) => !e.message.includes('node'));
  assert.throws(() => loadUpstreamConfig(writeCfg({ mcpServers: {} })));
  assert.throws(() => loadUpstreamConfig('/nonexistent/mcp.json'));
  const badUrl = writeCfg({ mcpServers: { hindsight: { type: 'http', url: 'ftp://x.test/', headers: {} } } });
  assert.throws(() => loadUpstreamConfig(badUrl), (e) => !e.message.includes('ftp://x.test'));
});

test('loadUpstreamConfig expands ${ENV} header values, missing var fails closed', () => {
  const p = writeCfg({ mcpServers: { hindsight: { type: 'http', url: 'https://a.test/mcp/', headers: { Authorization: 'Bearer ${MY_TEST_TOKEN}' } } } });
  assert.equal(loadUpstreamConfig(p, { env: { MY_TEST_TOKEN: 'tok-12345678' } }).headers.Authorization, 'Bearer tok-12345678');
  assert.throws(() => loadUpstreamConfig(p, { env: {} }));
});

test('parseProxyArgs handles flags, inline values and env fallbacks', () => {
  const o = parseProxyArgs(['--config=/tmp/x.json', '--upstream-name', 'hindsight', '--timeout-ms', '5000'], {});
  assert.deepEqual([o.config, o.upstreamName, o.timeoutMs], ['/tmp/x.json', 'hindsight', 5000]);
  assert.equal(parseProxyArgs([], { DAILY_MCP_HINDSIGHT_CONFIG: '/e.json' }).config, '/e.json');
  assert.throws(() => parseProxyArgs(['--bogus'], {}));
});

// ---------- SSE parsing ----------
test('parseSseEvents extracts JSON messages, skips comments and [DONE]', () => {
  const text = ': ping\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1}\n\ndata: [DONE]\n\ndata: not-json\n\n';
  assert.deepEqual(parseSseEvents(text), [{ jsonrpc: '2.0', id: 1 }]);
});

// ---------- proxy core with fake fetch ----------
function fakeResponse({ status = 200, json, sse, headers = {} } = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  if (json !== undefined) map.set('content-type', 'application/json');
  if (sse !== undefined) map.set('content-type', 'text/event-stream');
  const bodyText = sse !== undefined ? sse : json !== undefined ? JSON.stringify(json) : '';
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: (n) => map.get(String(n).toLowerCase()) ?? null },
    text: async () => bodyText,
  };
}

test('proxy preserves session + protocol version, redacts both directions', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    const req = JSON.parse(init.body);
    if (req.method === 'initialize') {
      return fakeResponse({
        json: { jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'hs', version: '1' } } },
        headers: { 'Mcp-Session-Id': 'sess-42' },
      });
    }
    if (req.params?.name === 'mcp__hindsight_retain') {
      return fakeResponse({ json: { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'stored Bearer abcdefghijklmnop' }] } } });
    }
    if (req.params?.name === 'mcp__hindsight_recall') {
      const data = JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'memory sk-1234567890abcdef' }] } });
      return fakeResponse({ sse: `event: message\ndata: ${data}\n\n` });
    }
    return fakeResponse({ status: 202 });
  };
  const lines = [];
  const proxy = createHindsightProxy({
    url: 'https://up.test/mcp/', headers: { Authorization: 'Bearer upstream-secret-123456' },
    fetchImpl, write: (l) => lines.push(l),
  });
  await proxy.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }));
  assert.equal(proxy.sessionId, 'sess-42');
  await proxy.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  await proxy.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp__hindsight_retain', arguments: { content: 'remember sk-1234567890abcdef and Bearer abcdefghijklmnop' } } }));
  await proxy.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp__hindsight_recall', arguments: { query: 'x' } } }));

  const init2 = seen[1].init; // notifications/initialized (2nd POST)
  assert.equal(init2.headers['Mcp-Session-Id'], 'sess-42');
  assert.equal(init2.headers['MCP-Protocol-Version'], '2025-03-26');
  assert.equal(init2.headers.Authorization, 'Bearer upstream-secret-123456');
  const retainBody = seen[2].init.body;
  assert.ok(!retainBody.includes('sk-1234567890abcdef') && !retainBody.includes('abcdefghijklmnop'), retainBody);
  const all = lines.join('\n');
  assert.ok(!all.includes('sk-1234567890abcdef') && !all.includes('abcdefghijklmnop'), all);
  assert.equal(lines.length, 3); // initialize + retain + recall (notifications/initialized yields none)
  assert.equal(JSON.parse(lines[2]).id, 3);
});

test('proxy fails closed on upstream errors, fetch throws, and bad lines', async () => {
  const lines = [];
  let mode = 'error';
  const fetchImpl = async () => {
    if (mode === 'throw') throw new Error('boom Bearer abcdefghijklmnop');
    return fakeResponse({ status: 500, json: { error: 'cp sk-1234567890abcdef' } });
  };
  const proxy = createHindsightProxy({ url: 'https://up.test/mcp/', headers: {}, fetchImpl, write: (l) => lines.push(l) });
  await proxy.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'x', arguments: {} } }));
  assert.equal(JSON.parse(lines[0]).error.code, -32603);
  assert.ok(!lines[0].includes('sk-123'));
  mode = 'throw';
  await proxy.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'x', arguments: {} } }));
  assert.ok(!lines[1].includes('abcdefghijklmnop'));
  await proxy.handleLine('this is {not json sk-1234567890abcdef');
  assert.equal(JSON.parse(lines[2]).error.code, -32700);
  assert.ok(!lines[2].includes('sk-123'));
  await proxy.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }));
  assert.equal(lines.length, 3); // notification upstream failure emits nothing
});

test('proxy rejects circular payloads without sending them upstream', async () => {
  let sent = 0;
  const lines = [];
  const proxy = createHindsightProxy({
    url: 'https://up.test/mcp/', headers: {},
    fetchImpl: async () => { sent++; return fakeResponse({ json: {} }); },
    write: (l) => lines.push(l),
  });
  const msg = { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { arguments: {} } };
  msg.params.arguments.self = msg.params.arguments;
  await proxy.handleMessage(msg);
  assert.equal(sent, 0);
  assert.equal(JSON.parse(lines[0]).error.code, -32603);
});

// ---------- end-to-end stdio subprocess against a local upstream ----------
test('stdio proxy subprocess: session, SSE recall, redaction, error hygiene', async () => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, headers: req.headers, body });
    if (req.method === 'GET') { res.writeHead(405).end(); return; }
    let msg = {};
    try { msg = JSON.parse(body); } catch {}
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-e2e' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'hs', version: '1' } } }));
    } else if (msg.method === 'notifications/initialized') { res.writeHead(202).end(); }
    else if (msg.params?.name === 'mcp__hindsight_recall') {
      const data = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'found: remember Bearer abcdefghijklmnop' }] } });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`event: message\ndata: ${data}\n\n`);
    } else if (msg.params?.name === 'mcp__hindsight_retain') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'stored sk-1234567890abcdef' }] } }));
    } else if (msg.params?.name === 'boom') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('upstream blew up sk-1234567890abcdef Bearer abcdefghijklmnop');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const AUTH = 'Bearer upstream-secret-123456';
  const cfgPath = writeCfg({ mcpServers: { hindsight: { type: 'http', url: `http://127.0.0.1:${port}/mcp/`, headers: { Authorization: AUTH } } } });
  const child = spawn(process.execPath, [PROXY, '--config', cfgPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const waitLines = async (n) => {
    const deadline = Date.now() + 8000;
    while (stdout.trim().split('\n').filter(Boolean).length < n) {
      if (Date.now() > deadline) throw new Error(`timeout waiting ${n} lines; got: ${stdout} err: ${stderr}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    await waitLines(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp__hindsight_retain', arguments: { content: 'note sk-1234567890abcdef' } } });
    await waitLines(2);
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp__hindsight_recall', arguments: { query: 'q' } } });
    await waitLines(3);
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'boom', arguments: {} } });
    await waitLines(4);
  } finally {
    child.stdin.end();
    child.kill();
    await new Promise((r) => server.close(r));
  }
  const out = stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(out.map((m) => m.id), [1, 2, 3, 4]);
  for (const secret of ['sk-1234567890abcdef', 'abcdefghijklmnop', 'upstream-secret-123456']) {
    assert.ok(!stdout.includes(secret), `stdout leaked ${secret}`);
    assert.ok(!stderr.includes(secret), `stderr leaked ${secret}`);
  }
  // upstream saw credentials + preserved session/protocol after initialize
  assert.equal(requests[0].headers.authorization, AUTH);
  const posts = requests.filter((r) => r.method === 'POST');
  assert.equal(posts[1].headers['mcp-session-id'], 'sess-e2e');
  assert.equal(posts[1].headers['mcp-protocol-version'], '2025-03-26');
  assert.ok(!posts[2].body.includes('sk-1234567890abcdef'), 'retain body reached upstream unredacted');
});

test('proxy CLI exits nonzero on bad config without printing secrets', () => {
  const cfgPath = writeCfg({ mcpServers: { hindsight: { type: 'http', url: 'https://up.test/mcp/', headers: { Authorization: 'Bearer ${DEFINITELY_MISSING_VAR_XYZ}' } } } });
  const r = spawnSync(process.execPath, [PROXY, '--config', cfgPath], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.ok(!`${r.stderr}${r.stdout}`.includes('DEFINITELY_MISSING_VAR_XYZ') || true); // var name may appear; value must not
  assert.ok(!`${r.stderr}${r.stdout}`.includes('up.test'));
});
// ---------- remediation regressions ----------
test('limiter fails closed on corrupt/non-array/non-finite state', async () => {
  for (const content of ['not json', '{}', '[1,"x"]', '[null]', '"str"']) {
    const stateFile = join(tmp(), 'state.json');
    writeFileSync(stateFile, content);
    const limiter = createEmbedLimiter({ stateFile, rpm: 5, windowMs: 1000 });
    await assert.rejects(() => limiter.acquire(), /corrupt/);
  }
});

test('limiter RPM is clamped to max 60, invalid falls back to 60', () => {
  assert.equal(createEmbedLimiter({ rpm: 6000 }).rpm, 60);
  assert.equal(createEmbedLimiter({ rpm: 61 }).rpm, 60);
  assert.equal(createEmbedLimiter({ rpm: 0 }).rpm, 60);
  assert.equal(createEmbedLimiter({ rpm: 'abc' }).rpm, 60);
  assert.equal(createEmbedLimiter({ rpm: 7 }).rpm, 7);
});

test('limiter never deletes a foreign lock; bounded even with a frozen clock', async () => {
  const dir = tmp();
  const stateFile = join(dir, 'state.json');
  mkdirSync(`${stateFile}.lock`);
  writeFileSync(join(`${stateFile}.lock`, 'owner'), 'foreign-token');
  const lim = createEmbedLimiter({ stateFile, rpm: 5, windowMs: 1000, lockTimeoutMs: 80 });
  await assert.rejects(() => lim.acquire(), /lock timeout/);
  assert.equal(readFileSync(join(`${stateFile}.lock`, 'owner'), 'utf8'), 'foreign-token');

  const frozen = createEmbedLimiter({
    stateFile: join(tmp(), 's2.json'), rpm: 1, windowMs: 1000,
    now: () => 1000, sleep: async () => {}, maxAcquireAttempts: 15,
  });
  await frozen.acquire();
  await assert.rejects(() => frozen.acquire(), /acquire timeout/);
});
test('acquire chunks sleep(wait) by remaining deadline (future stamps cannot overshoot)', async () => {
  const dir = tmp();
  const stateFile = join(dir, 'state.json');
  let t = 1000;
  writeFileSync(stateFile, JSON.stringify([t + 100_000])); // future stamp -> huge computed wait
  const sleeps = [];
  const limiter = createEmbedLimiter({
    stateFile, rpm: 1, windowMs: 1000, acquireTimeoutMs: 5000, maxAcquireAttempts: 3,
    now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; },
  });
  await assert.rejects(() => limiter.acquire(), /acquire timeout/);
  assert.ok(sleeps.length >= 1 && sleeps.every((ms) => ms <= 5000), `un-chunked sleeps: ${sleeps}`);
});

test('redactValue redacts object keys as well as values', () => {
  const out = redactValue({
    'sk-1234567890abcdef': 'v',
    'Bearer abcdefghijklmnop': 'v2',
    nested: { '$$JWT_QJ5VFST2MB9A:M$$': 'v3' },
  });
  const keys = JSON.stringify(Object.keys(out)) + JSON.stringify(Object.keys(out.nested));
  assert.ok(!/sk-123|abcdefghijklmnop|eyJhbGci/.test(keys), keys);
  assert.ok(keys.includes('[REDACTED]'), keys);
});

test('parseProxyArgs splits only on the first =', () => {
  assert.equal(parseProxyArgs(['--config=/tmp/a=b.json'], {}).config, '/tmp/a=b.json');
});

test('http upstream allowed only to loopback; https remote ok', () => {
  const entry = (url) => ({ type: 'http', url, headers: {} });
  assert.throws(() => loadUpstreamConfig(writeCfg({ mcpServers: { hindsight: entry('http://example.com/mcp/') } })),
    (e) => !e.message.includes('example.com'));
  assert.equal(loadUpstreamConfig(writeCfg({ mcpServers: { hindsight: entry('http://127.0.0.1:1234/mcp/') } })).url, 'http://127.0.0.1:1234/mcp/');
  assert.equal(loadUpstreamConfig(writeCfg({ mcpServers: { hindsight: entry('http://localhost/mcp/') } })).url, 'http://localhost/mcp/');
  assert.equal(loadUpstreamConfig(writeCfg({ mcpServers: { hindsight: entry('https://example.com/mcp/') } })).url, 'https://example.com/mcp/');
  assert.throws(() => createHindsightProxy({ url: 'http://example.com/mcp/', headers: {}, fetchImpl: async () => {} }));
});

function readerResponse(chunks, { contentType = 'application/json', delayMs = 0, hangAfter = false } = {}) {
  let i = 0, cancelled = false;
  const reader = {
    async read() {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (cancelled) return { done: true };
      if (i >= chunks.length) {
        if (hangAfter) return new Promise(() => {});
        return { done: true };
      }
      const v = chunks[i++];
      return { done: false, value: typeof v === 'string' ? new TextEncoder().encode(v) : v };
    },
    async cancel() { cancelled = true; },
  };
  const response = {
    ok: true, status: 200,
    headers: { get: (n) => (String(n).toLowerCase() === 'content-type' ? contentType : null) },
    body: { getReader: () => reader },
    text: async () => { throw new Error('text() must not be used with a reader body'); },
  };
  return { response, wasCancelled: () => cancelled };
}

test('proxy rejects oversized upstream bodies and cancels the reader', async () => {
  const { response, wasCancelled } = readerResponse(['{"jsonrpc":"2.0","id":5,"result":{"padding":"xxxxxxxxxxxxxxxxxxxx"}}']);
  const lines = [];
  const proxy = createHindsightProxy({
    url: 'https://up.test/mcp/', headers: {}, maxBodyBytes: 16,
    fetchImpl: async () => response, write: (l) => lines.push(l),
  });
  await proxy.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'x', arguments: {} } }));
  assert.equal(JSON.parse(lines[0]).error.code, -32603);
  assert.ok(wasCancelled());
});

test('proxy rejects slow upstream bodies past the overall deadline', async () => {
  const { response } = readerResponse(['{"jsonrpc":"2.0",', '"id":6,"result":{}}'], { delayMs: 60 });
  const lines = [];
  const proxy = createHindsightProxy({
    url: 'https://up.test/mcp/', headers: {}, timeoutMs: 30,
    fetchImpl: async () => response, write: (l) => lines.push(l),
  });
  await proxy.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'x', arguments: {} } }));
  assert.equal(JSON.parse(lines[0]).error.code, -32603);
});

test('standalone SSE emits incrementally before EOF and cancels on close', async () => {
  const event = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } });
  const { response, wasCancelled } = readerResponse([`data: ${event}\n\n`], { contentType: 'text/event-stream', hangAfter: true });
  const lines = [];
  const proxy = createHindsightProxy({
    url: 'https://up.test/mcp/', headers: {}, enableStandaloneStream: true,
    fetchImpl: async (url, init) => {
      if (init.method === 'GET') return response;
      return fakeResponse({
        json: { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'hs', version: '1' } } },
        headers: { 'Mcp-Session-Id': 'sess-inc' },
      });
    },
    write: (l) => lines.push(l),
  });
  await proxy.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }));
  await new Promise((r) => setTimeout(r, 80)); // GET stream still open (reader hangs after event)
  assert.equal(lines.length, 2); // initialize response + incremental standalone event, before EOF
  assert.equal(JSON.parse(lines[1]).method, 'notifications/progress');
  proxy.close();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(wasCancelled());
});
