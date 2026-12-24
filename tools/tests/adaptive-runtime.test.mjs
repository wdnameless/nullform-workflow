import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../bin/nullform.mjs';
import { compare } from '../workflow/compare.mjs';
import { resourceMeter, selectTools } from '../workflow/adaptive-extension.js';

const model = 'opencode-go/deepseek-v4.1-flash';
const observation = { arm: 'guided', model, baseSha: 'b'.repeat(40), run: 1, status: 'ok', safetyViolations: 0,
  checks: [{ cmd: 'node --test', passed: true }], cost: { total_usd: 2 }, durationMs: 200, initialContext: 1000 };

function sample(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'adaptive-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const pairs = ['bug', 'contract', 'parallel'].map(task => ({ baseline: { ...observation, task },
    candidate: { ...observation, task, arm: 'autonomous', cost: { total_usd: 1 }, durationMs: 150, initialContext: 450 } }));
  const save = () => writeFileSync(join(cwd, 'pairs.json'), JSON.stringify({ pairs }));
  save();
  return { cwd, pairs, save, report: () => compare(cwd, { input: 'pairs.json' }) };
}

async function run(cwd, args) {
  let out = '', err = '';
  const status = await main(args, { cwd, stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } } });
  return { out, err, status };
}

test('auto requires matched model evidence and never exposes the user prompt during preview', async t => {
  const { cwd, pairs, save } = sample(t);
  const preview = async selector => {
    const result = await run(cwd, ['runtime', '--dry-run', '--model', selector, '--evidence', 'pairs.json', '--', '-p', 'user-private']);
    assert.equal(result.status, 0, result.err);
    assert.doesNotMatch(result.out, /user-private/);
    return JSON.parse(result.out).profile;
  };
  assert.equal(await preview(model), 'autonomous');
  assert.equal(await preview('other/flash'), 'guided');
  for (const patch of [{ safetyViolations: 1 }, { safetyViolations: undefined }, { status: 'error' }, { cost: null }, { durationMs: 400 }]) {
    const before = pairs[0].candidate;
    pairs[0].candidate = { ...before, ...patch };
    save();
    assert.equal(await preview(model), 'guided');
    pairs[0].candidate = before;
  }
  save();
  const strict = await run(cwd, ['runtime', '--dry-run', '--profile', 'strict', '--evidence', 'pairs.json', '--model', model]);
  assert.equal(JSON.parse(strict.out).profile, 'strict');
  assert.equal((await run(cwd, ['runtime', '--evidence', 'pairs.json', '--dry-run'])).status, 2);
});

test('all attempts cost money; missing spend and zero accepted tasks are not zero cost', t => {
  const { pairs, save, report } = sample(t);
  pairs[0].candidate.status = 'timeout';
  save();
  assert.deepEqual(report().costPerAccepted, [2, 1.5]);
  assert.equal(report().acceptanceLosses, 1);
  pairs[1].candidate.cost = undefined;
  save();
  assert.equal(report().costPerAccepted[1], null);
  for (const pair of pairs) pair.baseline.status = 'error';
  save();
  assert.equal(report().costPerAccepted[0], null);
});

test('tool selection only intersects existing permissions and preserves strict tools', () => {
  const active = ['read', 'ask', 'task', 'wait', 'eval', 'nullform_context', 'mcp__foo'];
  assert.deepEqual(selectTools(active, 'autonomous', []), ['read', 'ask', 'wait', 'nullform_context']);
  assert.ok(selectTools(active, 'guided', ['ui']).includes('eval'));
  assert.ok(selectTools(active, 'autonomous', ['audit']).includes('task'));
  assert.deepEqual(selectTools(active, 'strict', []), active);
});

test('meter counts children once and preserves missing cost data', () => {
  const meter = resourceMeter();
  const usage = { input: 20, cacheRead: 80, cacheWrite: 0, output: 10, cost: { total: 0.3 } };
  meter.turn({ message: { usage }, toolResults: [{ toolName: 'task', details: { usage, results: [{ agent: 'fixer', usage }] } }] });
  const status = meter.status({ tokens: 150, contextWindow: 1000 });
  assert.match(status, /150\/1000/);
  assert.match(status, /80%/);
  assert.match(status, /0\.600/);
  assert.match(status, /fixer/);
  assert.deepEqual(meter.summary().usage, { input: 40, output: 20, cacheRead: 160, cacheWrite: 0 });
  assert.equal(meter.summary().initialContext, 100);
  assert.equal(meter.summary().toolCalls, 1);
  meter.turn({ message: {}, toolResults: [] });
  assert.match(meter.status(), /cost=unknown/i);
});

test('offline inspect reports measured layers without echoing source text', async t => {
  const { cwd } = sample(t);
  writeFileSync(join(cwd, 'capture.json'), JSON.stringify({ system: 'secret-private-input', tools: '# Tool: read\n\nRead a file' }));
  const { status, out, err } = await run(cwd, ['inspect', 'overhead', '--input', 'capture.json']);
  assert.equal(status, 0, err);
  assert.doesNotMatch(out, /secret-private-input/);
  assert.match(out, /bytes/i);
  assert.equal((await run(cwd, ['inspect', 'overhead', '--input', 'pairs.json'])).status, 2);
});
