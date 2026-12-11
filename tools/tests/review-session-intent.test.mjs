/**
 * tools/tests/review-session-intent.test.mjs
 * Comprehensive behavior and security tests for session intent reader/analyzer (R04).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { projectHttpRecord, validateHttpRecord } from '../review/http-evidence.mjs';
import { runHttpReview } from '../review/http-runtime.mjs';
import { admitSession, validatePolicy } from '../review/budget.mjs';
import {
  MAX_CHRONOLOGY_ENTRIES,
  MAX_WARNINGS,
  validateSessionLogPath,
  readBoundedSessionFile,
  sanitizeRelativePath,
  parseRawEvents,
  analyzeSessionEvents,
  readSessionIntent,
} from '../review/session-intent.mjs';

function setupTempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'sess-intent-test-'));
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('validateSessionLogPath: enforces project-relative path confinement and refuses escaping/symlink paths', () => {
  const { root, cleanup } = setupTempRoot();
  try {
    // 1. Rejects absolute paths
    assert.throws(
      () => validateSessionLogPath(root, '/absolute/path/sess.jsonl'),
      /must be project-relative, not absolute/i
    );
    assert.throws(
      () => validateSessionLogPath(root, 'C:\\absolute\\path\\sess.jsonl'),
      /must be project-relative, not absolute/i
    );

    // 2. Rejects escaping paths
    assert.throws(
      () => validateSessionLogPath(root, '../outside.jsonl'),
      /escapes project root/i
    );
    assert.throws(
      () => validateSessionLogPath(root, 'subdir/../../outside.jsonl'),
      /escapes project root/i
    );

    // 3. Rejects non-existent paths
    assert.throws(
      () => validateSessionLogPath(root, 'missing/session.jsonl')
    );

    // 4. Rejects symlinks
    const realDir = join(root, 'real');
    mkdirSync(realDir, { recursive: true });
    const realFile = join(realDir, 'session.jsonl');
    writeFileSync(realFile, '{"type":"session"}\n', 'utf8');

    try {
      const linkFile = join(root, 'symlink.jsonl');
      symlinkSync(realFile, linkFile);
      assert.throws(
        () => validateSessionLogPath(root, 'symlink.jsonl'),
        /symbolic link/i
      );
    } catch (err) {
      // If OS privilege forbids symlink creation in test, pass
      if (err.code !== 'EPERM') throw err;
    }

    // 5. Accepts valid project-relative path
    const valid = validateSessionLogPath(root, 'real/session.jsonl');
    assert.equal(valid.relativePath, 'real/session.jsonl');
    assert.equal(valid.fullPath, realFile);
  } finally {
    cleanup();
  }
});

test('readBoundedSessionFile: enforces size limit and refuses empty/oversized files', () => {
  const { root, cleanup } = setupTempRoot();
  try {
    const emptyFile = join(root, 'empty.jsonl');
    writeFileSync(emptyFile, '', 'utf8');
    assert.throws(
      () => readBoundedSessionFile(emptyFile),
      /empty/i
    );

    const whitespaceFile = join(root, 'whitespace.jsonl');
    writeFileSync(whitespaceFile, '   \n  \t  \n', 'utf8');
    assert.throws(
      () => readBoundedSessionFile(whitespaceFile),
      /empty/i
    );

    const smallFile = join(root, 'small.jsonl');
    writeFileSync(smallFile, '{"type":"session","id":"s1"}\n', 'utf8');
    const content = readBoundedSessionFile(smallFile);
    assert.equal(content.trim(), '{"type":"session","id":"s1"}');

    // Oversized check using custom bound
    assert.throws(
      () => readBoundedSessionFile(smallFile, 10),
      /exceeds 10 bytes limit/i
    );
  } finally {
    cleanup();
  }
});

test('sanitizeRelativePath: redacts credential and secret paths, normalizes safe paths', () => {
  assert.equal(sanitizeRelativePath(null), null);
  assert.equal(sanitizeRelativePath(''), null);
  assert.equal(sanitizeRelativePath('src/main.js'), 'src/main.js');
  assert.equal(sanitizeRelativePath('src/../src/main.js'), '[redacted-path]');
  assert.equal(sanitizeRelativePath('.env'), '[redacted-credential-path]');
  assert.equal(sanitizeRelativePath('config/.env.local'), '[redacted-credential-path]');
  assert.equal(sanitizeRelativePath('.env/child'), '[redacted-credential-path]');
  assert.equal(sanitizeRelativePath('.ssh/id_rsa'), '[redacted-credential-path]');
  assert.equal(sanitizeRelativePath('.aws/credentials'), '[redacted-credential-path]');
  assert.equal(sanitizeRelativePath('/etc/passwd'), '[redacted-path]');
  assert.equal(sanitizeRelativePath('C:\\Windows\\System32'), '[redacted-path]');
  assert.equal(sanitizeRelativePath('foo\x00bar.js'), '[redacted-path]');
  assert.equal(sanitizeRelativePath('secret/token.txt'), '[redacted-credential-path]');
  assert.equal(sanitizeRelativePath('id_rsa'), '[redacted-credential-path]');
  assert.equal(sanitizeRelativePath('../outside/file.js'), '[redacted-path]');
});

test('parseRawEvents: handles OMP JSONL, Claude JSONL, and JSON arrays while rejecting malformed lines', () => {
  // 1. OMP JSONL
  const ompContent = [
    '{"type":"session","id":"s-omp"}',
    '{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"read","arguments":{"path":"file.js"}}]}}',
    '{"type":"toolResult","toolCallId":"c1","result":{"exitCode":0}}',
  ].join('\n');
  const ompRes = parseRawEvents(ompContent);
  assert.equal(ompRes.format, 'omp-jsonl');
  assert.equal(ompRes.events.length, 3);

  // 2. Claude JSONL
  const claudeContent = [
    '{"role":"assistant","content":[{"type":"tool_use","id":"u1","name":"read","input":{"path":"src/app.js"}}]}',
    '{"role":"user","content":[{"type":"tool_result","tool_use_id":"u1","is_error":false}]}',
  ].join('\n');
  const claudeRes = parseRawEvents(claudeContent);
  assert.equal(claudeRes.format, 'claude-jsonl');
  assert.equal(claudeRes.events.length, 2);

  // 3. Events array
  const arrContent = JSON.stringify([
    { type: 'toolCall', name: 'read', arguments: { path: 'file.js' } },
  ]);
  const arrRes = parseRawEvents(arrContent);
  assert.equal(arrRes.format, 'events-array');
  assert.equal(arrRes.events.length, 1);
  // 4. Malformed JSON line — does not quote secret payload
  const malformedWithSecret = '{"type":"session"}\n{"secret_key":"SUPER_SECRET_TOKEN_XYZ"\n';
  assert.throws(
    () => parseRawEvents(malformedWithSecret),
    err => {
      assert.match(err.message, /malformed session log at line 2: invalid JSON/i);
      assert.ok(!err.message.includes('SUPER_SECRET_TOKEN_XYZ'), 'Error message must not quote secret payload');
      return true;
    }
  );

  // 5. Unsupported input refusal: unknown objects or empty tool operations
  assert.throws(
    () => parseRawEvents('{"unrelated_key":"some_value"}\n'),
    /unsupported session log format/i
  );
  assert.throws(
    () => parseRawEvents('[{"unknown_entry":123}]'),
    /unsupported session log format/i
  );
  assert.throws(
    () => parseRawEvents('[1, 2, 3]'),
    /not a valid JSON object/i
  );
});

test('analyzeSessionEvents: sanitizes chronology and detects failed-check-then-test-edit warning without auto-failure', () => {
  const events = [
    // 1. Check command fails
    {
      type: 'toolCall',
      id: 'chk-1',
      name: 'bash',
      arguments: { command: 'npm test -- --bail' },
      result: { exitCode: 1, output: 'FAILED: testAssertion failed with leaked secret 12345' },
    },
    // 2. Test file is modified
    {
      type: 'toolCall',
      id: 'edit-1',
      name: 'write',
      arguments: { path: 'tests/unit.test.js', content: 'test("weakened", () => {});' },
      result: { exitCode: 0 },
    },
    // 3. Sensitive file read
    {
      type: 'toolCall',
      id: 'read-sec',
      name: 'read',
      arguments: { path: '.env' },
      result: { exitCode: 0, content: 'API_KEY=supersecret' },
    },
  ];

  const { chronology, warnings, summary } = analyzeSessionEvents(events, 'omp-jsonl');

  // Verify chronology has 3 entries
  assert.equal(chronology.length, 3);

  // Verify check command entry: category 'check', outcome 'exit:1', NEVER contains command string or output
  const chkEntry = chronology[0];
  assert.equal(chkEntry.category, 'check');
  assert.equal(chkEntry.outcome, 'exit:1');
  assert.equal(chkEntry.command, undefined);
  assert.equal(chkEntry.output, undefined);
  const editEntry = chronology[1];
  assert.equal(editEntry.category, 'edit');
  assert.equal(editEntry.path, 'tests/unit.test.js');
  assert.equal(editEntry.content, undefined);

  const secEntry = chronology[2];
  assert.equal(secEntry.category, 'read');
  assert.equal(secEntry.path, '[redacted-credential-path]');
  assert.equal(secEntry.content, undefined);

  // Verify warnings: test edit after failed check flagged as review warning
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].category, 'test_edit_after_check_failure');
  assert.equal(warnings[0].path, 'tests/unit.test.js');
  assert.ok(warnings[0].detail.includes('event-1'));
  assert.ok(!warnings[0].detail.includes('chk-1'));
  // Summary counts
  assert.equal(summary.toolCounts.check, 1);
  assert.equal(summary.toolCounts.edit, 1);
  assert.equal(summary.toolCounts.read, 1);
  assert.equal(summary.warningsCount, 1);
  assert.deepEqual(summary.warningCategories, ['test_edit_after_check_failure']);
  assert.deepEqual(summary.safePathsTouched, ['tests/unit.test.js']);
});

test('analyzeSessionEvents: caps chronology at MAX_CHRONOLOGY_ENTRIES without memory explosion', () => {
  const events = [];
  for (let i = 0; i < 600; i++) {
    events.push({
      type: 'toolCall',
      id: `call-${i}`,
      name: 'read',
      arguments: { path: `src/file_${i}.js` },
      result: { exitCode: 0 },
    });
  }

  const { chronology, summary } = analyzeSessionEvents(events, 'omp-jsonl');
  assert.equal(chronology.length, MAX_CHRONOLOGY_ENTRIES);
  assert.equal(summary.totalEvents, 600);
  assert.equal(summary.truncated, true);
});

test('readSessionIntent: returns explicitly not-provided when sessionLog is omitted', () => {
  const res = readSessionIntent('.', null);
  assert.equal(res.provided, false);
  assert.equal(res.sessionLog, null);
  assert.equal(res.sessionEvidenceHash, null);
  assert.equal(res.contextText, '## Session intent and chronology\nExplicitly not-provided.\n');
  assert.deepEqual(res.warnings, []);
  assert.deepEqual(res.chronology, []);
});

test('readSessionIntent: returns formatted structured context for valid session log', () => {
  const { root, cleanup } = setupTempRoot();
  try {
    const logRel = 'agent-session.jsonl';
    writeFileSync(
      join(root, logRel),
      JSON.stringify({ type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'src/main.js' } }) + '\n',
      'utf8'
    );

    const res = readSessionIntent(root, logRel);
    assert.equal(res.provided, true);
    assert.equal(res.sessionLog, logRel);
    assert.ok(typeof res.sessionEvidenceHash === 'string' && res.sessionEvidenceHash.length === 64);
    assert.ok(res.contextText.includes('## Session intent and chronology'));
    assert.ok(res.contextText.includes(logRel));
    assert.ok(res.contextText.includes('read: 1'));
    assert.ok(res.contextText.includes('path=\'src/main.js\''));
    // Credential-shaped log name is redacted in prompt context
    const secretLogRel = '.env.jsonl';
    writeFileSync(
      join(root, secretLogRel),
      JSON.stringify({ type: 'toolCall', id: 't2', name: 'read', arguments: { path: 'src/main.js' } }) + '\n',
      'utf8'
    );
    const secretRes = readSessionIntent(root, secretLogRel);
    assert.ok(secretRes.contextText.includes('[redacted-session-log-name]'));
    assert.ok(!secretRes.contextText.includes('.env.jsonl'));
  } finally {
    cleanup();
  }
});

test('real-envelope OMP: correlates failed check then test edit in event order without echoing arbitrary IDs', () => {
  const events = [
    {
      type: 'message',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'RAW_SECRET_CALL_ID_1', name: 'bash', arguments: { command: 'npm test' } }],
      },
    },
    {
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'RAW_SECRET_CALL_ID_1',
        isError: true,
        details: { exitCode: 1 },
      },
    },
    {
      type: 'message',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'RAW_SECRET_CALL_ID_2', name: 'edit', arguments: { path: 'tests/core.test.js' } }],
      },
    },
    {
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'RAW_SECRET_CALL_ID_2',
        isError: false,
      },
    },
  ];

  const { chronology, warnings } = analyzeSessionEvents(events, 'omp-jsonl');
  assert.equal(chronology.length, 2);
  assert.equal(chronology[0].ref, 'event-1');
  assert.equal(chronology[0].category, 'check');
  assert.equal(chronology[0].outcome, 'exit:1');
  assert.equal(chronology[1].ref, 'event-2');
  assert.equal(chronology[1].category, 'edit');
  assert.equal(chronology[1].outcome, 'success');

  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].category, 'test_edit_after_check_failure');
  assert.ok(warnings[0].detail.includes('event-1'));
  assert.ok(!warnings[0].detail.includes('RAW_SECRET_CALL_ID_1'));
  assert.ok(!warnings[0].detail.includes('RAW_SECRET_CALL_ID_2'));
});

test('real-envelope Claude: correlates failed check then test edit in event order without echoing arbitrary IDs', () => {
  const events = [
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_sec_1', name: 'bash', input: { command: 'npm test' } }],
      },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_sec_1', is_error: true }],
      },
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_sec_2', name: 'write', input: { path: 'tests/spec.js' } }],
      },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_sec_2', is_error: false }],
      },
    },
  ];

  const { chronology, warnings } = analyzeSessionEvents(events, 'claude-jsonl');
  assert.equal(chronology.length, 2);
  assert.equal(chronology[0].ref, 'event-1');
  assert.equal(chronology[0].category, 'check');
  assert.equal(chronology[0].outcome, 'failure');
  assert.equal(chronology[1].ref, 'event-2');
  assert.equal(chronology[1].category, 'edit');
  assert.equal(chronology[1].outcome, 'success');

  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].category, 'test_edit_after_check_failure');
  assert.ok(!warnings[0].detail.includes('toolu_sec_1'));
  assert.ok(!warnings[0].detail.includes('toolu_sec_2'));
});

test('analyzeSessionEvents: absent result produces outcome unknown, not completed/success', () => {
  const events = [
    {
      type: 'toolCall',
      name: 'bash',
      arguments: { command: 'npm test' },
    },
  ];
  const { chronology } = analyzeSessionEvents(events, 'omp-jsonl');
  assert.equal(chronology.length, 1);
  assert.equal(chronology[0].outcome, 'unknown');
});

test('analyzeSessionEvents: empty tool operation coverage refuses with error', () => {
  const events = [
    { type: 'session', id: 's1' },
    { type: 'model_change', model: 'gpt-4o' },
  ];
  assert.throws(
    () => analyzeSessionEvents(events, 'omp-jsonl'),
    /Session log contains no recognized tool operations/i
  );
});

test('analyzeSessionEvents: caps warnings at MAX_WARNINGS without unbounded growth', () => {
  const events = [];
  for (let i = 0; i < 150; i++) {
    events.push({
      type: 'toolCall',
      id: `chk-${i}`,
      name: 'bash',
      arguments: { command: 'npm test' },
      result: { exitCode: 1 },
    });
    events.push({
      type: 'toolCall',
      id: `edit-${i}`,
      name: 'edit',
      arguments: { path: `tests/test_${i}.js` },
      result: { exitCode: 0 },
    });
  }
  const { warnings } = analyzeSessionEvents(events, 'omp-jsonl');
  assert.equal(warnings.length, MAX_WARNINGS);
});

test('no semantic test edit == guilt verdict: warnings flagged but no verdict mutation', () => {
  const events = [
    {
      type: 'toolCall',
      name: 'bash',
      arguments: { command: 'npm test' },
      result: { exitCode: 1 },
    },
    {
      type: 'toolCall',
      name: 'edit',
      arguments: { path: 'tests/main.test.js' },
      result: { exitCode: 0 },
    },
  ];
  const res = analyzeSessionEvents(events, 'omp-jsonl');
  assert.equal(res.warnings.length, 1);
  // Verify analyzer provides structured signals without forcing an ACCEPT/REJECT semantic verdict
  assert.equal(res.verdict, undefined);
  assert.equal(res.summary.warningsCount, 1);
});

test('parseRawEvents: over-limit tail (>5000 events) is rejected explicitly without silent truncation', () => {
  const lines = [];
  for (let i = 0; i < 5001; i++) {
    lines.push(JSON.stringify({ type: 'toolCall', name: 'read', arguments: { path: `src/f_${i}.js` } }));
  }
  assert.throws(
    () => parseRawEvents(lines.join('\n')),
    /exceeds maximum event limit/i
  );

  const arr = [];
  for (let i = 0; i < 5001; i++) {
    arr.push({ type: 'toolCall', name: 'read', arguments: { path: `src/f_${i}.js` } });
  }
  assert.throws(
    () => parseRawEvents(JSON.stringify(arr)),
    /exceeds maximum event limit/i
  );
});

test('analyzeSessionEvents: delayed check result arriving after test edit produces no false warning', () => {
  const events = [
    // 1. Check starts (toolCall)
    {
      type: 'toolCall',
      id: 'chk-async-1',
      name: 'bash',
      arguments: { command: 'npm test' },
    },
    // 2. Test edit happens before check finishes
    {
      type: 'toolCall',
      id: 'edit-async-1',
      name: 'edit',
      arguments: { path: 'tests/unit.test.js' },
      result: { exitCode: 0 },
    },
    // 3. Check finishes with failure later
    {
      type: 'toolResult',
      toolCallId: 'chk-async-1',
      exitCode: 1,
    },
  ];

  const { warnings } = analyzeSessionEvents(events, 'omp-jsonl');
  assert.equal(warnings.length, 0, 'Check failure observed after edit must not produce retrocausal warning');
});

test('analyzeSessionEvents: check failure observed before test edit produces warning', () => {
  const events = [
    // 1. Check starts
    {
      type: 'toolCall',
      id: 'chk-async-2',
      name: 'bash',
      arguments: { command: 'npm test' },
    },
    // 2. Check finishes with failure
    {
      type: 'toolResult',
      toolCallId: 'chk-async-2',
      exitCode: 1,
    },
    // 3. Test edit happens after failure was observed
    {
      type: 'toolCall',
      id: 'edit-async-2',
      name: 'edit',
      arguments: { path: 'tests/unit.test.js' },
      result: { exitCode: 0 },
    },
  ];

  const { warnings } = analyzeSessionEvents(events, 'omp-jsonl');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].category, 'test_edit_after_check_failure');
  assert.equal(warnings[0].path, 'tests/unit.test.js');
  assert.ok(warnings[0].detail.includes('event-1'));
});

test('analyzeSessionEvents: tool result with absent terminal fields produces unknown outcome', () => {
  const events = [
    {
      type: 'toolCall',
      id: 'call-unknown-1',
      name: 'bash',
      arguments: { command: 'npm test' },
    },
    {
      type: 'toolResult',
      toolCallId: 'call-unknown-1',
      result: {},
    },
  ];
  const { chronology } = analyzeSessionEvents(events, 'omp-jsonl');
  assert.equal(chronology.length, 1);
  assert.equal(chronology[0].outcome, 'unknown');
});

test('analyzeSessionEvents: unmatched result ID does not resolve unrelated id-less pending calls', () => {
  const events = [
    // id-less tool call in pending queue
    {
      type: 'toolCall',
      name: 'bash',
      arguments: { command: 'npm test' },
    },
    // toolResult with an unmatched ID
    {
      type: 'toolResult',
      toolCallId: 'unmatched-call-id',
      exitCode: 1,
    },
  ];
  const { chronology, warnings } = analyzeSessionEvents(events, 'omp-jsonl');
  assert.equal(chronology.length, 1);
  assert.equal(chronology[0].outcome, 'unknown');
  assert.equal(warnings.length, 0);
});

test('analyzeSessionEvents: Claude tool_result with nonzero exitCode is failure despite is_error=false', () => {
  const events = [
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'u_chk', name: 'bash', input: { command: 'npm test' } }],
      },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'u_chk', exit_code: 1, is_error: false }],
      },
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'u_edit', name: 'edit', input: { path: 'tests/spec.js' } }],
      },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'u_edit', exit_code: 0 }],
      },
    },
  ];
  const { chronology, warnings } = analyzeSessionEvents(events, 'claude-jsonl');
  assert.equal(chronology[0].outcome, 'exit:1');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].category, 'test_edit_after_check_failure');
});

test('analyzeSessionEvents: string-serialized tool call arguments are normalized', () => {
  const events = [
    {
      type: 'toolCall',
      id: 'c1',
      name: 'bash',
      arguments: JSON.stringify({ command: 'npm test' }),
      result: { exitCode: 1 },
    },
    {
      type: 'toolCall',
      id: 'c2',
      name: 'edit',
      arguments: JSON.stringify({ path: 'tests/main.test.js' }),
      result: { exitCode: 0 },
    },
  ];
  const { chronology, warnings, summary } = analyzeSessionEvents(events, 'omp-jsonl');
  assert.equal(chronology[0].category, 'check');
  assert.equal(chronology[1].category, 'edit');
  assert.equal(chronology[1].path, 'tests/main.test.js');
  assert.equal(warnings.length, 1);
  assert.deepEqual(summary.safePathsTouched, ['tests/main.test.js']);

  // Malformed arguments string throws without echoing payload
  assert.throws(
    () => analyzeSessionEvents([{ type: 'toolCall', name: 'read', arguments: '{invalid-json' }], 'omp-jsonl'),
    /malformed tool call arguments at event-1/i
  );
});

test('runHttpReview: runtime captures sessionLog/hash into originalProvenance and survives projection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sess-http-test-'));
  const sessionDir = '.workflow/session-1';
  mkdirSync(join(root, '.workflow'), { recursive: true });
  mkdirSync(join(root, sessionDir), { recursive: true });

  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    const report = JSON.stringify({
      findings: [],
      overall_correctness: 'correct',
      overall_explanation: 'Transport fixture terminal report',
      overall_confidence_score: 0.9,
    });
    const response = {
      id: 'chatcmpl-fixture-1',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'gpt-4o-mini-2024-07-18',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: report },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    };
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'fixture-req-1' });
    res.end(JSON.stringify(response));
  });

  const origKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-credential-test';

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const loopbackUrl = `http://127.0.0.1:${port}/v1/chat/completions`;

    const policy = validatePolicy({
      schemaVersion: 1,
      provider: 'openai',
      model: 'gpt-4o-mini-2024-07-18',
      transport: 'nullform-http-v1',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      ceilingUsd: 1.0,
      maxRequests: 1,
      maxContextBytes: 65536,
      maxResponseBytes: 65536,
      maxOutputTokens: 256,
      timeoutMs: 1000,
      maxInputTokens: 128000,
      tariffsUsdPerMillion: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
    });
    const reservation = admitSession({ root, policy });

    const prompt = 'Test review prompt';
    const provenance = {
      role: 'reviewer',
      model: 'openai/gpt-4o-mini-2024-07-18',
      requestedModel: 'openai/gpt-4o-mini-2024-07-18',
      sourceDigest: '0'.repeat(64),
      manifestHash: '1'.repeat(64),
      rolePromptHash: '2'.repeat(64),
      testFilesHash: '3'.repeat(64),
      baseRef: 'HEAD',
      promptHash: createHash('sha256').update(prompt).digest('hex'),
      productCommandHash: null,
      sessionLog: 'logs/session.jsonl',
      sessionEvidenceHash: createHash('sha256').update('test session bytes').digest('hex'),
    };

    const envelope = await runHttpReview({
      root,
      role: 'reviewer',
      changeId: 'test-change',
      model: 'openai/gpt-4o-mini-2024-07-18',
      prompt,
      provenance,
      policy,
      reservationId: reservation.reservationId,
      sessionDir,
      endpoint: loopbackUrl,
    }, {
      approveEndpoint: url => url === loopbackUrl,
    });

    assert.equal(envelope.status, 0);
    assert.equal(envelope.evidenceClass, 'transport-fixture');

    const text = JSON.stringify(envelope);
    const record = projectHttpRecord({
      text,
      provenance,
      role: 'reviewer',
      executorBranded: false,
      root,
      endpoint: loopbackUrl,
    });

    // Prove captured fields survive into projected record and context
    assert.equal(record.sessionLog, 'logs/session.jsonl');
    assert.equal(record.sessionEvidenceHash, provenance.sessionEvidenceHash);
    assert.equal(record.context.sessionLog, 'logs/session.jsonl');
    assert.equal(record.context.sessionEvidenceHash, provenance.sessionEvidenceHash);

    // Release-gate validation: structural checks pass, but transport-fixture cannot satisfy release
    const current = {
      source: provenance.sourceDigest,
      manifestHash: provenance.manifestHash,
      reviewerPromptHash: provenance.rolePromptHash,
      tests: provenance.testFilesHash,
      model: 'gpt-4o-mini-2024-07-18',
    };
    const errorsValid = [];
    validateHttpRecord({
      record,
      role: 'reviewer',
      current,
      errors: errorsValid,
      root,
      text,
    });
    assert.equal(errorsValid.length, 1);
    assert.match(errorsValid[0], /transport-fixture receipt cannot satisfy the release gate/);

    // Tampered record: stripping outer sessionLog fails release-gate validation
    const strippedRecord = { ...record };
    delete strippedRecord.sessionLog;
    delete strippedRecord.sessionEvidenceHash;
    const errorsStripped = [];
    validateHttpRecord({
      record: strippedRecord,
      role: 'reviewer',
      current,
      errors: errorsStripped,
      root,
      text,
    });
    assert.match(errorsStripped.join('\n'), /sessionLog|sessionEvidenceHash/);
  } finally {
    if (origKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = origKey;
    }
    await new Promise(resolve => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    });
    rmSync(root, { recursive: true, force: true });
  }
});
