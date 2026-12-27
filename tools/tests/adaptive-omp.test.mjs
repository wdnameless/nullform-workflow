import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { prepareOmpRuntime } from '../installation/omp-runtime.mjs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../../bin/nullform.mjs', import.meta.url));

test('standalone OMP runtime loads role configuration without the source tree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'omp-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, content] of prepareOmpRuntime(root)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  writeFileSync(join(root, '.nullform.json'), JSON.stringify({ agents: { roles: { fixer: 'local/code' } } }));
  const file = join(root, 'extensions', 'nullform-adaptive', 'workflow', 'config.mjs');
  const { loadEffectiveConfig } = await import(pathToFileURL(file).href);
  assert.equal(loadEffectiveConfig({ cwd: root, userHome: root }).config.agents.roles.fixer, 'local/code');
});

function isolatedOmp(t, baseUrl = 'https://offline.invalid/v1') {
  const root = mkdtempSync(join(tmpdir(), 'adaptive-omp-'));
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 8, retryDelay: 100 }));
  const agentDir = join(root, 'agent');
  mkdirSync(agentDir);
  const env = { HOME: root, USERPROFILE: root, OMP_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_DIR: agentDir };
  for (const k of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  const installed = spawnSync('omp', ['--version'], { cwd: root, env, timeout: 5000 });
  if (installed.error?.code === 'ENOENT') {
    t.skip('OMP executable unavailable');
    return null;
  }
  const provider = { baseUrl, api: 'openai-completions', apiKey: 'offline-only', models: [
    { id: 'local', name: 'Local', reasoning: false, input: ['text'], supportsTools: true, contextWindow: 65536, maxTokens: 4096 },
  ] };
  writeFileSync(join(agentDir, 'models.yml'), JSON.stringify({ providers: { offline: provider } }));
  return { root, agentDir, env };
}

test('OMP RPC loads the adaptive extension and narrows the active tools before inference', t => {
  const box = isolatedOmp(t);
  if (!box) return;
  const { root, env } = box;
  const result = spawnSync(process.execPath, [cli, 'runtime', '--metrics', '--model', 'offline/local', '--profile', 'autonomous', '--',
    '--mode', 'rpc', '--no-ui', '--offline', '--no-extensions', '--no-session'], {
    input: '{"id":"initial","type":"get_state"}\n', cwd: root, env, encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(result.status, 0, String(result.error ?? result.stderr));
  const response = result.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)).find(frame => frame.id === 'initial');
  assert.equal(response?.success, true, result.stderr);
  assert.equal(response.data.messageCount, 0);
  const tools = response.data.dumpTools.map(tool => tool.name);
  assert.ok(tools.includes('read') && tools.includes('nullform_context'), `${tools} ${result.stderr}`);
  assert.ok(!tools.includes('task') && !tools.includes('eval'), String(tools));
});

test('plain OMP finds the installed extension, runs the impacted test and reports a regression and recovery', async t => {
  let requests = 0;
  let expression = 'a-b';
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const first = !body.messages.some(m => m.role === 'tool');
    const write = { i: 'Update addition', path: 'add.mjs', content: `export const add=(a,b)=>${expression};\n` };
    const delta = first ? { role: 'assistant', tool_calls: [{ index: 0, id: 'apply', type: 'function',
      function: { name: 'write', arguments: JSON.stringify(write) } }] } : { role: 'assistant', content: 'Finished.' };
    const chunk = { id: `step-${++requests}`, object: 'chat.completion.chunk', created: 1, model: body.model };
    const packets = [
      { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] },
      { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }] },
      { ...chunk, choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } },
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(packets.map(p => `data: ${JSON.stringify(p)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const box = isolatedOmp(t, `http://127.0.0.1:${server.address().port}/v1`);
  if (!box) return;
  const { root, agentDir, env } = box;
  const cwd = join(root, 'code');
  mkdirSync(cwd);
  for (const [file, text] of prepareOmpRuntime(agentDir)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  mkdirSync(join(agentDir, 'nullform'));
  writeFileSync(join(agentDir, 'nullform', 'trusted-projects.json'), JSON.stringify([cwd]));
  writeFileSync(join(cwd, 'add.test.mjs'), `import test from 'node:test';import assert from 'node:assert/strict';import {add} from './add.mjs';test('addition',()=>assert.equal(add(3,2),5));`);
  const edit = async () => {
    const run = promisify(execFile)('omp', [
      '--model', 'offline/local', '--offline', '--no-session', '--no-lsp', '-p', 'Update addition',
    ], { cwd, env, timeout: 15000, windowsHide: true });
    run.child.stdin.end();
    const { stdout, stderr } = await run;
    assert.match(readFileSync(join(cwd, 'add.mjs'), 'utf8'), /export const add/);
    return stdout + stderr;
  };
  assert.match(await edit(), /Nullform FAIL/);
  expression = 'a+b';
  assert.match(await edit(), /FAIL → PASS/);
  assert.equal(requests, 4);
});
