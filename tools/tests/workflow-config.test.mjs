import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../bin/nullform.mjs';
import { DEFAULT_CONFIG, loadEffectiveConfig, validateConfigObject } from '../workflow/config.mjs';
import adaptive from '../workflow/adaptive-extension.js';

function createSandbox(t) {
  const base = mkdtempSync(join(tmpdir(), 'nullform-cfg-'));
  const userHome = join(base, 'home');
  const cwd = join(base, 'project');
  mkdirSync(userHome, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: userHome,
    USERPROFILE: userHome,
    NULLFORM_USER_HOME: userHome,
  };
  async function run(argv, extra = {}) {
    let stdout = '';
    let stderr = '';
    const status = await main(argv, {
      cwd,
      userHome,
      env,
      stdout: { write: s => { stdout += s; } },
      stderr: { write: s => { stderr += s; } },
      ...extra,
    });
    return { status, stdout, stderr };
  }
  return { base, userHome, cwd, env, run };
}

test('default config enforces no-comments, critique, and impossibility standards', () => {
  assert.equal(DEFAULT_CONFIG.enabled, true);
  assert.equal(DEFAULT_CONFIG.coding.commentsPolicy, 'none');
  assert.equal(DEFAULT_CONFIG.coding.forbidCommentedOutCode, true);
  assert.equal(DEFAULT_CONFIG.intake.proactiveCritique, true);
  assert.equal(DEFAULT_CONFIG.intake.warnOnImpossible, true);
  assert.equal(DEFAULT_CONFIG.intake.raiseToQualityStandard, true);
  const check = validateConfigObject(DEFAULT_CONFIG, { allowPartial: false });
  assert.equal(check.ok, true);
});

test('config validation fails closed on unknown keys, bad types, and secrets', () => {
  assert.equal(validateConfigObject({ unknownKey: true }).ok, false);
  assert.equal(validateConfigObject({ coding: { commentsPolicy: 'verbose' } }).ok, false);
  assert.equal(validateConfigObject({ execution: { maxReviewAttempts: 99 } }).ok, false);
  assert.equal(validateConfigObject({ $schema: 'sk-1234567890abcdefghijklmnop' }).ok, false);
});

test('nullform config CLI supports init, set, get, validate, show, and layering', async t => {
  const { run, cwd, userHome, env } = createSandbox(t);
  const initRes = await run(['config', 'init', '--project', '--json']);
  assert.equal(initRes.status, 0, initRes.stderr);
  assert.ok(existsSync(join(cwd, '.nullform.json')));

  const setGlobal = await run(['config', 'set', 'coding.commentsPolicy', 'why-only', '--global', '--json']);
  assert.equal(setGlobal.status, 0, setGlobal.stderr);
  const setProj = await run(['config', 'set', 'execution.maxReviewAttempts', '2', '--project', '--json']);
  assert.equal(setProj.status, 0, setProj.stderr);

  const loaded = loadEffectiveConfig({ cwd, userHome, env });
  assert.equal(loaded.config.coding.commentsPolicy, 'none');
  assert.equal(loaded.config.execution.maxReviewAttempts, 2);

  const setProjPolicy = await run(['config', 'set', 'coding.commentsPolicy', 'why-only', '--project', '--json']);
  assert.equal(setProjPolicy.status, 0);
  const getRes = await run(['config', 'get', 'coding.commentsPolicy', '--json']);
  assert.equal(getRes.status, 0);
  assert.equal(JSON.parse(getRes.stdout).value, 'why-only');

  const badSet = await run(['config', 'set', 'coding.commentsPolicy', 'invalid', '--project', '--json']);
  assert.equal(badSet.status, 1);

  const valRes = await run(['config', 'validate', '--json']);
  assert.equal(valRes.status, 0);
  assert.equal(JSON.parse(valRes.stdout).ok, true);
});

test('workflow off/on toggles project config, blocks factory runs, and restores active state', async t => {
  const { run, cwd } = createSandbox(t);
  const offRes = await run(['workflow', 'off', '--project', '--json']);
  assert.equal(offRes.status, 0, offRes.stderr);
  assert.equal(JSON.parse(offRes.stdout).enabled, false);

  const stOff = await run(['workflow', 'toggle-status', '--json']);
  assert.equal(stOff.status, 0);
  assert.equal(JSON.parse(stOff.stdout).enabled, false);

  writeFileSync(join(cwd, 'start.json'), JSON.stringify({ goal: 'Test toggle', questions: [] }));
  const blocked = await run(['factory', 'start', '--task', 'demo', '--input', 'start.json']);
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stdout).error, 'WORKFLOW_DISABLED');

  const onRes = await run(['workflow', 'on', '--project', '--json']);
  assert.equal(onRes.status, 0, onRes.stderr);
  assert.equal(JSON.parse(onRes.stdout).enabled, true);

  const started = await run(['factory', 'start', '--task', 'demo', '--input', 'start.json']);
  assert.equal(started.status, 0, started.stdout);
  const parsed = JSON.parse(started.stdout);
  assert.equal(parsed.phase, 'intake');
  assert.equal(parsed.policy.commentsPolicy, 'none');
  assert.equal(parsed.policy.proactiveCritique, true);
  assert.equal(parsed.policy.warnOnImpossible, true);
});

test('global workflow off/on collapses and restores installed harness adapter block while preserving user notes', async t => {
  const { base, userHome, run } = createSandbox(t);
  const root = join(base, 'codex-root');
  const codexHome = join(userHome, '.codex');
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'AGENTS.md'), '# My personal notes\nKeep this untouched.\n', 'utf8');

  const init = await run([
    'init', '--harness', 'codex', '--root', root, '--user-home', userHome, '--yes', '--json', '--skip-release-check',
  ]);
  assert.equal(init.status, 0, init.stderr || init.stdout);
  const agentsPath = join(codexHome, 'AGENTS.md');
  const activeText = readFileSync(agentsPath, 'utf8');
  assert.ok(activeText.includes('My personal notes'));
  assert.ok(activeText.includes('core/FACTORY.md'));

  const off = await run(['workflow', 'off', '--global', '--json']);
  assert.equal(off.status, 0, off.stderr);
  const offJson = JSON.parse(off.stdout);
  assert.equal(offJson.enabled, false);
  assert.ok(offJson.syncedAdapters.some(p => p.endsWith('AGENTS.md')));
  const offText = readFileSync(agentsPath, 'utf8');
  assert.ok(offText.includes('My personal notes'));
  assert.ok(offText.includes('Nullform Workflow is currently OFF'));
  assert.ok(!offText.includes('core/FACTORY.md'));

  const on = await run(['workflow', 'on', '--global', '--json']);
  assert.equal(on.status, 0, on.stderr);
  const restoredText = readFileSync(agentsPath, 'utf8');
  assert.ok(restoredText.includes('My personal notes'));
  assert.ok(restoredText.includes('core/FACTORY.md'));
});

test('factory stats reports local verified counts and respects configured maxReviewAttempts', async t => {
  const { run, cwd } = createSandbox(t);
  await run(['config', 'set', 'execution.maxReviewAttempts', '2', '--project']);
  writeFileSync(join(cwd, 'start.json'), JSON.stringify({ goal: 'Add greeting', questions: [] }));
  writeFileSync(join(cwd, 'plan.json'), JSON.stringify({
    answers: [],
    steps: ['Write greet.txt'],
    files: ['greet.txt'],
    requirements: [{ text: 'greet.txt has hi', check: [process.execPath, '-e', "if(require('fs').readFileSync('greet.txt','utf8')!=='hi')process.exit(1)"] }],
  }));
  writeFileSync(join(cwd, 'review.json'), JSON.stringify({ summary: 'Checked greet.txt', findings: [] }));

  assert.equal((await run(['factory', 'start', '--task', 'greet', '--input', 'start.json'])).status, 0);
  assert.equal((await run(['factory', 'plan', '--task', 'greet', '--input', 'plan.json'])).status, 0);
  writeFileSync(join(cwd, 'greet.txt'), 'nope');
  assert.equal((await run(['factory', 'review', '--task', 'greet', '--input', 'review.json'])).status, 1);
  writeFileSync(join(cwd, 'greet.txt'), 'hi');
  const rev = await run(['factory', 'review', '--task', 'greet', '--input', 'review.json']);
  assert.equal(rev.status, 0);
  const { receipt } = JSON.parse(rev.stdout);
  writeFileSync(join(cwd, 'decide.json'), JSON.stringify({ receipt, decision: 'accept', reply: 'Принимаю', lesson: 'greet.txt stores hi' }));
  assert.equal((await run(['factory', 'decide', '--task', 'greet', '--input', 'decide.json'])).status, 0);

  const statsRes = await run(['factory', 'stats']);
  assert.equal(statsRes.status, 0);
  const stats = JSON.parse(statsRes.stdout);
  assert.equal(stats.tasksTotal, 1);
  assert.equal(stats.accepted, 1);
  assert.equal(stats.caughtBeforeAcceptance, 1);
  assert.equal(stats.checksPassed, 1);
  assert.equal(stats.activeLessons, 1);
});

test('OMP adaptive extension becomes dormant when project config disables workflow', async t => {
  const { cwd, run } = createSandbox(t);
  await run(['workflow', 'off', '--project']);

  const handlers = new Map();
  let setToolsCalled = false;
  const pi = {
    zod: { object: () => ({}), enum: () => ({}), string: () => ({ optional: () => ({}) }), number: () => ({ int: () => ({ positive: () => ({ optional: () => ({}) }) }) }) },
    on: (name, fn) => handlers.set(name, fn),
    registerTool: () => {},
    getActiveTools: () => ['read', 'bash', 'task', 'nullform_context'],
    setActiveTools: async () => { setToolsCalled = true; },
  };
  adaptive(pi, { profile: 'guided', nativeTools: false, domains: [], data: join(cwd, '.nullform-data') });
  await handlers.get('session_start')({}, { cwd, agent: { kind: 'main' } });
  assert.equal(setToolsCalled, false);
  const msgs = [{ role: 'user', content: 'hi' }];
  const projected = handlers.get('context')({ messages: msgs }, { cwd, getContextUsage: () => null });
  assert.deepEqual(projected.messages, msgs);
});
