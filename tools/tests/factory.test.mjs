import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../bin/nullform.mjs';

const start = { goal: 'Export report', questions: ['Which format?'] };
const plan = { answers: ['CSV'], steps: ['Implement CSV'], files: ['report.csv'], requirements: [{ text: 'Export CSV', check: [process.execPath, '-e', `if(require('fs').readFileSync('report.csv','utf8')!=='a,b') process.exit(1)`] }] };
const review = { summary: 'CSV header verified', findings: [] };
const accept = receipt => ({ receipt, decision: 'accept', reply: 'Принимаю', lesson: 'Export uses CSV by default' });
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'factory-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const write = (name, value) => writeFileSync(join(cwd, name), value);
  async function run(action, input, task = 'export') {
    const args = ['factory', action, '--task', task];
    if (input) { write('request.json', JSON.stringify(input)); args.push('--input', 'request.json'); }
    let out = '';
    const status = await main(args, { cwd, stdout: { write: v => { out += v; } } });
    return { ...JSON.parse(out), status };
  }
  return { run, cwd, write };
}

test('factory review gates acceptance on the real npm script exit code', async t => {
  const { run, write } = fixture(t);
  write('package.json', JSON.stringify({ private: true, scripts: { verify: 'node verify.cjs' } }));
  write('verify.cjs', `process.exitCode = require('fs').readFileSync('report.csv', 'utf8') === 'a,b' ? 0 : 1`);
  await run('start', start);
  const contract = { ...plan, files: ['report.csv', 'verify.cjs', 'package.json'],
    requirements: [{ text: 'Export CSV', check: ['npm', 'run', 'verify'] }] };
  assert.equal((await run('plan', contract)).phase, 'implement');
  write('report.csv', 'wrong');
  assert.equal((await run('review', review)).error, 'ECHECKFAILED');
  write('report.csv', 'a,b');
  assert.equal((await run('review', review)).phase, 'acceptance');
});

test('intake and review block unfinished work, stale approvals and duplicate decisions; only approved lessons recur', async t => {
  const { run, write } = fixture(t);
  assert.equal((await run('start', start)).phase, 'intake');
  assert.notEqual((await run('plan', { ...plan, answers: [] })).status, 0);
  assert.notEqual((await run('plan', { ...plan, files: ['../escape'] })).status, 0);
  assert.equal((await run('plan', plan)).phase, 'implement');
  assert.notEqual((await run('decide', accept('no'))).status, 0);
  write('report.csv', 'wrong');
  assert.notEqual((await run('review', review)).status, 0);
  write('report.csv', 'a,b');
  const blocked = await run('review', { ...review, findings: ['missing header'] });
  assert.notEqual(blocked.status, 0);
  const first = await run('review', review);
  assert.equal(first.phase, 'acceptance');
  assert.notEqual((await run('decide', accept('wrong'))).status, 0);
  assert.notEqual((await run('decide', { ...accept(first.receipt), reply: 'нет' })).status, 0);
  write('report.csv', 'changed');
  assert.notEqual((await run('decide', accept(first.receipt))).status, 0);
  assert.deepEqual((await run('start', start, 'more')).lessons, []);
  write('report.csv', 'a,b');
  const second = await run('review', review);
  assert.equal(second.phase, 'acceptance');
  assert.notEqual(first.receipt, second.receipt);
  assert.notEqual((await run('decide', accept(first.receipt))).status, 0);
  assert.equal((await run('decide', accept(second.receipt))).phase, 'accepted');
  assert.notEqual((await run('decide', accept(second.receipt))).status, 0);
  const { lessons } = await run('start', start, 'next');
  assert.deepEqual(lessons.map(l => l.lesson), [accept('').lesson]);
  write('report.csv', 'changed');
  assert.deepEqual((await run('start', start, 'later')).lessons, []);
});

test('starting in a redirected state directory fails closed without writing outside the project', async t => {
  const { run, cwd } = fixture(t);
  const target = join(cwd, 'redirection');
  mkdirSync(target);
  symlinkSync(target, join(cwd, '.workflow'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.notEqual((await run('start', start)).status, 0);
  assert.throws(() => readFileSync(join(target, 'factory/export.json')), { code: 'ENOENT' });
});

test('revision reopens implementation, invalidates receipt and cannot train', async t => {
  const { run, write } = fixture(t);
  await run('start', start);
  await run('plan', plan);
  write('report.csv', 'a,b');
  const { receipt } = await run('review', review);
  assert.equal((await run('decide', { receipt, decision: 'revise', reply: 'Change quoting' })).phase, 'implement');
  assert.equal((await run('status')).feedback, 'Change quoting');
  assert.notEqual((await run('decide', accept(receipt))).status, 0);
  assert.deepEqual((await run('start', start, 'other')).lessons, []);
});

test('blocking checks cannot alter product or escalate forever; paths are confined', async t => {
  const { run, cwd, write } = fixture(t);
  assert.notEqual((await run('start', start, '../outside')).status, 0);
  await run('start', start);
  await run('plan', { ...plan, requirements: [{ text: 'stable', check: [process.execPath, '-e', `require('fs').appendFileSync('report.csv','!')`] }] });
  write('report.csv', 'a,b');
  for (let i = 0; i < 3; i++) assert.notEqual((await run('review', review)).status, 0);
  assert.equal((await run('status')).phase, 'blocked');
  assert.notEqual((await run('review', review)).status, 0);
  assert.equal(readFileSync(join(cwd, 'report.csv'), 'utf8'), 'a,b!!!');
  await run('start', start, 'link');
  const dir = join(cwd, 'redirect');
  mkdirSync(dir);
  symlinkSync(dir, join(cwd, 'via-link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.notEqual((await run('plan', { ...plan, files: ['via-link/item'] }, 'link')).status, 0);
});
