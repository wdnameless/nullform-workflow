import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installHarness } from '../install-harness.mjs';
import { prepareOmpRuntime } from '../installation/omp-runtime.mjs';
import { createAutomaticChecks } from '../workflow/automatic-checks.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'nullform-auto-'));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 5 }));
  const cwd = join(root, 'project');
  const home = join(root, 'agent');
  const data = join(home, 'nullform');
  for (const dir of [cwd, data]) mkdirSync(dir, { recursive: true });
  const trust = paths => writeFileSync(join(data, 'trusted-projects.json'), JSON.stringify(paths));
  const sentinel = join(cwd, 'executed');
  writeFileSync(join(cwd, 'add.mjs'), 'export const add = (a,b) => a-b;');
  writeFileSync(join(cwd, 'add.test.mjs'), `import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import {add} from './add.mjs';test('sum',()=>{fs.appendFileSync('executed','x');assert.equal(add(3,2),5)})`);
  const ctx = { cwd, model: { provider: 'local', id: 'm' } };
  const run = createAutomaticChecks(data);
  const change = () => run.observe({ toolName: 'edit', details: { perFileResults: [{ path: join(cwd, 'add.mjs') }] }, isError: false }, ctx);
  const finish = () => run.finish(ctx, { profile: 'guided', durationMs: 120, savedBytes: 25 });
  return { root, home, cwd, ctx, data, trust, run, change, finish, sentinel };
}

test('only exact opted-in projects execute checks, never a project-local trust claim', async t => {
  const { cwd, root, change, trust, finish, sentinel } = fixture(t);
  writeFileSync(join(cwd, 'trusted-projects.json'), JSON.stringify([cwd]));
  for (const roots of [[], [root], ['.']]) {
    trust(roots);
    change();
    const result = await finish();
    assert.equal(result.status, 'unverified');
    assert.equal(existsSync(sentinel), false);
  }
  assert.equal(await finish(), null);
});

test('a symlink in the trust list cannot authorize the target project', async t => {
  const { root, cwd, trust, change, finish, sentinel } = fixture(t);
  const alias = join(root, 'redirect');
  symlinkSync(cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  trust([alias]);
  change();
  assert.equal((await finish()).status, 'unverified');
  assert.equal(existsSync(sentinel), false);
});

test('real failed and repaired code is detected, persisted and reported without inference', async t => {
  const { cwd, data, trust, change, finish, sentinel } = fixture(t);
  trust([cwd]);
  change();
  change();
  const red = await finish();
  assert.equal(red.status, 'fail');
  assert.match(red.message, /FAIL/);
  assert.equal(readFileSync(sentinel, 'utf8'), 'x');
  writeFileSync(join(cwd, 'add.mjs'), 'export const add = (a,b) => a+b;');
  change();
  const green = await finish();
  assert.equal(green.status, 'pass');
  assert.equal(green.trend, 'recovered');
  assert.equal(green.tested, 1);
  assert.equal(readFileSync(sentinel, 'utf8'), 'xx');
  assert.ok(readdirSync(data).includes('outcomes'));
});

test('changing the test itself cannot count as repairing the code', async t => {
  const { cwd, change, finish, trust } = fixture(t);
  trust([cwd]);
  change();
  assert.equal((await finish()).status, 'fail');
  writeFileSync(join(cwd, 'add.test.mjs'), `import test from 'node:test';test('different check',()=>{});`);
  change();
  const next = await finish();
  assert.notEqual(next.trend, 'recovered');
  assert.doesNotMatch(next.message, /FAIL → PASS/);
});

test('outside trust, only an observed test after the last edit counts, not arbitrary shell success', async t => {
  const { run, ctx, change, finish, sentinel } = fixture(t);
  const check = command => run.observe({ toolName: 'bash', isError: false, input: { command }, details: {},
    content: [{ type: 'text', text: 'ℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ skipped 0' }] }, ctx);
  change();
  check('node --test add.test.mjs');
  change();
  check('echo node --test');
  assert.equal((await finish()).status, 'unverified');
  change();
  check('node --test add.test.mjs');
  const result = await finish();
  assert.equal(result.source, 'observed');
  assert.equal(result.tested, 2);
  assert.equal(existsSync(sentinel), false);
});

test('shell and AST evidence is tracked, omitted changes prevent a global pass', async t => {
  const { cwd, run, ctx, trust, finish } = fixture(t);
  trust([cwd]);
  run.observe({ toolName: 'ast_edit', details: { applied: true, files: ['add.mjs'] } }, ctx);
  assert.equal((await finish()).status, 'fail');
  writeFileSync(join(cwd, 'add.mjs'), 'export const add = (a,b) => a+b;');
  run.observe({ toolName: 'bash', details: { changes: [{ args: { path: 'add.mjs' } }], changesOmitted: 1 } }, ctx);
  assert.equal((await finish()).status, 'partial');
});

test('fresh OMP deployment installs loadable extension, dry-run writes nothing, no human file overwrite', async t => {
  const { root, home } = fixture(t);
  const options = { root: join(root, 'live'), userHome: root, hostHome: home, harness: 'omp' };
  const entry = join(home, 'extensions', 'nullform-adaptive', 'index.js');
  installHarness({ ...options, dryRun: true });
  assert.ok(!existsSync(entry));
  const plan = installHarness(options);
  assert.equal(typeof (await import(pathToFileURL(entry))).default, 'function');
  writeFileSync(entry, 'human version');
  assert.throws(() => prepareOmpRuntime(home, plan.managedFiles), /modified|owned|collision/i);
  assert.equal(readFileSync(entry, 'utf8'), 'human version');
  assert.ok(!existsSync(join(home, 'nullform', 'trusted-projects.json')));
});

test('installer refuses extension directory redirects before copying code', t => {
  const { root, home } = fixture(t);
  const path = join(home, 'extensions', 'nullform-adaptive');
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(root, path, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => prepareOmpRuntime(home, {}), /link|escape|unsafe/i);
  assert.ok(!existsSync(join(root, 'index.js')));
});
