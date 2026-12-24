import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { acquireLock } from '../workflow-core.mjs';
import { redactText } from '../daily-mcp-hindsight-proxy.mjs';
import { isSecretOrCredentialPath } from '../worktree-snapshot.mjs';
import { checkedPath, readBounded, taskId, validateContract, snapshotScopedFiles, workspace, runTaskCheck } from './claims.mjs';
import { extractAgentPolicy, loadEffectiveConfig } from './config.mjs';

const dir = '.workflow/factory';
const limit = 256 * 1024;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const file = task => `${dir}/${taskId(task)}.json`;
const positive = /^(?:принимаю|принято|подтверждаю|одобряю|да|вс[её] (?:ок|окей|хорошо|верно)|ок(?:ей)?|ok(?:ay)?|yes|accept(?:ed)?|approve(?:d)?|i accept)[.!]?$/iu;

function requireValue(condition, code = 'INVALID_INPUT') {
  if (!condition) throw Object.assign(new Error(code), { code });
}
function text(value) {
  requireValue(typeof value === 'string' && value.trim() && value.length <= 2048 && !/[\x00-\x1f]/.test(value));
  requireValue(redactText(value) === value, 'SECRET');
  return value.trim();
}
function list(values, max = 32) {
  requireValue(Array.isArray(values) && values.length <= max);
  return values.map(text);
}
function read(root, rel, size = limit) {
  requireValue(!isSecretOrCredentialPath(rel), 'EPATH');
  const { body } = readBounded(root, rel, size, true);
  return JSON.parse(body.toString('utf8'));
}
function load(root, task) {
  const { checksum, ...state } = read(root, file(task));
  requireValue(state.task === task && state.root === root && checksum === digest(state), 'INVALID_STATE');
  return state;
}
function save(root, state) {
  const bytes = JSON.stringify({ ...state, checksum: digest(state) });
  requireValue(Buffer.byteLength(bytes) <= limit, 'EBOUNDS');
  const path = checkedPath(root, file(state.task), true);
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
  renameSync(temp, path);
}
function snapshot(state) {
  for (const path of state.contract.files) checkedPath(state.root, path, true);
  return snapshotScopedFiles(state.root, state.contract.files, state.identities);
}
function current(state) {
  return digest(snapshot(state)) === state.product;
}
function recall(root, goal, cfg) {
  if (!cfg.learning.enabled || cfg.learning.maxRecalledLessons <= 0) return [];
  const matches = [];
  const words = new Set(goal.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu));
  for (const name of readdirSync(join(root, dir))) {
    if (!name.endsWith('.json')) continue;
    try {
      const s = load(root, name.slice(0, -5));
      if (s.phase !== 'accepted' || !s.lesson) continue;
      const tokens = `${s.goal} ${s.lesson}`.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu);
      const score = [...new Set(tokens)].filter(token => words.has(token)).length;
      const validFiles = cfg.learning.verifyLessonFilesUnchanged ? current(s) : true;
      if (score && validFiles) matches.push({ task: s.task, lesson: s.lesson, receipt: s.receipt, score });
    } catch (error) {
      if (!['EPATH', 'ECONTRACT', 'ENOENT'].includes(error.code)) throw error;
    }
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, cfg.learning.maxRecalledLessons);
}
function collectStats(root, cfg) {
  const summary = {
    enabled: cfg.enabled,
    mode: cfg.mode,
    tasksTotal: 0,
    accepted: 0,
    inProgress: 0,
    blocked: 0,
    caughtBeforeAcceptance: 0,
    checksPassed: 0,
    activeLessons: 0,
  };
  const directory = join(root, dir);
  if (!existsSync(directory)) return summary;
  for (const name of readdirSync(directory)) {
    if (!name.endsWith('.json')) continue;
    try {
      const s = load(root, name.slice(0, -5));
      summary.tasksTotal++;
      if (s.phase === 'accepted') summary.accepted++;
      else if (s.phase === 'blocked') summary.blocked++;
      else summary.inProgress++;
      if (Number.isInteger(s.attempts) && s.attempts > 0) summary.caughtBeforeAcceptance += s.attempts;
      if (Array.isArray(s.review?.checks)) {
        summary.checksPassed += s.review.checks.filter(c => c && c.passed).length;
      }
      if (s.phase === 'accepted' && s.lesson) {
        const fresh = cfg.learning.verifyLessonFilesUnchanged ? current(s) : true;
        if (fresh) summary.activeLessons++;
      }
    } catch (error) {
      if (!['EPATH', 'ECONTRACT', 'ENOENT'].includes(error.code)) throw error;
    }
  }
  return summary;
}
function plan(state, input, cfg) {
  const answers = list(input.answers);
  requireValue(answers.length === state.questions.length, 'UNANSWERED');
  const steps = list(input.steps);
  requireValue(steps.length && Array.isArray(input.requirements) && input.requirements.length && input.requirements.length <= 16);
  const requirements = input.requirements.map((r, i) => ({ id: `R${String(i + 1).padStart(2, '0')}`, text: text(r.text) }));
  const contract = { schemaVersion: 2, change: state.task, goal: state.goal, files: input.files,
    requirements: requirements.map(r => r.id), checks: input.requirements.map(r => r.check),
    acceptance: requirements.map((r, i) => ({ requirement: r.id, check: i + 1 })), invariants: [], budget: { attempts: cfg.execution.maxReviewAttempts, contextResets: 0 } };
  const identities = validateContract(state.root, contract);
  for (const value of [...contract.files, ...contract.checks.flat()]) text(value);
  Object.assign(state, { answers, steps, requirements, contract, identities, attempts: 0, phase: 'implement' });
  state.baseline = snapshot(state);
}
function review(state, input, cfg) {
  const summary = text(input.summary);
  const findings = list(input.findings);
  const before = snapshot(state);
  const checks = [];
  const deadline = Date.now() + cfg.execution.checkTimeoutMs;
  let failure = findings.length ? 'REVIEW_FINDINGS' : null;
  if (!failure && cfg.execution.requireActualChange && digest(before) === digest(state.baseline)) failure = 'NO_CHANGE';
  for (const [i, argv] of state.contract.checks.entries()) {
    if (failure) break;
    const remaining = deadline - Date.now();
    try {
      requireValue(remaining > 0, 'ETIMEOUT');
      const { durationMs } = runTaskCheck(state.root, argv, remaining);
      checks.push({ requirement: state.requirements[i].id, durationMs, passed: true });
    } catch (error) {
      failure = error.code ?? 'CHECK_FAILED';
      checks.push({ requirement: state.requirements[i].id, passed: false, error: failure });
    }
  }
  if (digest(before) !== digest(snapshot(state))) failure = 'PRODUCT_CHANGED';
  state.review = { summary, findings, checks, failure };
  if (failure) {
    if (++state.attempts >= state.contract.budget.attempts) state.phase = 'blocked';
    return failure;
  }
  state.phase = 'acceptance';
  state.product = digest(before);
  state.receipt = digest([state.task, state.contract, state.review, state.product, randomUUID()]);
  return null;
}
function reopen(state, reason) {
  state.phase = 'implement';
  state.feedback = reason;
  delete state.receipt;
  delete state.product;
  delete state.review;
}
function decide(state, input) {
  requireValue(input.receipt === state.receipt, 'WRONG_RECEIPT');
  const reply = text(input.reply);
  if (input.decision === 'revise') {
    requireValue(!positive.test(reply));
    reopen(state, reply);
    state.baseline = snapshot(state);
    state.attempts = 0;
    return;
  }
  requireValue(input.decision === 'accept' && positive.test(reply), 'EXPLICIT_APPROVAL_REQUIRED');
  state.lesson = text(input.lesson);
  state.phase = 'accepted';
  state.decision = { source: 'chat-reported', reply, at: new Date().toISOString() };
}
function transition(root, task, action, input, cfg) {
  const directory = checkedPath(root, dir, true);
  mkdirSync(directory, { recursive: true });
  const path = checkedPath(root, file(task), true);
  const policy = extractAgentPolicy(cfg);
  if (action !== 'status' && !cfg.enabled) {
    return {
      task,
      enabled: false,
      error: 'WORKFLOW_DISABLED',
      hint: 'Nullform Workflow is OFF. Run "nullform workflow on" or "/nullform workflow on" to re-enable.',
    };
  }
  if (action === 'start') {
    requireValue(!existsSync(path), 'TASK_EXISTS');
    const goal = text(input.goal);
    requireValue(goal.length <= 512);
    const state = { root, task, goal, questions: list(input.questions), phase: 'intake' };
    const lessons = recall(root, goal, cfg);
    save(root, state);
    return { task, phase: state.phase, questions: state.questions, lessons, policy };
  }
  const state = load(root, task);
  let error;
  if (state.phase === 'acceptance' && !current(state)) {
    reopen(state, 'STALE');
    error = 'STALE';
  } else if (action !== 'status') {
    const allowed = { intake: 'plan', implement: 'review', acceptance: 'decide' };
    requireValue(action === allowed[state.phase], 'WRONG_PHASE');
    if (action === 'plan') plan(state, input, cfg);
    if (action === 'review') error = review(state, input, cfg);
    if (action === 'decide') decide(state, input);
  }
  if (action !== 'status' || error) save(root, state);
  const { root: _root, identities: _ids, baseline: _baseline, contract, ...card } = state;
  return { ...card, error: error ?? undefined, files: contract?.files, checks: contract?.checks, enabled: cfg.enabled, policy };
}

export function main(argv, { cwd = process.cwd(), stdout = process.stdout, env = process.env, userHome } = {}) {
  let result;
  try {
    const [action, ...args] = argv;
    if (action === 'stats') {
      requireValue(args.length === 0);
      const root = workspace(cwd);
      const { config: cfg } = loadEffectiveConfig({ cwd: root, userHome, env });
      result = collectStats(root, cfg);
      stdout.write(`${JSON.stringify({ ...result, ok: true })}\n`);
      return 0;
    }
    const { values, tokens } = parseArgs({ args, tokens: true, options: { task: { type: 'string' }, input: { type: 'string' } } });
    requireValue(['start', 'plan', 'review', 'decide', 'status'].includes(action) && tokens.length === Object.keys(values).length);
    const root = workspace(cwd);
    const { config: cfg } = loadEffectiveConfig({ cwd: root, userHome, env });
    const task = taskId(values.task);
    requireValue((action === 'status') === (values.input === undefined));
    const input = values.input === undefined ? null : read(root, values.input, 65536);
    const release = acquireLock(root, 1500, 0);
    requireValue(release, 'BUSY');
    try { result = transition(root, task, action, input, cfg); } finally { release(); }
  } catch (error) {
    result = { error: error.code ?? 'INVALID_INPUT' };
  }
  stdout.write(`${JSON.stringify({ ...result, ok: !result.error })}\n`);
  return result.error ? 1 : 0;
}
