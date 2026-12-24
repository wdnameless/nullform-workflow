import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { computeSourceDigest } from '../review/evidence.mjs';
import { readFileSync, symlinkSync } from 'node:fs';
import { runReviewRecord, recordStageB, validateReviewEvidence, loadReviewEvidence, saveReviewEvidence, computeEventProjectionHash, countSourceChanges, validateOracleArtifact } from '../review/evidence.mjs';
import { nativeRunner, prepareEvidence, writeEvidence } from './fixtures/review-execution.mjs';
import registerNativeTools, { inspectProduct, executeProduct } from '../review/native-tools.mjs';
import { cmdStart, cmdArtifact, cmdClose, cmdCheckCi } from '../workflow.mjs';

// Parent-owned execution: node --test tools/tests/review-integrity.test.mjs
// If dirty-status hashing causes the defect, hashing snapshot bytes detects the second edit.
// If HEAD causes false staleness, a commit with identical source leaves the digest unchanged.
// If recursive cache exclusion hides source, editing src/cache changes the digest.
test('source identity binds repeated dirty bytes, not commits or nested cache names', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-content-'));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@t' } });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    git('init', '-q');
    mkdirSync(join(root, 'src', 'cache'), { recursive: true });
    writeFileSync(join(root, 'src', 'cache', 'code.js'), 'a');
    git('add', '.'); git('commit', '-qm', 'initial');
    writeFileSync(join(root, 'src', 'cache', 'code.js'), 'b');
    const b = computeSourceDigest(root);
    writeFileSync(join(root, 'src', 'cache', 'code.js'), 'c');
    const c = computeSourceDigest(root);
    assert.notEqual(b, c);
    git('add', '.'); git('commit', '-qm', 'same content');
    assert.equal(computeSourceDigest(root), c);
    mkdirSync(join(root, '.tmp'), { recursive: true });
    writeFileSync(join(root, '.tmp', 'generated'), 'ignored');
    assert.equal(computeSourceDigest(root), c);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'native-integrity-'));
  const changeId = 'integrity', changeDir = join(root, 'openspec', 'changes', changeId);
  mkdirSync(changeDir, { recursive: true });
  writeFileSync(join(changeDir, 'manifest.md'), '| R01 | User needs product result |\n');
  prepareEvidence(root, changeId);
  writeFileSync(join(root, 'product.cjs'), 'exports.answer = () => 42 + 0;\n');
  writeFileSync(join(root, 'tests', 'consumer.cjs'), "require('node:assert/strict').equal(require('../product.cjs').answer(), 42);\n");
  const testCmd = `"${process.execPath}" tests/consumer.cjs`;
  return { root, changeId, changeDir, testCmd, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
function nativeToolFixture(f, productCommand) {
  const provenance = { role: 'oracle', sourceDigest: computeSourceDigest(f.root), productCommandHash: computeEventProjectionHash(productCommand) };
  const tools = new Map(), hooks = new Map(), entries = [];
  // Registration-only native fixture; consumer execution is the actual Node process.
  const schema = { int() { return this; }, min() { return this; }, max() { return this; }, default() { return this; }, strict() { return this; } };
  const previous = process.env.WORKFLOW_REVIEW_OPTIONS;
  try {
    process.env.WORKFLOW_REVIEW_OPTIONS = JSON.stringify({ root: f.root, changeId: f.changeId, role: 'oracle', productCommand, provenance });
    registerNativeTools({
      zod: { object: () => schema, array: () => schema, string: () => schema, enum: () => schema, number: () => schema },
      registerTool: tool => tools.set(tool.name, tool),
      on: (name, handler) => hooks.set(name, handler),
      appendEntry: (kind, data) => entries.push({ kind, data }),
    });
  } finally {
    if (previous === undefined) delete process.env.WORKFLOW_REVIEW_OPTIONS;
    else process.env.WORKFLOW_REVIEW_OPTIONS = previous;
  }
  hooks.get('session_start')();
  return { exercise: params => tools.get('exercise_product').execute('fixture-call', params), entries, provenance };
}
function review(f, role = 'reviewer', extra = {}) {
  return runReviewRecord({ root: f.root, changeId: f.changeId, role, ompRunner: nativeRunner(undefined, undefined, 'correct', extra) });
}

test('native integrity requires retained events, projection and matching outer fields', () => {
  const f = fixture();
  try {
    writeEvidence(f.root, f.changeDir, f.changeId);
    const pristine = loadReviewEvidence(f.changeDir);
    assert.equal(validateReviewEvidence({ ...f, tier: 'T2' }).ok, true);
    for (const mutate of [
      data => { delete data.reviewer.nativeProjection; },
      data => { delete data.reviewer.nativeEvents; },
      data => { data.reviewer.model = 'forged-model'; },
      data => { data.reviewer.usage.input = '100'; },
      data => { data.oracles[0].verdict = 'REJECT'; },
      data => { data.reviewer.nativeEvents.find(e => e.customType === 'workflow-review-context').data.sourceDigest = 'forged'; data.reviewer.nativeEventsHash = computeEventProjectionHash(data.reviewer.nativeEvents); },
      data => { data.stageB.after.exitCode = null; },
    ]) {
      const data = structuredClone(pristine); mutate(data); saveReviewEvidence(f.changeDir, data);
      assert.equal(validateReviewEvidence({ ...f, tier: 'T2' }).ok, false);
    }
  } finally { f.cleanup(); }
});

test('native usage rejects coercion, fractions, unsafe integers and unknown costs; cached zero is valid', () => {
  const f = fixture();
  try {
    for (const input of ['100', 1.5, -1, Number.MAX_SAFE_INTEGER + 1, Infinity]) {
      assert.throws(() => runReviewRecord({ ...f, role: 'reviewer', ompRunner: nativeRunner(undefined, { input, output: 50 }) }), /token usage/);
    }
    for (const costUsd of [NaN, Infinity, -1]) assert.throws(() => runReviewRecord({ ...f, role: 'reviewer', ompRunner: nativeRunner(undefined, undefined, 'correct', { costUsd }) }), /cost/i);
    const recorded = runReviewRecord({ ...f, role: 'reviewer', ompRunner: nativeRunner(undefined, { input: 0, output: 20, cacheRead: 0, cacheWrite: 0 }) });
    assert.equal(recorded.record.usage.input, 0);
    assert.equal(recorded.record.usage.cacheRead, 0);
    assert.equal(recorded.record.usage.costSource, 'native-fixed-tariff');
  } finally { f.cleanup(); }
});

test('effective selector is exact, not a substring or wrong provider', () => {
  const f = fixture();
  try {
    for (const model of ['sonnet', 'anthropic/claude-3-5', 'wrong/claude-3-5-sonnet']) {
      assert.throws(() => runReviewRecord({ ...f, role: 'reviewer', model, ompRunner: nativeRunner() }), /effective model mismatch/);
    }
  } finally { f.cleanup(); }
});

test('complete terminal report retains findings beyond the former snippet limit', () => {
  const f = fixture();
  try {
    const report = { findings: [{ title: 'Retain defect', body: 'x'.repeat(1200), priority: 1, confidence: 1, file_path: 'product.cjs', line_start: 1, line_end: 1 }], overall_correctness: 'incorrect', overall_explanation: 'Product defect', overall_confidence_score: 1 };
    const result = review(f, 'reviewer', { text: JSON.stringify(report) });
    assert.deepEqual(JSON.parse(result.record.report), report);
    assert.equal(result.record.verdict, 'REJECT');
  } finally { f.cleanup(); }
});

test('only the final completed assistant can decide; earlier ACCEPT cannot mask partial/error completion', () => {
  const f = fixture();
  try {
    for (const stopReason of [undefined, 'toolUse', 'error', 'length', 'aborted']) {
      const good = nativeRunner();
      const runner = args => {
        const result = good(args), entries = result.stdout.split('\n').map(JSON.parse);
        const final = structuredClone(entries.find(e => e.type === 'message'));
        final.message.stopReason = stopReason;
        final.message.content = stopReason === 'toolUse' ? [{ type: 'toolCall', name: 'inspect_product', id: 'pending' }] : [{ type: 'text', text: 'ACCEPT echoed by unfinished response' }];
        entries.push(final); return { status: 0, stdout: entries.map(e => JSON.stringify(e)).join('\n') };
      };
      assert.throws(() => runReviewRecord({ ...f, role: 'reviewer', ompRunner: runner }), /stop reason|final report/);
    }
  } finally { f.cleanup(); }
});

test('actual Stage-B source chain supports simplification and freezes tests from reviewer A', () => {
  const f = fixture();
  try {
    const a = review(f).record.sourceDigest;
    recordStageB({ ...f, phase: 'before' });
    writeFileSync(join(f.root, 'product.cjs'), 'exports.answer = () => 42;\n');
    const stage = recordStageB({ ...f, phase: 'after', disposition: 'simplified' }).stageB;
    assert.equal(stage.sourceDigestBefore, a);
    assert.notEqual(stage.sourceDigestAfter, a);
    review(f, 'oracle');
    assert.equal(validateReviewEvidence({ ...f, tier: 'T3' }).ok, true);
    writeFileSync(join(f.root, 'tests', 'consumer.cjs'), '// weakened test\n');
    assert.equal(validateReviewEvidence({ ...f, tier: 'T3' }).ok, false);
    assert.throws(() => recordStageB({ ...f, phase: 'after', disposition: 'simplified' }), /frozen test files/);
  } finally { f.cleanup(); }
});

test('fresh reviewer invalidates old Stage-B/oracles and explicit redo retains negatives', () => {
  const f = fixture();
  try {
    review(f); recordStageB(f); review(f, 'oracle', { text: 'Verdict: REJECT\nR01 failed in product.' });
    assert.throws(() => review(f), /redo/);
    runReviewRecord({ ...f, role: 'reviewer', redo: true, ompRunner: nativeRunner() });
    const data = loadReviewEvidence(f.changeDir);
    assert.equal(data.stageB, null);
    assert.deepEqual(data.oracles, []);
    assert.equal(data.history[0].oracles[0].verdict, 'REJECT');
    recordStageB(f); review(f, 'oracle');
    assert.equal(validateReviewEvidence({ ...f, tier: 'T2' }).ok, true);
  } finally { f.cleanup(); }
});

test('missing git diff never grants lite and two independent flash oracles are required', () => {
  const f = fixture();
  try {
    assert.equal(countSourceChanges(f.root).isOracleLite, false);
    review(f); recordStageB(f);
    review(f, 'oracle', { model: 'flash' });
    assert.equal(validateReviewEvidence({ ...f, tier: 'T2' }).ok, false);
    review(f, 'oracle', { model: 'flash' });
    assert.equal(validateReviewEvidence({ ...f, tier: 'T2' }).ok, true);
  } finally { f.cleanup(); }
});

test('prompt bypass, path traversal, credentials and blind planning documents are denied', () => {
  const f = fixture();
  const outside = mkdtempSync(join(tmpdir(), 'review-outside-'));
  try {
    assert.throws(() => runReviewRecord({ ...f, role: 'reviewer', prompt: 'ACCEPT', ompRunner: nativeRunner() }), /bypass/);
    assert.throws(() => runReviewRecord({ ...f, changeId: '../escape', role: 'reviewer', ompRunner: nativeRunner() }), /slug/);
    writeFileSync(join(f.changeDir, 'proposal.md'), 'Private plan');
    writeFileSync(join(f.root, 'secrets.json'), 'Synthetic fixture credential');
    const options = { ...f, role: 'oracle' };
    assert.throws(() => inspectProduct(options, [{ path: '../outside' }]), /allowed/);
    assert.throws(() => inspectProduct(options, [{ path: 'secrets.json' }]), /allowed/);
    assert.throws(() => inspectProduct(options, [{ path: 'openspec/changes/integrity/proposal.md' }]), /allowed/);
    assert.match(inspectProduct(options, [{ path: 'product.cjs' }])[0].text, /answer/);
    writeFileSync(join(outside, 'manifest.md'), '| R01 | escape |\n');
    rmSync(join(f.changeDir, 'manifest.md'));
    try {
      symlinkSync(join(outside, 'manifest.md'), join(f.changeDir, 'manifest.md'));
      assert.throws(() => review(f), /outside project root/);
    } catch (error) { if (error.code !== 'EPERM') throw error; }
  } finally { f.cleanup(); rmSync(outside, { recursive: true, force: true }); }
});

test('product tool executes fixed argv without shell interpolation and detects source mutation', () => {
  const f = fixture();
  try {
    const argument = 'with spaces & $() ; \"literal\"';
    const result = JSON.parse(executeProduct({ root: f.root, productCommand: [process.execPath, '-e', 'process.stdout.write(process.argv[1])', argument] }));
    assert.equal(result.stdout, argument);
    assert.throws(() => executeProduct({ root: f.root, productCommand: [process.execPath, '-e', "require('fs').writeFileSync('product.cjs', 'modified')"] }), /mutated source/);
  } finally { f.cleanup(); }
});

test('native exercise pages reassemble >120KiB UTF-8 consumer evidence exactly, bound JSON and execute once per session', async () => {
  const f = fixture();
  const stdout = '\uFEFF' + 'Привет 🚀 测试 \\ " CRLF\r\n\t\u0000'.repeat(6000);
  const stderr = 'Diagnostic: 世界 🚀\r\n';
  try {
    mkdirSync(join(f.root, '.tmp'));
    writeFileSync(join(f.root, 'tests', 'consumer.cjs'), [
      "require('node:assert/strict').equal(require('../product.cjs').answer(), 42);",
      "require('fs').appendFileSync('.tmp/execution-count', 'x');",
      `process.stdout.write(${JSON.stringify(stdout)});`,
      `process.stderr.write(${JSON.stringify(stderr)});`,
    ].join('\n'));
    const productCommand = [process.execPath, 'tests/consumer.cjs'];
    const native = nativeToolFixture(f, productCommand);
    const count = () => readFileSync(join(f.root, '.tmp', 'execution-count'), 'utf8');
    for (const offset of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0', null, undefined]) {
      await assert.rejects(native.exercise({ offset }), /Invalid output offset/);
    }
    await assert.rejects(native.exercise({ offset: 1 }), /initial execution/);
    for (const params of [{ argv: productCommand }, { command: productCommand }, { productCommand }, { path: 'product.cjs' }, { url: 'https://example.invalid' }]) {
      await assert.rejects(native.exercise(params), /only an offset/);
    }
    assert.throws(count, { code: 'ENOENT' });
    assert.equal(native.entries.filter(e => e.kind === 'workflow-product-execution').length, 0);
    const expected = Buffer.from(JSON.stringify({ cwd: f.root, exitCode: 0, stdout, stderr }), 'utf8');
    assert.ok(expected.length > 120 * 1024);
    const contentHash = createHash('sha256').update(expected).digest('hex');
    let offset = 0, first = null;
    const chunks = [];
    while (offset !== null) {
      const result = await native.exercise({ offset });
      assert.equal(result.isError, false);
      const rendered = result.content[0].text;
      assert.ok(Buffer.byteLength(rendered, 'utf8') <= 30 * 1024);
      const page = JSON.parse(rendered);
      first ||= page;
      assert.equal(page.offset, offset);
      assert.equal(page.cwd, f.root);
      assert.equal(page.exitCode, 0);
      assert.equal(page.contentHash, contentHash);
      assert.equal(page.commandHash, native.provenance.productCommandHash);
      assert.equal(page.sourceDigest, native.provenance.sourceDigest);
      assert.equal(page.startedAt, first.startedAt);
      assert.equal(page.completedAt, first.completedAt);
      assert.equal(page.totalBytes, expected.length);
      const bytes = Buffer.from(page.text, 'utf8');
      assert.deepEqual(bytes, expected.subarray(offset, offset + bytes.length));
      if (page.nextOffset !== null) assert.equal(page.nextOffset, offset + bytes.length);
      chunks.push(bytes);
      offset = page.nextOffset;
      assert.equal(count(), 'x');
    }
    assert.deepEqual(Buffer.concat(chunks), expected);
    const executions = native.entries.filter(e => e.kind === 'workflow-product-execution');
    assert.equal(executions.length, 1);
    assert.deepEqual(executions[0].data, { commandHash: native.provenance.productCommandHash, sourceDigest: native.provenance.sourceDigest, exitCode: 0, startedAt: first.startedAt, completedAt: first.completedAt, outputHash: contentHash });
    assert.ok(Number.isFinite(Date.parse(first.startedAt)));
    assert.ok(Date.parse(first.completedAt) >= Date.parse(first.startedAt));
    assert.deepEqual(JSON.parse((await native.exercise({})).content[0].text), first);
    await assert.rejects(native.exercise({ offset: expected.indexOf(Buffer.from('🚀')) + 1 }), /Invalid UTF-8 offset/);
    await assert.rejects(native.exercise({ offset: expected.length + 1 }), /exceeds total bytes/);
    await assert.rejects(native.exercise({ offset: 0, argv: ['unapproved'] }), /only an offset/);
    writeFileSync(join(f.root, 'product.cjs'), 'exports.answer = () => 41;\n');
    await assert.rejects(native.exercise({ offset: first.nextOffset }), /source changed/);
    assert.equal(count(), 'x');
    assert.equal(native.entries.filter(e => e.kind === 'workflow-product-execution').length, 1);
    writeFileSync(join(f.root, 'product.cjs'), 'exports.answer = () => 42 + 0;\n');
    const secondSession = nativeToolFixture(f, productCommand);
    await secondSession.exercise({});
    assert.equal(count(), 'xx');
    assert.equal(secondSession.entries.filter(e => e.kind === 'workflow-product-execution').length, 1);
  } finally { f.cleanup(); }
});

test('native exercise rejects pre-execution mutation and latches execution/source/UTF-8 errors without rerunning', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, '.tmp'));
    const product = readFileSync(join(f.root, 'product.cjs'), 'utf8');
    const native = nativeToolFixture(f, [process.execPath, 'tests/consumer.cjs']);
    writeFileSync(join(f.root, 'product.cjs'), 'exports.answer = () => 41;\n');
    await assert.rejects(native.exercise({}), /source changed/);
    assert.equal(native.entries.filter(e => e.kind === 'workflow-product-execution').length, 0);
    writeFileSync(join(f.root, 'product.cjs'), product);
    for (const [body, expected] of [
      ["require('fs').writeFileSync('product.cjs', 'mutated');", /mutated source/],
      ['process.stdout.write(Buffer.from([0xff, 0xfe]));', /encoded data|encoding/i],
    ]) {
      writeFileSync(join(f.root, 'tests', 'consumer.cjs'), "require('fs').appendFileSync('.tmp/error-count', 'x');\n" + body);
      const failing = nativeToolFixture(f, [process.execPath, 'tests/consumer.cjs']);
      await assert.rejects(failing.exercise({}), expected);
      writeFileSync(join(f.root, 'product.cjs'), product);
      await assert.rejects(failing.exercise({}), expected);
      assert.equal(readFileSync(join(f.root, '.tmp', 'error-count'), 'utf8'), 'x');
      assert.equal(failing.entries.filter(e => e.kind === 'workflow-product-execution').length, 0);
      rmSync(join(f.root, '.tmp', 'error-count'));
    }
    const missing = nativeToolFixture(f, [join(f.root, '.tmp', 'nonexistent-command')]);
    await assert.rejects(missing.exercise({}), /execution failed/);
    await assert.rejects(missing.exercise({}), /execution failed/);
    assert.equal(missing.entries.filter(e => e.kind === 'workflow-product-execution').length, 0);
  } finally { f.cleanup(); }
});

test('native exercise preserves pageable nonzero-exit diagnostics as errors with one failed execution event', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, '.tmp'));
    const stderr = 'Consumer requirement failed: 🚀\n'.repeat(6000);
    writeFileSync(join(f.root, 'tests', 'consumer.cjs'), [
      "require('fs').appendFileSync('.tmp/failure-count', 'x');",
      `process.stderr.write(${JSON.stringify(stderr)});`,
      'process.exitCode = 7;',
    ].join('\n'));
    const native = nativeToolFixture(f, [process.execPath, 'tests/consumer.cjs']);
    const chunks = [];
    let offset = 0;
    while (offset !== null) {
      const result = await native.exercise({ offset });
      assert.equal(result.isError, true);
      assert.ok(Buffer.byteLength(result.content[0].text, 'utf8') <= 30 * 1024);
      const page = JSON.parse(result.content[0].text);
      assert.equal(page.exitCode, 7);
      chunks.push(page.text);
      offset = page.nextOffset;
    }
    assert.deepEqual(JSON.parse(chunks.join('')), { cwd: f.root, exitCode: 7, stdout: '', stderr });
    assert.equal(readFileSync(join(f.root, '.tmp', 'failure-count'), 'utf8'), 'x');
    const executions = native.entries.filter(e => e.kind === 'workflow-product-execution');
    assert.equal(executions.length, 1);
    assert.equal(executions[0].data.exitCode, 7);
    assert.equal(executions[0].data.outputHash, createHash('sha256').update(chunks.join('')).digest('hex'));
  } finally { f.cleanup(); }
});

test('registering an oracle artifact cannot rewrite receipts or refresh stale model proof', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.changeDir, 'specs'));
    writeFileSync(join(f.changeDir, 'proposal.md'), '# Proposal\n');
    writeFileSync(join(f.changeDir, 'tasks.md'), '# Tasks\n- task\n');
    writeFileSync(join(f.changeDir, 'specs', 'spec.md'), '# Specification\n');
    writeFileSync(join(f.changeDir, 'interfaces.md'), '# Interface\n- answer(): number\n');
    writeEvidence(f.root, f.changeDir, f.changeId);
    cmdStart(f.root, { tier: 'T2', task: 'registration is not execution' });
    for (const [kind, path, detail] of [
      ['recon', null, 'mapped source and acceptance consumer before changes'],
      ['manifest', 'openspec/changes/integrity/manifest.md', 'R01 captured from original user requirement'],
      ['openspec', 'openspec/changes/integrity', 'validated complete change artifacts'],
      ['interfaces', 'openspec/changes/integrity/interfaces.md', 'public answer signature and invariants documented'],
    ]) assert.equal(cmdArtifact(f.root, { kind, path, detail }), 0);
    const before = readFileSync(join(f.changeDir, 'review-evidence.json'), 'utf8');
    writeFileSync(join(f.root, 'product.cjs'), 'exports.answer = () => 41;\n');
    assert.equal(cmdArtifact(f.root, { kind: 'oracle', detail: 'ACCEPT: manually registering existing evidence' }), 0);
    assert.equal(readFileSync(join(f.changeDir, 'review-evidence.json'), 'utf8'), before);
    assert.equal(cmdClose(f.root, {}), 1);
  } finally { f.cleanup(); }
});

test('tracked credentials bind repeated dirty bytes without publishing their contents', () => {
  const f = fixture();
  const git = args => {
    const result = spawnSync('git', args, { cwd: f.root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@t' } });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    writeFileSync(join(f.root, 'credentials.cjs'), 'synthetic-secret-one');
    git(['init', '-q']); git(['add', '.']); git(['commit', '-qm', 'source']);
    writeFileSync(join(f.root, 'credentials.cjs'), 'synthetic-secret-two');
    const before = computeSourceDigest(f.root);
    review(f); recordStageB(f); review(f, 'oracle');
    const receipt = readFileSync(join(f.changeDir, 'review-evidence.json'), 'utf8');
    assert.doesNotMatch(receipt, /synthetic-secret/);
    assert.equal(validateReviewEvidence({ ...f, tier: 'T2' }).ok, true);
    writeFileSync(join(f.root, 'credentials.cjs'), 'synthetic-secret-three');
    assert.notEqual(computeSourceDigest(f.root), before);
    assert.equal(validateReviewEvidence({ ...f, tier: 'T2' }).ok, false);
  } finally { f.cleanup(); }
});

test('oracle must exercise product natively; terminal ACCEPT alone is insufficient', () => {
  const f = fixture();
  try {
    review(f); recordStageB(f);
    const runner = nativeRunner();
    assert.throws(() => runReviewRecord({ ...f, role: 'oracle', ompRunner: args => {
      const result = runner(args);
      return { status: 0, stdout: result.stdout.split('\n').map(JSON.parse).filter(e => e.customType !== 'workflow-product-execution').map(e => JSON.stringify(e)).join('\n') };
    } }), /actual native product execution/);
  } finally { f.cleanup(); }
});

test('explicit redo keeps historical Markdown REJECT while accepting a newly executed cycle', () => {
  const f = fixture();
  try {
    review(f); recordStageB(f); review(f, 'oracle', { text: 'Verdict: REJECT\nR01 fails.' });
    writeFileSync(join(f.changeDir, 'oracle-old.md'), 'Verdict: REJECT\nOriginal negative evidence.\n');
    runReviewRecord({ ...f, role: 'reviewer', redo: true, ompRunner: nativeRunner() });
    recordStageB(f); review(f, 'oracle');
    assert.equal(validateReviewEvidence({ ...f, tier: 'T2' }).ok, true);
    assert.match(readFileSync(join(f.changeDir, 'oracle-old.md'), 'utf8'), /Original negative evidence/);
    assert.equal(loadReviewEvidence(f.changeDir).history[0].oracles[0].verdict, 'REJECT');
  } finally { f.cleanup(); }
});

test('lean-already executes two actual frozen greens with coherent native clocks', () => {
  const f = fixture();
  try {
    const reviewer = review(f).record;
    let runs = 0;
    const stage = recordStageB({ ...f, testRunner: () => {
      runs++;
      return spawnSync(process.execPath, ['tests/consumer.cjs'], { cwd: f.root, encoding: 'utf8' });
    } }).stageB;
    assert.equal(runs, 2, 'before/after greens cannot reuse one receipt');
    assert.notStrictEqual(stage.before, stage.after);
    assert.ok(stage.before.startedAt >= reviewer.completedAt);
    assert.ok(stage.after.startedAt >= stage.before.completedAt);
    assert.equal(stage.executedAt, stage.after.completedAt);
    review(f, 'oracle');
    assert.equal(validateReviewEvidence({ ...f, tier: 'T2' }).ok, true);
    assert.throws(() => review(f), /redo/);
  } finally { f.cleanup(); }
});

test('native context, selection, timestamps and product results fail closed before saving proof', () => {
  const f = fixture();
  try {
    const cases = [
      [entries => { entries[0].timestamp = 'yesterday'; }, /timestamp/],
      [entries => { entries[0].timestamp = '0'; }, /timestamp/],
      [entries => { entries.splice(0, 1); }, /session ID/],
      [entries => { entries.splice(1, 1); }, /model selection/],
      [entries => { entries.splice(2, 1); }, /review context/],
      [entries => { entries[2].data.manifestHash = 'forged'; }, /context differs/],
      [entries => { delete entries.at(-1).message.timestamp; }, /timestamp/],
      [entries => { entries.at(-1).timestamp = '1970-01-01T00:00:00.000Z'; }, /timestamp inversion/],
      [entries => { entries.at(-1).message.usage.totalTokens++; }, /totalTokens/],
      [entries => { entries.at(-1).message.content.push({ type: 'toolCall', id: 'pending', name: 'inspect_product' }); }, /unresolved tool calls/],
    ];
    for (const [mutate, expected] of cases) {
      const transport = nativeRunner();
      assert.throws(() => runReviewRecord({ ...f, role: 'reviewer', ompRunner: args => {
        const result = transport(args), entries = result.stdout.split('\n').map(JSON.parse);
        mutate(entries);
        return { status: 0, stdout: entries.map(e => JSON.stringify(e)).join('\n') };
      } }), expected);
    }
    review(f); recordStageB(f);
    for (const [key, value, expected] of [
      ['outputHash', 'not-a-sha256', /provenance/],
      ['commandHash', 'forged-command', /provenance/],
      ['exitCode', 1, /failed product execution/],
    ]) {
      const transport = nativeRunner();
      assert.throws(() => runReviewRecord({ ...f, role: 'oracle', ompRunner: args => {
        const result = transport(args), entries = result.stdout.split('\n').map(JSON.parse);
        entries.find(e => e.customType === 'workflow-product-execution').data[key] = value;
        return { status: 0, stdout: entries.map(e => JSON.stringify(e)).join('\n') };
      } }), expected);
    }
    assert.deepEqual(loadReviewEvidence(f.changeDir).oracles, []);
  } finally { f.cleanup(); }
});

test('review request contains approved role body and manifest without credentials; changed source and diff retrievable via inspectProduct', () => {
  const f = fixture();
  const git = args => {
    const result = spawnSync('git', args, { cwd: f.root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@t' } });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    writeFileSync(join(f.root, 'agent', 'agents', 'reviewer.md'), '---\noutput: old-schema\n---\nApproved review instructions.\n');
    writeFileSync(join(f.root, 'secrets.json'), 'synthetic-do-not-send');
    writeFileSync(join(f.root, 'deleted.cjs'), 'exports.old = 1;\n');
    git(['init', '-q']); git(['add', '.']); git(['commit', '-qm', 'initial']);
    const baseRef = 'HEAD';
    rmSync(join(f.root, 'deleted.cjs'));
    writeFileSync(join(f.root, 'product.cjs'), 'exports.answer = () => 21 * 2;\n');
    const transport = nativeRunner();
    runReviewRecord({ ...f, role: 'reviewer', baseRef, ompRunner: args => {
      assert.match(args.prompt, /Approved review instructions/);
      assert.match(args.prompt, /User needs product result/);
      assert.match(args.prompt, /product\.cjs/);
      assert.match(args.prompt, /deleted\.cjs/);
      assert.doesNotMatch(args.prompt, /synthetic-do-not-send/);
      return transport(args);
    } });
    assert.match(inspectProduct(f, [{ path: 'product.cjs' }])[0].text, /exports\.answer = \(\) => 21 \* 2/);
    assert.throws(() => inspectProduct(f, [{ path: 'secrets.json' }]), /allowed/);
    // Diff inventory lists deleted file alongside modified file
    const changedInventory = inspectProduct({ ...f, role: 'reviewer', baseRef }, [{ path: '', kind: 'diff' }])[0].text;
    assert.match(changedInventory, /deleted\.cjs/);
    assert.match(changedInventory, /product\.cjs/);
    // Reviewer retrieves deletion diff; unchanged file or missing baseRef is rejected
    const diff = inspectProduct({ ...f, role: 'reviewer', baseRef }, [{ path: 'deleted.cjs', kind: 'diff' }])[0].text;
    assert.match(diff, /deleted file mode|--- a\/deleted\.cjs/);
    assert.throws(() => inspectProduct({ ...f, role: 'reviewer', baseRef }, [{ path: 'agent/agents/reviewer.md', kind: 'diff' }]), /has no diff against base revision/);
    assert.throws(() => inspectProduct({ ...f, role: 'reviewer' }, [{ path: 'product.cjs', kind: 'diff' }]), /requires an explicit base revision/);
    assert.throws(() => inspectProduct({ ...f, role: 'oracle', baseRef }, [{ path: 'product.cjs', kind: 'diff' }]), /only to implementation reviewer/);
    const transport2 = nativeRunner();
    assert.throws(() => runReviewRecord({ ...f, role: 'reviewer', redo: true, baseRef, ompRunner: args => {
      const result = transport2(args);
      writeFileSync(join(f.root, 'product.cjs'), 'exports.answer = () => 0;\n');
      return result;
    } }), /mutated during review/);
  } finally { f.cleanup(); }
});

test('adding or deleting frozen tests blocks Stage-B instead of laundering a smaller suite', () => {
  const f = fixture();
  try {
    review(f); recordStageB({ ...f, phase: 'before' });
    const path = join(f.root, 'tests', 'added.test.cjs');
    writeFileSync(path, "require('node:assert/strict').equal(require('../product.cjs').answer(), 42);\n");
    assert.throws(() => recordStageB(f), /frozen test files/);
    rmSync(path);
    rmSync(join(f.root, 'tests', 'consumer.cjs'));
    assert.throws(() => recordStageB(f), /frozen test files/);
  } finally { f.cleanup(); }
});

test('malformed command argv and symlinked role or receipt cannot cross native trust boundaries', () => {
  const f = fixture(), outside = mkdtempSync(join(tmpdir(), 'native-boundary-'));
  try {
    for (const productCommand of [[], [1], [''], ['node', '\0'], 'node']) {
      assert.throws(() => runReviewRecord({ ...f, role: 'reviewer', productCommand, ompRunner: nativeRunner() }), /JSON argv/);
      assert.throws(() => executeProduct({ root: f.root, productCommand }), /operator-authorized/);
    }
    writeEvidence(f.root, f.changeDir, f.changeId);
    for (const [path, content, expected] of [
      [join(f.root, 'agent', 'agents', 'reviewer.md'), '# outside role\n', /outside project root/],
      [join(f.changeDir, 'review-evidence.json'), '{}', /escapes change directory/],
    ]) {
      const original = readFileSync(path);
      const target = join(outside, 'outside-file');
      writeFileSync(target, content);
      rmSync(path);
      try {
        symlinkSync(target, path);
        assert.throws(() => runReviewRecord({ ...f, role: 'reviewer', redo: true, ompRunner: nativeRunner() }), expected);
      } catch (error) { if (error.code !== 'EPERM') throw error; }
      finally { rmSync(path, { force: true }); writeFileSync(path, original); }
    }
  } finally { f.cleanup(); rmSync(outside, { recursive: true, force: true }); }
});

test('reviewer terminal JSON must retain complete typed findings and verdict fields', () => {
  const f = fixture();
  try {
    const report = { findings: [], overall_correctness: 'correct', overall_explanation: 'R01 consumer passed.', overall_confidence_score: 0.9 };
    for (const mutate of [
      value => { delete value.overall_explanation; value.explanation = 'old contract'; },
      value => { value.overall_explanation = ' '; },
      value => { value.overall_confidence_score = '0.9'; },
      value => { value.overall_confidence_score = 2; },
      value => { value.findings = [null]; },
      value => { value.findings = [{ title: 'Missing defect location' }]; },
    ]) {
      const value = structuredClone(report); mutate(value);
      assert.throws(() => review(f, 'reviewer', { text: JSON.stringify(value) }), /schema|typed findings/);
    }
    assert.throws(() => review(f, 'reviewer', { text: 'ACCEPT: echoed without terminal JSON' }), /complete typed JSON/);
  } finally { f.cleanup(); }
});

test('Stage-B freezes ordinary benchmark checkers and fixtures before simplification', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, 'bench', 'checks'), { recursive: true });
    mkdirSync(join(f.root, 'bench', 'fixtures'), { recursive: true });
    const checker = join(f.root, 'bench', 'checks', 'runtime.mjs');
    const input = join(f.root, 'bench', 'fixtures', 'expected.mjs');
    writeFileSync(checker, "import assert from 'node:assert/strict';\nimport product from '../../product.cjs';\nimport { expected } from '../fixtures/expected.mjs';\nassert.equal(product.answer(), expected);\n");
    writeFileSync(input, 'export const expected = 42;\n');
    const stageOptions = { ...f, testCmd: `"${process.execPath}" bench/checks/runtime.mjs` };
    review(f);
    assert.equal(recordStageB({ ...stageOptions, phase: 'before' }).ok, true);
    for (const [path, replacement] of [
      [checker, "import product from '../../product.cjs';\nproduct.answer();\n"],
      [input, 'export const expected = 41;\n'],
    ]) {
      const original = readFileSync(path);
      writeFileSync(path, replacement);
      assert.throws(() => recordStageB({ ...stageOptions, phase: 'after', disposition: 'simplified' }), /frozen test files/, 'benchmark grading cannot be weakened under source simplification');
      writeFileSync(path, original);
      rmSync(path);
      assert.throws(() => recordStageB({ ...stageOptions, phase: 'after', disposition: 'simplified' }), /frozen test files/, 'benchmark checker/input deletion invalidates the frozen suite');
      writeFileSync(path, original);
    }
  } finally { f.cleanup(); }
});

test('inspectProduct: handles batches up to 8 distinct files, enforces rendered JSON bound, rejects interior multi-byte offset, and reassembles >50KB backslash/BOM content', () => {
  const f = fixture();
  try {
    const distinctRequests = [];
    for (let i = 1; i <= 8; i++) {
      writeFileSync(join(f.root, `batch_${i}.cjs`), `exports.n = ${i};\n`);
      distinctRequests.push({ path: `batch_${i}.cjs` });
    }
    assert.throws(() => inspectProduct(f, []), /1 to 8/);
    assert.throws(() => inspectProduct(f, [...distinctRequests, { path: 'product.cjs' }]), /1 to 8/);
    const batchRes = inspectProduct(f, distinctRequests);
    assert.equal(batchRes.length, 8);
    for (let i = 0; i < 8; i++) {
      assert.equal(batchRes[i].path, `batch_${i + 1}.cjs`);
      assert.equal(batchRes[i].text, `exports.n = ${i + 1};\n`);
    }
    assert.ok(Buffer.byteLength(JSON.stringify(batchRes, null, 2), 'utf8') <= 32 * 1024);
    writeFileSync(join(f.root, 'unicode.txt'), '🚀hello');
    assert.throws(() => inspectProduct(f, [{ path: 'unicode.txt', offset: 1 }]), /Invalid UTF-8 offset/);

    const backslashContent = '/*' + '\\'.repeat(60000) + '*/';
    writeFileSync(join(f.root, 'backslash.txt'), backslashContent);
    let offset = 0;
    let chunks = [];
    while (offset !== null) {
      const [page] = inspectProduct(f, [{ path: 'backslash.txt', offset }]);
      assert.ok(Buffer.byteLength(JSON.stringify([page], null, 2), 'utf8') <= 32 * 1024);
      chunks.push(page.text);
      offset = page.nextOffset;
    }
    assert.equal(chunks.join(''), backslashContent);

    const unicodeContent = '\uFEFF' + 'Line of unicode: Привет мир! 🚀 测试 CRLF\r\n'.repeat(1600);
    writeFileSync(join(f.root, 'large.txt'), unicodeContent);
    offset = 0;
    chunks = [];
    while (offset !== null) {
      const [page] = inspectProduct(f, [{ path: 'large.txt', offset }]);
      assert.ok(Buffer.byteLength(JSON.stringify([page], null, 2), 'utf8') <= 32 * 1024);
      chunks.push(page.text);
      offset = page.nextOffset;
    }
    assert.equal(chunks.join(''), unicodeContent);
    assert.ok(chunks.join('').startsWith('\uFEFF'));

    writeFileSync(join(f.root, 'invalid.bin'), Buffer.from([0xFF, 0xFE, 0xFD]));
    assert.throws(() => inspectProduct(f, [{ path: 'invalid.bin' }]));
  } finally { f.cleanup(); }
});

test('validateOracleArtifact normalizes root-relative paths and cmdCheckCi avoids duplicate git check on review-evidence', () => {
  const f = fixture();
  const git = args => {
    const result = spawnSync('git', args, { cwd: f.root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@t' } });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    const relRoot = relative(process.cwd(), f.root);
    const changeDir = join(f.root, 'openspec', 'changes', 'rel-oracle');
    mkdirSync(join(changeDir, 'specs'), { recursive: true });
    writeFileSync(join(changeDir, 'oracle.md'), 'Verdict: ACCEPT\nEvidence verified.\n', 'utf8');
    const state = { artifacts: { openspec: { path: 'openspec/changes/rel-oracle' } } };
    const invalid = [];
    validateOracleArtifact(relRoot, { detail: 'ACCEPT', path: 'openspec/changes/rel-oracle/oracle.md' }, state, invalid);
    assert.deepEqual(invalid, []);

    git(['init', '-q']);
    writeFileSync(join(changeDir, 'manifest.md'), '| R01 | requirement |\n', 'utf8');
    writeFileSync(join(changeDir, 'proposal.md'), '# Proposal\n', 'utf8');
    writeFileSync(join(changeDir, 'tasks.md'), '# Tasks\n', 'utf8');
    writeFileSync(join(changeDir, 'specs', 'spec.md'), '# Spec\n', 'utf8');
    writeFileSync(join(changeDir, 'interfaces.md'), '# Interfaces\n', 'utf8');
    rmSync(join(changeDir, 'oracle.md'));
    prepareEvidence(f.root, 'rel-oracle');
    git(['add', '-A']); git(['commit', '-qm', 'source files']);

    writeEvidence(f.root, changeDir, 'rel-oracle');
    git(['add', '-A']); git(['commit', '-qm', 'native oracle evidence only']);
    assert.equal(cmdCheckCi(f.root, { tier: 'T2', change: 'rel-oracle' }), 0);
  } finally { f.cleanup(); }
});

test('R02: cmdCheckCi fails when legacy-acceptance.md is present without review-evidence or oracle artifacts', () => {
  const f = fixture();
  try {
    const changeDir = join(f.root, 'openspec', 'changes', 'legacy-ci');
    mkdirSync(join(changeDir, 'specs'), { recursive: true });
    writeFileSync(join(changeDir, 'manifest.md'), '| R01 | User needs product result |\n');
    writeFileSync(join(changeDir, 'proposal.md'), '# Proposal\n');
    writeFileSync(join(changeDir, 'tasks.md'), '# Tasks\n- task 1\n');
    writeFileSync(join(changeDir, 'specs', 'spec.md'), '# Spec\n');
    writeFileSync(join(changeDir, 'interfaces.md'), '# Interfaces\n');
    writeFileSync(join(changeDir, 'legacy-acceptance.md'), 'Historical acceptance note with more than five words explaining legacy.\n');

    const code = cmdCheckCi(f.root, { tier: 'T2', change: 'legacy-ci' });
    assert.equal(code, 1);
  } finally { f.cleanup(); }
});

test('R04/R05: resume strictly binds session-log identity and refuses omitted or altered session evidence', () => {
  const f = fixture();
  try {
    const logPath = '.workflow/session.jsonl';
    mkdirSync(join(f.root, '.workflow'), { recursive: true });
    writeFileSync(join(f.root, logPath), JSON.stringify({ type: 'toolCall', name: 'read', arguments: { path: 'product.cjs' } }) + '\n');

    let retainedSessionDir = null;
    const failingPublicationRunner = args => {
      retainedSessionDir = args.sessionDir;
      const res = nativeRunner()(args);
      mkdirSync(join(f.changeDir, 'review-evidence.json'), { recursive: true });
      return res;
    };

    assert.throws(
      () => runReviewRecord({ root: f.root, changeId: f.changeId, role: 'reviewer', sessionLog: logPath, ompRunner: failingPublicationRunner })
    );
    assert.ok(retainedSessionDir, 'Retained session dir must be created');

    rmSync(join(f.changeDir, 'review-evidence.json'), { recursive: true, force: true });

    assert.throws(
      () => runReviewRecord({ root: f.root, changeId: f.changeId, role: 'reviewer', resumeSessionDir: retainedSessionDir, ompRunner: nativeRunner() }),
      /contract|context|mismatch|session/i
    );

    writeFileSync(join(f.root, '.workflow/other.jsonl'), JSON.stringify({ type: 'toolCall', name: 'read', arguments: { path: 'other.cjs' } }) + '\n');
    assert.throws(
      () => runReviewRecord({ root: f.root, changeId: f.changeId, role: 'reviewer', resumeSessionDir: retainedSessionDir, sessionLog: '.workflow/other.jsonl', ompRunner: nativeRunner() }),
      /contract|context|mismatch|session/i
    );

    writeFileSync(join(f.root, logPath), JSON.stringify({ type: 'toolCall', name: 'write', arguments: { path: 'product.cjs' } }) + '\n');
    assert.throws(
      () => runReviewRecord({ root: f.root, changeId: f.changeId, role: 'reviewer', resumeSessionDir: retainedSessionDir, sessionLog: logPath, ompRunner: nativeRunner() }),
      /contract|context|mismatch|session/i
    );

    writeFileSync(join(f.root, logPath), JSON.stringify({ type: 'toolCall', name: 'read', arguments: { path: 'product.cjs' } }) + '\n');
    const resumed = runReviewRecord({ root: f.root, changeId: f.changeId, role: 'reviewer', resumeSessionDir: retainedSessionDir, sessionLog: logPath, ompRunner: nativeRunner() });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.record.sessionLog, logPath);
  } finally { f.cleanup(); }
});

test('native reviewer->stageB->oracle end-to-end remains valid with sessionLog and rejects outer tampering', () => {
  const f = fixture();
  try {
    const logRel = 'session.jsonl';
    writeFileSync(join(f.root, logRel), JSON.stringify({ type: 'toolCall', name: 'read', arguments: { path: 'product.cjs' } }) + '\n');

    // 1. Run reviewer with sessionLog
    const rev = runReviewRecord({ root: f.root, changeId: f.changeId, role: 'reviewer', sessionLog: logRel, ompRunner: nativeRunner(undefined, undefined, 'correct') });
    assert.equal(rev.ok, true);
    assert.equal(rev.record.sessionLog, logRel);

    // 2. Run Stage-B
    recordStageB(f);

    // 3. Run oracle with sessionLog
    const ora = runReviewRecord({ root: f.root, changeId: f.changeId, role: 'oracle', sessionLog: logRel, ompRunner: nativeRunner(undefined, undefined, 'correct') });
    assert.equal(ora.ok, true);
    assert.equal(ora.record.sessionLog, logRel);

    // 4. Validate evidence end-to-end
    assert.equal(validateReviewEvidence({ ...f, tier: 'T2' }).ok, true);

    // 5. Outer tampering on record with sessionLog: modified sessionLog
    const data = loadReviewEvidence(f.changeDir);
    data.reviewer.sessionLog = 'tampered.jsonl';
    saveReviewEvidence(f.changeDir, data);
    assert.equal(validateReviewEvidence({ ...f, tier: 'T2' }).ok, false);

    // 6. Record without sessionLog (historical pattern) remains valid, and outer injection is rejected
    const revNoSess = runReviewRecord({ root: f.root, changeId: f.changeId, role: 'reviewer', redo: true, ompRunner: nativeRunner(undefined, undefined, 'correct') });
    assert.equal(revNoSess.ok, true);
    recordStageB(f);
    const oraNoSess = runReviewRecord({ root: f.root, changeId: f.changeId, role: 'oracle', ompRunner: nativeRunner(undefined, undefined, 'correct') });
    assert.equal(oraNoSess.ok, true);
    assert.equal(validateReviewEvidence({ ...f, tier: 'T2' }).ok, true);

    const dataNoSess = loadReviewEvidence(f.changeDir);
    dataNoSess.reviewer.sessionLog = 'unauthorized.jsonl';
    saveReviewEvidence(f.changeDir, dataNoSess);
    const resTampered = validateReviewEvidence({ ...f, tier: 'T2' });
    assert.equal(resTampered.ok, false);
    assert.ok(resTampered.errors.some(e => /Outer sessionLog present when native context lacks it/i.test(e)));
  } finally { f.cleanup(); }
});
