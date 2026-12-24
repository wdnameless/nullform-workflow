import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkingContext } from '../workflow/working-context.mjs';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

function result(id, text, extra = {}) {
  return { role: 'toolResult', toolCallId: id, toolName: 'read', content: text, isError: false, ...extra };
}

function bigResult(id, { middle = 'MIDDLE_SECRET', failures = true } = {}) {
  const lines = [];
  lines.push('HEAD_MARKER first line');
  for (let i = 0; i < 300; i++) {
    if (i === 120) lines.push(`omitted line ${middle}`);
    if (failures && i === 150) lines.push('ERROR: failure marker in omitted region');
    lines.push(`filler ${String(i).padStart(3, '0')} ${'p'.repeat(40)}`);
  }
  lines.push('TAIL_MARKER last line');
  return result(id, lines.join('\n'));
}

function idOf(projectedMessage) {
  const content = Array.isArray(projectedMessage.content) ? projectedMessage.content.map((part) => part.text).join('') : projectedMessage.content;
  const match = content.match(/^ID: (.+)$/m);
  assert.ok(match, 'projected message must expose an ID line');
  return match[1];
}

test('leaves protected and already-small messages byte-identical without mutating frozen input', () => {
  const context = createWorkingContext();
  const longError = `ERROR_START ${'e'.repeat(9000)} ERROR_END`;
  const longReceipt = `RECEIPT_START ${'r'.repeat(9000)} RECEIPT_END`;
  const longNonText = [{ type: 'text', text: 'x'.repeat(9000) }, { type: 'image', data: 'abc' }];
  const messages = deepFreeze([
    { role: 'system', content: 'SYSTEM_RULES '.repeat(1000) },
    { role: 'user', content: [{ type: 'text', text: 'USER_TEXT '.repeat(1000) }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'calling tool' },
        { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'x' } },
      ],
    },
    result('err-flag', longError, { isError: true }),
    result('err-exit', `EXIT_FAILURE ${'z'.repeat(9000)}`, { details: { exitCode: 2 } }),
    result('nontext', longNonText),
    result('receipt-tool', longReceipt, { toolName: 'nullform_context' }),
    result('receipt-field', longReceipt, { details: { receipt: { ok: true } } }),
    result('small-ok', 'small successful output'),
  ]);
  const snapshot = structuredClone(messages);
  const projected = context.project(messages);
  assert.notEqual(projected, messages);
  assert.equal(projected.length, messages.length);
  assert.deepEqual(messages, snapshot);
  for (let index = 0; index < messages.length; index++) {
    assert.deepEqual(projected[index], messages[index]);
  }
});

test('summarizes large successful text with head, failures, tail, ID and recovery via nullform_context', () => {
  const context = createWorkingContext();
  const large = bigResult('call-large');
  const originalText = large.content;
  const messages = deepFreeze([{ role: 'user', content: 'hi' }, large]);
  const projected = context.project(messages);
  assert.notEqual(projected[1], large);
  const summary = projected[1].content;
  assert.equal(typeof summary, 'string');
  assert.ok(summary.includes('HEAD_MARKER first line'));
  assert.ok(summary.includes('TAIL_MARKER last line'));
  assert.ok(summary.includes('ERROR: failure marker in omitted region'));
  assert.ok(summary.includes('ID: ctx-'));
  assert.ok(summary.includes('toolCallId: call-large'));
  assert.ok(summary.includes('nullform_context'));
  assert.match(summary, /pin/);
  assert.match(summary, /drop/);
  assert.match(summary, /extract/);
  assert.ok(!summary.includes('MIDDLE_SECRET'));
  assert.ok(summary.length < originalText.length);
  assert.equal(large.content, originalText);
  assert.equal(messages[1].content, originalText);
  assert.equal(projected[1].workingContext.mode, 'summarized');
  assert.equal(projected[1].workingContext.originalChars, originalText.length);
});

test('summarizes large all-text content arrays while preserving array shape', () => {
  const context = createWorkingContext();
  const message = result('call-parts', [{ type: 'text', text: 'A'.repeat(9000) }, { type: 'text', text: 'B'.repeat(500) }]);
  const projected = context.project([message]);
  assert.ok(Array.isArray(projected[0].content));
  assert.equal(projected[0].content.length, 1);
  assert.equal(projected[0].content[0].type, 'text');
  assert.ok(projected[0].content[0].text.includes('[working-context summary]'));
  assert.equal(message.content.length, 2);
});

test('does not summarize at the threshold and summarizes just above it', () => {
  const context = createWorkingContext();
  const atLimit = result('call-limit', 'a'.repeat(8000));
  const overLimit = result('call-over', 'a'.repeat(8001));
  const projected = context.project([atLimit, overLimit]);
  assert.equal(projected[0], atLimit);
  assert.ok(projected[0].content.length === 8000);
  assert.notEqual(projected[1], overLimit);
  assert.ok(projected[1].content.includes('original: 8001 chars'));
});

test('IDs are stable per toolCallId across projections and across independent contexts', () => {
  const first = createWorkingContext();
  const second = createWorkingContext();
  const messages = [bigResult('stable-call'), bigResult('other-call')];
  const a = first.project(messages);
  const b = first.project(messages);
  const c = second.project(messages);
  const idA = idOf(a[0]);
  const idOther = idOf(a[1]);
  assert.equal(idA, idOf(b[0]));
  assert.equal(idA, idOf(c[0]));
  assert.notEqual(idA, idOther);
  assert.match(idA, /^ctx-[0-9a-f]{12}$/);
});

test('pin shows the full result on the next projection and drop minimizes it', () => {
  const context = createWorkingContext();
  const large = bigResult('call-pin');
  const messages = deepFreeze([large]);
  const first = context.project(messages);
  const id = idOf(first[0]);

  const dropText = context.control({ action: 'drop', id });
  assert.match(dropText, /^Dropped ID: /);
  const dropped = context.project(messages);
  assert.ok(dropped[0].content.length < 1000);
  assert.ok(dropped[0].content.includes(`ID: ${id}`));
  assert.ok(dropped[0].content.includes('nullform_context'));
  assert.ok(!dropped[0].content.includes('HEAD_MARKER'));
  assert.equal(dropped[0].workingContext.mode, 'dropped');
  assert.equal(messages[0].content, large.content);

  const pinText = context.control({ action: 'pin', id });
  assert.match(pinText, /^Pinned ID: /);
  const pinned = context.project(messages);
  assert.equal(pinned[0], large);
  assert.equal(pinned[0].content, large.content);

  const restoreText = context.control({ action: 'restore', id });
  assert.match(restoreText, /full result will be shown on the next projection/);
  const restored = context.project(messages);
  assert.equal(restored[0].content, large.content);
});

test('drop refuses errors, non-text and receipts and leaves projection untouched', () => {
  const context = createWorkingContext();
  const errorResult = result('err-call', `E ${'x'.repeat(9000)}`, { isError: true });
  const nonText = result('img-call', [{ type: 'text', text: 'a'.repeat(9000) }, { type: 'image', data: 'z' }]);
  const receipt = result('rcpt-call', `R ${'y'.repeat(9000)}`, { toolName: 'nullform_context' });
  const messages = [errorResult, nonText, receipt];
  context.project(messages);
  for (const toolCallId of ['err-call', 'img-call', 'rcpt-call']) {
    const attempt = context.control({ action: 'drop', id: toolCallId });
    assert.match(attempt, /^ERROR: .*protected/);
  }
  const after = context.project(messages);
  assert.equal(after[0], errorResult);
  assert.equal(after[1], nonText);
  assert.equal(after[2], receipt);
});

test('extract returns bounded 1-based lines with provenance even after drop and summarizes', () => {
  const context = createWorkingContext();
  const lines = ['line one', 'line two', 'line three', 'line four', 'line five'];
  const textMessages = deepFreeze([result('call-extract', `${lines.join('\n')}\n`)]);
  const projected = context.project(textMessages);
  assert.equal(projected[0], textMessages[0]);

  const extracted = context.control({ action: 'extract', id: 'call-extract', start: 2, end: 3 });
  assert.ok(extracted.includes('ID: ctx-'));
  assert.ok(extracted.includes('toolCallId: call-extract'));
  assert.ok(extracted.includes('lines 2-3 of 5'));
  assert.ok(extracted.includes('line two'));
  assert.ok(extracted.includes('line three'));
  assert.ok(!extracted.includes('line one'));
  assert.ok(!extracted.includes('line four'));

  const clamped = context.control({ action: 'extract', id: 'call-extract', start: 5, end: 99 });
  assert.ok(clamped.includes('lines 5-5 of 5'));
  assert.ok(clamped.includes('clamped'));
  assert.ok(clamped.includes('line five'));

  context.control({ action: 'drop', id: 'call-extract' });
  const droppedProjection = context.project(textMessages);
  assert.equal(droppedProjection[0].workingContext.mode, 'dropped');
  const afterDrop = context.control({ action: 'extract', id: 'call-extract', start: 4, end: 4 });
  assert.ok(afterDrop.includes('line four'));
  assert.ok(!afterDrop.includes('line five'));
});

test('extract rejects invalid ranges, unknown ids, and non-text results with plain text', () => {
  const context = createWorkingContext();
  const messages = [result('call-a', 'a\nb\nc'), result('call-img', [{ type: 'image', data: 'x' }])];
  context.project(messages);
  const cases = [
    context.control({ action: 'extract', id: 'call-a', start: 0, end: 2 }),
    context.control({ action: 'extract', id: 'call-a', start: 3, end: 2 }),
    context.control({ action: 'extract', id: 'call-a', start: 1, end: 201 }),
    context.control({ action: 'extract', id: 'call-a', start: 4, end: 5 }),
    context.control({ action: 'extract', id: 'call-a', start: 'x', end: 2 }),
    context.control({ action: 'extract', id: 'call-a', start: 1 }),
    context.control({ action: 'extract', id: 'missing', start: 1, end: 2 }),
    context.control({ action: 'extract', id: 'call-img', start: 1, end: 2 }),
  ];
  for (const reply of cases) {
    assert.equal(typeof reply, 'string');
    assert.match(reply, /^ERROR: /);
  }
});

test('checkpoint and restore snapshot only projection choices and are isolated from later changes', () => {
  const context = createWorkingContext();
  const a = bigResult('call-a', { middle: 'SECRET_A' });
  const b = bigResult('call-b', { middle: 'SECRET_B' });
  const messages = deepFreeze([a, b]);
  const first = context.project(messages);
  const idA = idOf(first[0]);
  const idB = idOf(first[1]);

  context.control({ action: 'pin', id: idA });
  context.control({ action: 'drop', id: idB });
  const saved = context.control({ action: 'checkpoint', name: 'baseline' });
  assert.match(saved, /^Checkpoint "baseline" saved/);
  assert.ok(!saved.includes('SECRET_A'));
  assert.ok(!saved.includes('SECRET_B'));
  assert.ok(!saved.includes('HEAD_MARKER'));

  context.control({ action: 'drop', id: idA });
  context.control({ action: 'pin', id: idB });
  const mutated = context.project(messages);
  assert.equal(mutated[0].workingContext.mode, 'dropped');
  assert.equal(mutated[1], b);

  const restored = context.control({ action: 'restore', name: 'baseline' });
  assert.match(restored, /^Restored checkpoint "baseline"/);
  const restoredProjection = context.project(messages);
  assert.equal(restoredProjection[0], a);
  assert.equal(restoredProjection[1].workingContext.mode, 'dropped');

  context.control({ action: 'drop', id: idA });
  context.control({ action: 'restore', name: 'baseline' });
  const again = context.project(messages);
  assert.equal(again[0], a);
  assert.equal(again[1].workingContext.mode, 'dropped');
  assert.equal(a.content.includes('SECRET_A'), true);
});

test('restore by id returns a result to full and checkpoint state stays isolated per context', () => {
  const one = createWorkingContext();
  const two = createWorkingContext();
  const large = bigResult('call-iso');
  const messages = deepFreeze([large]);
  const id = idOf(one.project(messages)[0]);
  assert.equal(id, idOf(two.project(messages)[0]));
  one.control({ action: 'drop', id });
  assert.equal(one.project(messages)[0].workingContext.mode, 'dropped');
  assert.equal(two.project(messages)[0].workingContext.mode, 'summarized');
  one.control({ action: 'restore', id });
  assert.equal(one.project(messages)[0], large);
  one.control({ action: 'checkpoint', name: 'only-one' });
  assert.match(two.control({ action: 'restore', name: 'only-one' }), /^ERROR: unknown checkpoint/);
});

test('inspect reports metadata without echoing original content', () => {
  const context = createWorkingContext();
  const large = bigResult('call-inspect', { middle: 'INSPECT_SECRET' });
  const id = idOf(context.project(deepFreeze([large]))[0]);
  const reply = context.control({ action: 'inspect', id });
  assert.ok(reply.includes(`ID: ${id}`));
  assert.ok(reply.includes('toolCallId: call-inspect'));
  assert.ok(reply.includes('auto-summarized'));
  assert.ok(reply.includes(`${large.content.length} chars`));
  assert.ok(!reply.includes('INSPECT_SECRET'));
  assert.ok(!reply.includes('HEAD_MARKER'));
  context.control({ action: 'drop', id });
  assert.ok(context.control({ action: 'inspect', id }).includes('dropped'));
  context.control({ action: 'pin', id });
  assert.ok(context.control({ action: 'inspect', id }).includes('pinned'));
});

test('control reports plain-text errors for bad actions, ids, names and limits', () => {
  const context = createWorkingContext();
  const replies = [
    context.control(null),
    context.control({}),
    context.control({ action: 'nope' }),
    context.control({ action: 'pin' }),
    context.control({ action: 'pin', id: 'missing' }),
    context.control({ action: 'drop', id: 'missing' }),
    context.control({ action: 'inspect', id: 'missing' }),
    context.control({ action: 'checkpoint', name: '' }),
    context.control({ action: 'checkpoint', name: '../escape' }),
    context.control({ action: 'checkpoint', name: 'x'.repeat(65) }),
    context.control({ action: 'restore', name: 'never-saved' }),
    context.control({ action: 'restore' }),
  ];
  for (const reply of replies) {
    assert.equal(typeof reply, 'string');
    assert.match(reply, /^ERROR: /);
  }
  for (let index = 0; index < 32; index++) {
    assert.match(context.control({ action: 'checkpoint', name: `cp-${index}` }), /^Checkpoint /);
  }
  assert.match(context.control({ action: 'checkpoint', name: 'cp-overflow' }), /^ERROR: checkpoint limit/);
  assert.match(context.control({ action: 'checkpoint', name: 'cp-0' }), /^Checkpoint /);
});

test('extracts current host history rather than a stored copy after history changes', () => {
  const context = createWorkingContext();
  const first = [result('call-same', 'OLD_LINE\nsecond')];
  context.project(first);
  const second = [result('call-same', 'NEW_LINE\nsecond')];
  context.project(second);
  const extracted = context.control({ action: 'extract', id: 'call-same', start: 1, end: 1 });
  assert.ok(extracted.includes('NEW_LINE'));
  assert.ok(!extracted.includes('OLD_LINE'));
  const dropped = context.project(second);
  assert.equal(dropped[0], second[0]);
  assert.equal(second[0].content, 'NEW_LINE\nsecond');
});

test('extract output is bounded by characters for very long lines', () => {
  const context = createWorkingContext();
  const messages = [result('call-long', `${'L'.repeat(50000)}\n${'M'.repeat(50000)}`)];
  context.project(messages);
  const out = context.control({ action: 'extract', id: 'call-long', start: 1, end: 2 });
  assert.ok(out.includes('truncated'));
  assert.ok(out.length < 31000);
});
