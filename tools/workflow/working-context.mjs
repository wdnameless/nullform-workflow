import { createHash } from 'node:crypto';

const SUMMARY_THRESHOLD = 8000;
const HEAD_CHARS = 2400;
const TAIL_CHARS = 1200;
const MAX_FAILURE_LINES = 12;
const MAX_FAILURE_LINE_CHARS = 200;
const MAX_FAILURE_CHARS = 1400;
const MAX_EXTRACT_LINES = 200;
const MAX_EXTRACT_CHARS = 30000;
const MAX_CHECKPOINTS = 32;
const MAX_CHOICES = 2048;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_TOOL = 'nullform_context';
const FAILURE_PATTERN = /\b(?:error|errors|failed|failure|failures|failing|exception|traceback|fatal|panic|assertion|assert|denied|refused|timeout|timed out)\b|exit (?:code|status) [1-9]|\b(?:ENOENT|EACCES|EPERM|ERR!)\b/i;

function callIdOf(message) {
  if (typeof message.toolCallId === 'string' && message.toolCallId.length > 0) return message.toolCallId;
  if (typeof message.id === 'string' && message.id.length > 0) return message.id;
  return null;
}

function idFor(callId, index) {
  const key = callId === null ? `index:${index}` : `call:${callId}`;
  return `ctx-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

function textOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  let text = '';
  for (const part of content) {
    if (!part || part.type !== 'text' || typeof part.text !== 'string') return null;
    text += part.text;
  }
  return text;
}

function isErrorResult(message) {
  if (message.isError === true || message.is_error === true) return true;
  if (message.error !== undefined && message.error !== null && message.error !== false) return true;
  if (message.status === 'error' || message.details?.status === 'error') return true;
  if (message.details?.isError === true) return true;
  const code = message.details?.exitCode;
  return code !== undefined && code !== null && code !== 0 && code !== '0' && code !== false;
}

function isReceipt(message) {
  const name = message.toolName ?? message.name;
  if (name === CONTROL_TOOL) return true;
  if (message.receipt !== undefined || message.details?.receipt !== undefined) return true;
  for (const value of [message.type, message.customType, message.kind, message.details?.kind, message.details?.type]) {
    if (typeof value === 'string' && /receipt/i.test(value)) return true;
  }
  return false;
}

function protectedReasonOf(message, text = textOf(message)) {
  if (isErrorResult(message)) return 'error';
  if (text === null) return 'non-text';
  if (isReceipt(message)) return 'receipt';
  return null;
}

function splitLines(text) {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function failureSnippet(omitted, firstLine) {
  const lines = omitted.split(/\r?\n/);
  const picked = [];
  let chars = 0;
  for (let index = 0; index < lines.length && picked.length < MAX_FAILURE_LINES; index++) {
    const line = lines[index];
    if (!FAILURE_PATTERN.test(line)) continue;
    const clipped = line.length > MAX_FAILURE_LINE_CHARS ? `${line.slice(0, MAX_FAILURE_LINE_CHARS)}…` : line;
    const row = `${firstLine + index}: ${clipped}`;
    if (chars + row.length + 1 > MAX_FAILURE_CHARS) break;
    picked.push(row);
    chars += row.length + 1;
  }
  return picked.length > 0 ? picked.join('\n') : 'none detected in omitted region';
}

function summarizeText(id, callId, text, lineCount) {
  const head = text.slice(0, HEAD_CHARS);
  const tail = text.slice(text.length - TAIL_CHARS);
  const omitted = text.slice(HEAD_CHARS, text.length - TAIL_CHARS);
  const omittedFirstLine = (head.match(/\n/g)?.length ?? 0) + 1;
  return [
    '[working-context summary]',
    `ID: ${id}`,
    `toolCallId: ${callId ?? '(none)'}`,
    `original: ${text.length} chars, ${lineCount} lines`,
    '--- head ---',
    head,
    `--- failures (omitted region begins at line ${omittedFirstLine}) ---`,
    failureSnippet(omitted, omittedFirstLine),
    '--- tail ---',
    tail,
    '--- end summary ---',
    `omitted: ${omitted.length} chars`,
    `nullform_context: pin/restore for full, drop to hide, extract by 1-based start/end (≤${MAX_EXTRACT_LINES} lines).`,
  ].join('\n');
}

function dropText(id, callId, chars, lineCount) {
  return `[working-context dropped: ${callId}, ${chars} chars, ${lineCount} lines]\nID: ${id}\nnullform_context: restore by id`;
}

function cloneWith(message, replacement, meta) {
  const content = Array.isArray(message.content) ? [{ type: 'text', text: replacement }] : replacement;
  return { ...message, content, workingContext: meta };
}

function intParam(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return Number(value);
  return null;
}

function nameProblem(name) {
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
    return `ERROR: checkpoint name must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ (got ${JSON.stringify(name)})`;
  }
  return null;
}

function choiceSummary(map) {
  let full = 0;
  let drop = 0;
  for (const mode of map.values()) {
    if (mode === 'drop') drop++;
    else full++;
  }
  return `${full} pinned, ${drop} dropped (${map.size} choices)`;
}

function unknownError(id) {
  return `ERROR: unknown result id ${JSON.stringify(id ?? null)}; project messages first and use the ID from a working-context summary or dropped receipt`;
}

function resolveResultId(store, id) {
  if (typeof id !== 'string' || id.length === 0) return null;
  if (store.results.has(id)) return id;
  return store.alias.get(id) ?? null;
}

function lookupResult(store, id) {
  const resolved = resolveResultId(store, id);
  if (resolved === null) return { error: unknownError(id) };
  const entry = store.results.get(resolved);
  if (!entry) return { error: unknownError(id) };
  return { resolved, entry, message: entry.message };
}

function describeResultState(store, message, id) {
  const reason = protectedReasonOf(message);
  if (reason !== null) return `protected (${reason}): always shown verbatim`;
  const choice = store.choices.get(id);
  if (choice === 'full') return 'pinned: full result on next projection';
  if (choice === 'drop') return 'dropped: minimal placeholder on next projection';
  const text = textOf(message);
  return text !== null && text.length > SUMMARY_THRESHOLD ? 'auto-summarized on projection' : 'full: below summary threshold';
}

function projectMessages(store, messages) {
  if (!Array.isArray(messages)) throw new TypeError('project expects an array of messages');
  store.results.clear();
  store.alias.clear();
  const out = new Array(messages.length);
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    out[index] = message;
    if (!message || typeof message !== 'object' || message.role !== 'toolResult') continue;
    const callId = callIdOf(message);
    const id = idFor(callId, index);
    if (!store.results.has(id)) store.results.set(id, { message, toolCallId: callId });
    if (callId !== null && !store.alias.has(callId)) store.alias.set(callId, id);
    const choice = store.choices.get(id);
    if (choice === 'full') continue;
    const text = textOf(message);
    if (protectedReasonOf(message, text) !== null || (!choice && text.length <= SUMMARY_THRESHOLD)) continue;
    const lineCount = splitLines(text).length;
    if (choice === 'drop') {
      out[index] = cloneWith(message, dropText(id, callId, text.length, lineCount), {
        id, toolCallId: callId, mode: 'dropped', originalChars: text.length, originalLines: lineCount,
      });
      continue;
    }
    if (text.length > SUMMARY_THRESHOLD) {
      out[index] = cloneWith(message, summarizeText(id, callId, text, lineCount), {
        id, toolCallId: callId, mode: 'summarized', originalChars: text.length, originalLines: lineCount,
      });
    }
  }
  return out;
}

function inspectResult(store, id) {
  if (id === undefined) {
    const rows = [];
    for (const [key, { message }] of store.results) {
      if (rows.length >= 50) break;
      if (store.choices.has(key) || textOf(message)?.length > SUMMARY_THRESHOLD) rows.push(`${key}: ${describeResultState(store, message, key)}`);
    }
    return [`${store.results.size} results; ${choiceSummary(store.choices)}; checkpoints: ${[...store.checkpoints.keys()].join(', ')}`, ...rows].join('\n');
  }
  const found = lookupResult(store, id);
  if (found.error) return found.error;
  const { resolved, entry, message } = found;
  const text = textOf(message);
  const size = text === null ? 'non-text' : `${text.length} chars, ${splitLines(text).length} lines`;
  return [
    '[working-context inspect]',
    `ID: ${resolved}`,
    `toolCallId: ${entry.toolCallId ?? '(none)'}`,
    `tool: ${typeof message.toolName === 'string' ? message.toolName : '(unknown)'}`,
    `state: ${describeResultState(store, message, resolved)}`,
    `isError: ${isErrorResult(message) ? 'yes' : 'no'}`,
    `original: ${size}`,
    `choice: ${store.choices.get(resolved) ?? 'auto'}`,
  ].join('\n');
}

function setResultChoice(store, id, mode) {
  const found = lookupResult(store, id);
  if (found.error) return found.error;
  const { resolved, message } = found;
  const reason = protectedReasonOf(message);
  if (mode === 'drop') {
    if (reason !== null) return `ERROR: result ID ${resolved} is protected (${reason}) and cannot be dropped`;
    if (!store.choices.has(resolved) && store.choices.size >= MAX_CHOICES) return `ERROR: choice limit reached (${MAX_CHOICES})`;
    store.choices.set(resolved, 'drop');
    return `Dropped ID: ${resolved} — minimized on the next projection. Restore with nullform_context pin, restore, or extract.`;
  }
  if (reason !== null) return `ID: ${resolved} is protected (${reason}) and is always shown verbatim; no pin is needed.`;
  if (!store.choices.has(resolved) && store.choices.size >= MAX_CHOICES) return `ERROR: choice limit reached (${MAX_CHOICES})`;
  store.choices.set(resolved, 'full');
  return `Pinned ID: ${resolved} — the full result will be shown on the next projection.`;
}

function extractResult(store, params) {
  const found = lookupResult(store, params.id);
  if (found.error) return found.error;
  const { resolved, entry, message } = found;
  const text = textOf(message);
  if (text === null) return `ERROR: result ID ${resolved} has non-text content and cannot be extracted as lines`;
  const lines = splitLines(text);
  const start = params.start === undefined ? 1 : intParam(params.start);
  const end = intParam(params.end);
  if (start === null || start < 1) return `ERROR: extract requires a 1-based integer start (got ${JSON.stringify(params.start ?? null)})`;
  if (end === null) return `ERROR: extract requires an integer end >= start (got ${JSON.stringify(params.end ?? null)})`;
  if (end < start) return `ERROR: extract end (${end}) must be >= start (${start})`;
  if (end - start + 1 > MAX_EXTRACT_LINES) return `ERROR: extract range ${start}-${end} exceeds the ${MAX_EXTRACT_LINES}-line bound; request a narrower range`;
  if (lines.length === 0) return `ERROR: result ID ${resolved} has no lines to extract`;
  if (start > lines.length) return `ERROR: extract start (${start}) is beyond the result length (${lines.length} lines)`;
  const effectiveEnd = Math.min(end, lines.length);
  const header = `[working-context extract | ID: ${resolved} | toolCallId: ${entry.toolCallId ?? '(none)'} | lines ${start}-${effectiveEnd} of ${lines.length}${effectiveEnd < end ? ` (requested end ${end} clamped)` : ''}]`;
  const body = [];
  let chars = 0;
  let truncated = false;
  for (let line = start; line <= effectiveEnd; line++) {
    const row = `${line}: ${lines[line - 1]}`;
    if (chars + row.length + 1 > MAX_EXTRACT_CHARS) {
      const room = MAX_EXTRACT_CHARS - chars - 16;
      if (room > 0) body.push(`${row.slice(0, room)}…[truncated]`);
      truncated = true;
      break;
    }
    body.push(row);
    chars += row.length + 1;
  }
  if (truncated) body.push(`[output truncated at ${MAX_EXTRACT_CHARS} chars; request a narrower range]`);
  return [header, ...body].join('\n');
}

function saveCheckpoint(store, name) {
  const problem = nameProblem(name);
  if (problem !== null) return problem;
  if (!store.checkpoints.has(name) && store.checkpoints.size >= MAX_CHECKPOINTS) {
    return `ERROR: checkpoint limit reached (${MAX_CHECKPOINTS}); overwrite an existing checkpoint or restore one first`;
  }
  store.checkpoints.set(name, new Map(store.choices));
  return `Checkpoint "${name}" saved: ${choiceSummary(store.choices)}. Only projection choices are stored; restore with nullform_context {"action":"restore","name":"${name}"}.`;
}

function restoreContext(store, params) {
  if (params.name !== undefined) {
    const problem = nameProblem(params.name);
    if (problem !== null) return problem;
    const snapshot = store.checkpoints.get(params.name);
    if (!snapshot) {
      const names = [...store.checkpoints.keys()];
      return `ERROR: unknown checkpoint ${JSON.stringify(params.name)}; available: ${names.length > 0 ? names.join(', ') : '(none)'}`;
    }
    store.choices.clear();
    for (const [id, mode] of snapshot) store.choices.set(id, mode);
    return `Restored checkpoint "${params.name}": ${choiceSummary(store.choices)}. Applies on the next projection.`;
  }
  if (params.id !== undefined) {
    const resolved = resolveResultId(store, params.id);
    if (resolved === null) return unknownError(params.id);
    if (!store.choices.has(resolved) && store.choices.size >= MAX_CHOICES) return `ERROR: choice limit reached (${MAX_CHOICES})`;
    store.choices.set(resolved, 'full');
    return `Restored ID: ${resolved} — the full result will be shown on the next projection.`;
  }
  return 'ERROR: restore requires a checkpoint name or a result id';
}

export function createWorkingContext() {
  const store = {
    choices: new Map(),
    checkpoints: new Map(),
    results: new Map(),
    alias: new Map(),
  };

  function control(params) {
    if (!params || typeof params !== 'object') return 'ERROR: control expects an object with an action';
    switch (params.action) {
      case 'inspect':
        return inspectResult(store, params.id);
      case 'pin':
        return setResultChoice(store, params.id, 'full');
      case 'drop':
        return setResultChoice(store, params.id, 'drop');
      case 'extract':
        return extractResult(store, params);
      case 'checkpoint':
        return saveCheckpoint(store, params.name);
      case 'restore':
        return restoreContext(store, params);
      default:
        return `ERROR: unknown action ${JSON.stringify(params.action ?? null)}; expected inspect, pin, drop, extract, checkpoint, restore`;
    }
  }

  return { project: messages => projectMessages(store, messages), control };
}
