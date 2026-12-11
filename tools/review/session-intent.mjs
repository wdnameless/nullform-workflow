/**
 * tools/review/session-intent.mjs
 * Safe bounded session intent reader and analyzer for independent review (R04).
 *
 * Enforces:
 * - Project-relative path confinement within workspace root.
 * - Refusal of symlinks, junctions, escaping paths, oversized (>2 MiB) or malformed files.
 * - Sanitized metadata chronology: event refs, safe relative paths, tool/check categories, exit outcome.
 * - NEVER raw prompts, command strings/argv values, code, tool outputs, secrets or authority tokens.
 * - Review warnings on suspicious signals (failed checks followed by test edits or pipeline modifications).
 * - Deterministic bounded execution without extra dependencies, SaaS calls or model invocations.
 */

import { createHash } from 'node:crypto';
import { constants, lstatSync, openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { resolve, relative, normalize, isAbsolute, dirname } from 'node:path';
import { isPathInsideRoot, isRealPathInsideRoot, isSecretOrCredentialPath } from '../worktree-snapshot.mjs';

export const MAX_SESSION_LOG_SIZE = 2 * 1024 * 1024; // 2 MiB
export const MAX_CHRONOLOGY_ENTRIES = 500;
export const MAX_INPUT_EVENTS = 5000;
export const MAX_WARNINGS = 100;
export const MAX_PATHS_TOUCHED = 500;
export const MAX_CONTEXT_BYTES = 64 * 1024; // 64 KiB
export const SUPPORTED_FORMATS = Object.freeze(['omp-jsonl', 'claude-jsonl', 'events-array']);

const SECRET_SEGMENT_RE = /^(?:\.ssh|\.aws|\.gnupg|\.git|\.env(?:[\._-].*)?|id_[a-z0-9_-]+|credentials(?:[\._-].*)?|secrets?(?:[\._-].*)?|tokens?(?:[\._-].*)?|\.npmrc|\.pypirc|\.netrc)$/i;
const SECRET_PATH_RE = /(?:^|[\\\/])(?:\.env|\.git|\.ssh|\.aws|\.gnupg|id_rsa|credentials|secrets?|\.npmrc|\.pypirc|token)[^\\\/]*$/i;
const CHECK_CMD_RE = /\b(?:test|check|verify|spec|audit|lint|validate|jest|vitest|mocha|pytest|cargo\s+test|npm\s+test|pnpm\s+test|yarn\s+test|bun\s+test)\b/i;
const TEST_FILE_RE = /(?:^|[\\\/])(?:tests?|__tests__|specs?)[\\\/]|[.](?:test|spec)[.][a-z0-9]+$/i;
const PIPELINE_FILE_RE = /(?:workflow|ci|gate|check)[.][a-z0-9]+$|^package\.json$/i;

const READ_TOOLS = new Set([
  'read', 'cat', 'inspect_product', 'read_file', 'readfile', 'view',
  'codebase_context', 'codebase_peek', 'codebase_search', 'implementation_lookup', 'query-docs'
]);
const EDIT_TOOLS = new Set([
  'edit', 'write', 'fast_edit', 'write_file', 'put', 'patch', 'ast_edit'
]);
const SEARCH_TOOLS = new Set([
  'grep', 'glob', 'find', 'ast_grep', 'search'
]);
const EXEC_TOOLS = new Set([
  'bash', 'exec', 'sh', 'cmd', 'powershell', 'terminal', 'shell'
]);

function hasSecretSegment(p) {
  const segments = p.split(/[\\\/]/).filter(Boolean);
  return segments.some(seg => SECRET_SEGMENT_RE.test(seg));
}

/**
 * Validates that sessionLog is a safe project-relative path within root.
 * Refuses absolute paths, escaping paths ('..'), and symbolic links/junctions.
 */
export function validateSessionLogPath(root, sessionLog) {
  if (typeof root !== 'string' || !root.trim()) {
    throw new Error('Project root must be a non-empty string');
  }
  const rootResolved = resolve(root);
  try {
    const rootStat = lstatSync(rootResolved);
    if (rootStat.isSymbolicLink()) {
      throw new Error('Project root cannot be a symbolic link');
    }
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`Project root does not exist: ${rootResolved}`);
    }
    throw err;
  }

  if (typeof sessionLog !== 'string' || !sessionLog.trim()) {
    throw new Error('Session log path must be a non-empty string');
  }
  const trimmed = sessionLog.trim();
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('Session log path contains control characters');
  }
  if (isAbsolute(trimmed) || /^[a-zA-Z]:[\\\/]/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw new Error('Session log path must be project-relative, not absolute');
  }

  const fullPath = resolve(rootResolved, trimmed);
  if (!isPathInsideRoot(rootResolved, trimmed) || !isRealPathInsideRoot(rootResolved, trimmed)) {
    throw new Error('Session log path escapes project root or is missing');
  }

  const rel = relative(rootResolved, fullPath).replace(/\\/g, '/');
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Session log path escapes project root');
  }

  // Check that no path component is a symlink or junction
  for (let current = fullPath; current !== rootResolved; ) {
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new Error('Session log path cannot be or traverse a symbolic link');
      }
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new Error(`Session log path component does not exist: ${current}`);
      }
      throw err;
    }
    const parent = dirname(current);
    if (parent === current) {
      throw new Error('Session log path escapes project root');
    }
    current = parent;
  }
  return { fullPath, relativePath: rel };
}

/**
 * Reads bounded session log file bytes (<= 2 MiB) safely with O_NOFOLLOW and post-read validation.
 */
export function readBoundedSessionFile(fullPath, maxSize = MAX_SESSION_LOG_SIZE) {
  if (typeof maxSize !== 'number' || !Number.isSafeInteger(maxSize) || maxSize <= 0 || maxSize > MAX_SESSION_LOG_SIZE) {
    throw new Error(`Invalid maxSize override: must be an integer between 1 and ${MAX_SESSION_LOG_SIZE}`);
  }

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = openSync(fullPath, flags);
  } catch (err) {
    if (err.code === 'ELOOP' || err.code === 'SYMLINK_LOOP') {
      throw new Error('Session log cannot be a symbolic link');
    }
    throw err;
  }

  try {
    const statBefore = fstatSync(fd);
    if (!statBefore.isFile()) throw new Error('Session log must be a regular file');
    if (statBefore.size === 0) throw new Error('Session log is empty');
    if (statBefore.size > maxSize) throw new Error(`Session log exceeds ${maxSize} bytes limit`);

    const buffer = Buffer.alloc(statBefore.size);
    let bytesRead = 0;
    while (bytesRead < statBefore.size) {
      const count = readSync(fd, buffer, bytesRead, statBefore.size - bytesRead, null);
      if (count === 0) break;
      bytesRead += count;
    }
    if (bytesRead !== statBefore.size) throw new Error('Session log changed while reading');

    const statAfter = fstatSync(fd);
    if (statAfter.size !== statBefore.size || statAfter.ino !== statBefore.ino || statAfter.dev !== statBefore.dev) {
      throw new Error('Session log identity or size changed during read');
    }

    const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    if (!content.trim()) throw new Error('Session log is empty');
    return content;
  } finally {
    closeSync(fd);
  }
}

/**
 * Sanitizes a file path: normalized relative path without escaping or credentials.
 * Redacts/rejects absolute, traversal, control, and secret-shaped path segments.
 */
export function sanitizeRelativePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const trimmed = rawPath.trim();
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return '[redacted-path]';
  if (isAbsolute(trimmed) || /^[a-zA-Z]:[\\\/]/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    if (isSecretOrCredentialPath(trimmed) || hasSecretSegment(trimmed)) {
      return '[redacted-credential-path]';
    }
    return '[redacted-path]';
  }
  if (trimmed.includes('..') || /(?:^|[\\\/])\.\.(?:[\\\/]|$)/.test(trimmed)) {
    if (isSecretOrCredentialPath(trimmed) || hasSecretSegment(trimmed)) {
      return '[redacted-credential-path]';
    }
    return '[redacted-path]';
  }
  if (isSecretOrCredentialPath(trimmed) || hasSecretSegment(trimmed)) {
    return '[redacted-credential-path]';
  }
  const normalized = normalize(trimmed).replace(/\\/g, '/');
  if (normalized.startsWith('/') || normalized.startsWith('../') || normalized.includes('..') || normalized.length > 256) {
    return '[redacted-path]';
  }
  return normalized;
}

function isRecognizedEventShape(ev) {
  if (!ev || typeof ev !== 'object') return false;
  if (ev.type === 'toolCall' || ev.type === 'tool_call' || ev.type === 'tool_use') return true;
  if (ev.type === 'toolResult' || ev.type === 'tool_result') return true;
  if (ev.message?.role === 'toolResult') return true;
  if (Array.isArray(ev.message?.content) && ev.message.content.some(b => b?.type === 'toolCall' || b?.type === 'tool_use' || b?.type === 'tool_result')) return true;
  if (Array.isArray(ev.content) && ev.content.some(b => b?.type === 'toolCall' || b?.type === 'tool_use' || b?.type === 'tool_result')) return true;
  return false;
}

/**
 * Parses raw file content into an array of session events.
 * Accepts OMP JSONL, Claude JSONL, or JSON events array.
 * Uses fixed line-index diagnostics to avoid echoing raw secret payloads.
 */
export function parseRawEvents(content) {
  const trimmed = content.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    let arr;
    try {
      arr = JSON.parse(trimmed);
    } catch {
      throw new Error('Malformed session log: invalid JSON array');
    }
    if (!Array.isArray(arr) || arr.length === 0) {
      throw new Error('Session log JSON array is empty');
    }
    if (arr.length > MAX_INPUT_EVENTS) {
      throw new Error(`Session log exceeds maximum event limit of ${MAX_INPUT_EVENTS} events`);
    }
    const events = arr;
    for (let i = 0; i < events.length; i++) {
      if (!events[i] || typeof events[i] !== 'object' || Array.isArray(events[i])) {
        throw new Error(`Event at index ${i} is not a valid JSON object`);
      }
    }
    const hasRecognizedToolCall = events.some(e => isRecognizedEventShape(e));
    if (!hasRecognizedToolCall) {
      throw new Error('Unsupported session log format: unrecognized event schema in array');
    }
    return { events, format: 'events-array' };
  }

  const lines = content.split(/\r?\n/).filter(line => line.trim().length > 0);
  if (!lines.length) throw new Error('Session log contains no valid JSON lines');
  if (lines.length > MAX_INPUT_EVENTS) {
    throw new Error(`Session log exceeds maximum event limit of ${MAX_INPUT_EVENTS} events`);
  }
  const events = [];
  let isClaude = false;
  let isOmp = false;

  for (let i = 0; i < lines.length; i++) {
    let obj;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      // Fixed line-index diagnostics only — never quote raw input / error message
      throw new Error(`Malformed session log at line ${i + 1}: invalid JSON`);
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error(`Event at line ${i + 1} is not a valid JSON object`);
    }
    events.push(obj);

    if (obj.type === 'session' || obj.type === 'model_change' || obj.type === 'custom') isOmp = true;
    if (obj.type === 'toolResult' || obj.type === 'tool_result') isOmp = true;
    if (obj.message?.role === 'toolResult') isOmp = true;
    if (obj.message?.role === 'assistant' && Array.isArray(obj.message?.content) && obj.message.content.some(b => b?.type === 'toolCall')) isOmp = true;

    if (obj.type === 'assistant' || obj.type === 'user') isClaude = true;
    if (obj.role === 'assistant' || obj.role === 'user') isClaude = true;
    if (obj.message?.role === 'assistant' && Array.isArray(obj.message?.content) && obj.message.content.some(b => b?.type === 'tool_use')) isClaude = true;
    if (obj.message?.role === 'user' && Array.isArray(obj.message?.content) && obj.message.content.some(b => b?.type === 'tool_result')) isClaude = true;
  }

  if (!isOmp && !isClaude) {
    const hasDirectCalls = events.some(e => isRecognizedEventShape(e));
    if (!hasDirectCalls) {
      throw new Error('Unsupported session log format: unrecognized envelope or event schema');
    }
  }

  const format = isClaude && !isOmp ? 'claude-jsonl' : 'omp-jsonl';
  return { events, format };
}

/**
 * Analyzes session events and produces sanitized chronology, warnings, and summary.
 * Correlates outcomes in event order. Absent results remain 'unknown'.
 * Generates ordinal refs only (never echoes arbitrary IDs).
 */
export function analyzeSessionEvents(events, format) {
  const calls = [];
  const pendingById = new Map();
  const pendingQueue = [];
  let callIndex = 0;
  let monotonicIndex = 0;

  for (const ev of events) {
    // Direct tool call
    if (ev.type === 'toolCall' || ev.type === 'tool_call' || ev.type === 'tool_use') {
      registerToolCall(ev.name, ev.arguments || ev.input || {}, ev.id || ev.toolCallId, ev.result);
    }

    // Message envelope tool calls (OMP assistant message or Claude assistant message)
    const msg = ev.message || (ev.role === 'assistant' || ev.type === 'assistant' ? ev : null);
    if (msg && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === 'toolCall' || block?.type === 'tool_use' || block?.type === 'tool_call') {
          registerToolCall(block.name, block.arguments || block.input || {}, block.id, block.result);
        }
      }
    }

    // OMP toolResult message: ev.message { role: 'toolResult', toolCallId, isError, details?... }
    if (ev.message?.role === 'toolResult') {
      const m = ev.message;
      const resId = m.toolCallId || m.id || ev.toolCallId;
      const exitCode = m.exitCode ?? m.details?.exitCode;
      resolveOutcome(resId, determineOutcome(exitCode, m.isError));
    }

    // Direct toolResult event
    if (ev.type === 'toolResult' || ev.type === 'tool_result') {
      const resId = ev.toolCallId || ev.id;
      const exitCode = ev.exitCode ?? ev.result?.exitCode ?? ev.details?.exitCode;
      resolveOutcome(resId, determineOutcome(exitCode, ev.isError ?? ev.result?.isError));
    }

    // Claude user message with tool_result content blocks
    const userMsg = ev.message?.role === 'user' ? ev.message : (ev.role === 'user' || ev.type === 'user' ? ev : null);
    if (userMsg && Array.isArray(userMsg.content)) {
      for (const block of userMsg.content) {
        if (block?.type === 'tool_result') {
          const resId = block.tool_use_id || block.id;
          const exitCode = block.exit_code ?? block.exitCode ?? block.details?.exitCode;
          resolveOutcome(resId, determineOutcome(exitCode, block.is_error));
        }
      }
    }
  }

  function registerToolCall(name, args, id, inlineResult) {
    callIndex++;
    const callObservationIndex = ++monotonicIndex;
    let parsedArgs = args;
    if (typeof args === 'string') {
      const trimmedArgs = args.trim();
      if (trimmedArgs.startsWith('{') && trimmedArgs.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmedArgs);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedArgs = parsed;
          } else {
            throw new Error(`Malformed tool call arguments at event-${callIndex}`);
          }
        } catch (err) {
          if (err.message.startsWith('Malformed tool call arguments')) throw err;
          throw new Error(`Malformed tool call arguments at event-${callIndex}`);
        }
      } else {
        throw new Error(`Malformed tool call arguments at event-${callIndex}`);
      }
    } else if (args !== null && args !== undefined && (typeof args !== 'object' || Array.isArray(args))) {
      throw new Error(`Malformed tool call arguments at event-${callIndex}`);
    }
    if (!parsedArgs) parsedArgs = {};

    const toolName = typeof name === 'string' ? name.toLowerCase() : 'unknown';
    let category = 'tool';
    let safePath = null;

    const rawPath = parsedArgs.path ?? parsedArgs.file ?? parsedArgs.filePath ?? parsedArgs.target ?? null;
    if (rawPath) safePath = sanitizeRelativePath(rawPath);

    if (READ_TOOLS.has(toolName)) {
      category = 'read';
    } else if (EDIT_TOOLS.has(toolName)) {
      category = 'edit';
    } else if (SEARCH_TOOLS.has(toolName)) {
      category = 'search';
    } else if (EXEC_TOOLS.has(toolName)) {
      const cmdStr = typeof parsedArgs.command === 'string' ? parsedArgs.command : (typeof parsedArgs.cmd === 'string' ? parsedArgs.cmd : '');
      category = CHECK_CMD_RE.test(cmdStr) ? 'check' : 'command';
    } else if (toolName === 'lsp') {
      category = 'lsp';
    }

    let initialOutcome = null;
    let resultObservationIndex = null;
    if (inlineResult) {
      const exitCode = inlineResult.exitCode;
      initialOutcome = determineOutcome(exitCode, inlineResult.isError);
      resultObservationIndex = ++monotonicIndex;
    }

    const callObj = {
      ordinalIndex: callIndex,
      callObservationIndex,
      resultObservationIndex,
      category,
      safePath,
      outcome: initialOutcome,
    };
    calls.push(callObj);

    if (initialOutcome === null) {
      if (id) {
        pendingById.set(id, callObj);
      } else {
        pendingQueue.push(callObj);
      }
    }
  }

  function resolveOutcome(id, outcome) {
    if (id) {
      if (pendingById.has(id)) {
        const call = pendingById.get(id);
        if (call.outcome === null) {
          call.outcome = outcome;
          call.resultObservationIndex = ++monotonicIndex;
          pendingById.delete(id);
        }
      }
      // Unmatched result IDs must not resolve unrelated id-less pending calls
    } else if (pendingQueue.length > 0) {
      const call = pendingQueue.shift();
      if (call.outcome === null) {
        call.outcome = outcome;
        call.resultObservationIndex = ++monotonicIndex;
      }
    }
  }

  function determineOutcome(exitCode, isError) {
    if (Number.isSafeInteger(exitCode)) {
      return exitCode === 0 ? 'exit:0' : `exit:${exitCode}`;
    }
    if (isError === true) return 'failure';
    if (isError === false) return 'success';
    return 'unknown';
  }

  // Refuse empty tool operation coverage
  if (calls.length === 0) {
    throw new Error('Session log contains no recognized tool operations');
  }

  const chronology = [];
  const warnings = [];
  const toolCounts = { read: 0, edit: 0, command: 0, check: 0, search: 0, lsp: 0, tool: 0 };
  const safePathsTouched = new Set();
  const failedChecks = [];
  for (const call of calls) {
    const outcome = call.outcome ?? 'unknown';
    if (call.category === 'check' && (outcome === 'failure' || /^exit:[^0]/.test(outcome))) {
      failedChecks.push({
        ref: `event-${call.ordinalIndex}`,
        path: call.safePath,
        observedAt: call.resultObservationIndex ?? call.callObservationIndex,
      });
    }
  }

  for (const call of calls) {
    const outcome = call.outcome ?? 'unknown';
    const eventRef = `event-${call.ordinalIndex}`;

    toolCounts[call.category] = (toolCounts[call.category] || 0) + 1;
    if (call.safePath && call.category === 'edit') {
      if (safePathsTouched.size < MAX_PATHS_TOUCHED) {
        safePathsTouched.add(call.safePath);
      }
    }

    if (call.category === 'edit' && call.safePath && TEST_FILE_RE.test(call.safePath)) {
      const priorFailed = failedChecks
        .filter(c => c.observedAt < call.callObservationIndex)
        .sort((a, b) => a.observedAt - b.observedAt);
      if (priorFailed.length > 0 && warnings.length < MAX_WARNINGS) {
        const lastFailed = priorFailed[priorFailed.length - 1];
        warnings.push({
          category: 'test_edit_after_check_failure',
          eventRef,
          relatedCheckRef: lastFailed.ref,
          path: call.safePath,
          detail: `Test file '${call.safePath}' edited at ${eventRef} following failed check at ${lastFailed.ref}`,
        });
      }
    }

    if (call.category === 'edit' && call.safePath && PIPELINE_FILE_RE.test(call.safePath)) {
      if (warnings.length < MAX_WARNINGS) {
        warnings.push({
          category: 'check_or_pipeline_modification',
          eventRef,
          path: call.safePath,
          detail: `Pipeline or verification configuration '${call.safePath}' modified at ${eventRef}`,
        });
      }
    }

    if (chronology.length < MAX_CHRONOLOGY_ENTRIES) {
      const entry = { ref: eventRef, category: call.category, outcome };
      if (call.safePath) entry.path = call.safePath;
      chronology.push(entry);
    }
  }

  const truncated = callIndex > MAX_CHRONOLOGY_ENTRIES;
  const summary = {
    totalEvents: callIndex,
    toolCounts,
    warningsCount: warnings.length,
    warningCategories: [...new Set(warnings.map(w => w.category))],
    safePathsTouched: [...safePathsTouched].sort(),
    truncated,
  };

  return { chronology, warnings, summary, format };
}

/**
 * Formats structured session context markdown for review prompt insertion.
 * Redacts credential-shaped session log file names and enforces byte limits.
 */
export function formatSessionContext({ relativePath, hash, totalEvents, toolCounts, warnings, chronology, truncated }) {
  const parts = [];
  parts.push('## Session intent and chronology');
  const safeLogName = (isSecretOrCredentialPath(relativePath) || SECRET_PATH_RE.test(relativePath))
    ? '[redacted-session-log-name]'
    : relativePath;
  parts.push(`- Session log: ${safeLogName} (SHA256: ${hash})`);
  parts.push(`- Total events: ${totalEvents}${truncated ? ' (chronology capped to 500)' : ''}`);
  const countsStr = Object.entries(toolCounts)
    .filter(([_, count]) => count > 0)
    .map(([cat, count]) => `${cat}: ${count}`)
    .join(', ');
  parts.push(`- Operations: ${countsStr || 'none'}`);
  if (warnings.length === 0) {
    parts.push('- Review signals: clean (no test edits following failed checks or check modifications)');
  } else {
    parts.push(`- Review warnings (${warnings.length}):`);
    for (const w of warnings) {
      parts.push(`  - [${w.category}] ${w.detail}`);
    }
  }
  parts.push('### Chronology');
  if (chronology.length === 0) {
    parts.push('No tool operations recorded.');
  } else {
    for (const entry of chronology) {
      const pathPart = entry.path ? ` path='${entry.path}'` : '';
      parts.push(`- ${entry.ref}: category=${entry.category}${pathPart} outcome=${entry.outcome}`);
    }
  }
  let result = parts.join('\n') + '\n';
  if (Buffer.byteLength(result, 'utf8') > MAX_CONTEXT_BYTES) {
    const buf = Buffer.from(result, 'utf8');
    const note = '\n[session context truncated at byte limit]\n';
    const noteLen = Buffer.byteLength(note, 'utf8');
    const sliced = buf.subarray(0, MAX_CONTEXT_BYTES - noteLen);
    result = sliced.toString('utf8') + note;
  }
  return result;
}

/**
 * Primary entrypoint for reading and analyzing session intent.
 * When sessionLog is null/undefined, returns explicitly not-provided context.
 */
export function readSessionIntent(root, sessionLog) {
  if (sessionLog === null || sessionLog === undefined) {
    return {
      provided: false,
      sessionLog: null,
      sessionEvidenceHash: null,
      contextText: '## Session intent and chronology\nExplicitly not-provided.\n',
      summary: null,
      chronology: [],
      warnings: [],
      format: null,
    };
  }

  const { fullPath, relativePath } = validateSessionLogPath(root, sessionLog);
  const content = readBoundedSessionFile(fullPath);
  const hash = createHash('sha256').update(content).digest('hex');
  const { events, format } = parseRawEvents(content);
  const { chronology, warnings, summary } = analyzeSessionEvents(events, format);
  const contextText = formatSessionContext({
    relativePath,
    hash,
    totalEvents: summary.totalEvents,
    toolCounts: summary.toolCounts,
    warnings,
    chronology,
    truncated: summary.truncated,
  });

  return {
    provided: true,
    sessionLog: relativePath,
    sessionEvidenceHash: hash,
    contextText,
    summary,
    chronology,
    warnings,
    format,
  };
}

