import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AGENT_ROLE_IDS, emptyRoleAssignments, isValidModelSelector } from './agent-roles.mjs';

const SECRET_PATTERNS = [
  /-----BEGIN[ A-Z_-]*PRIVATE KEY-----/i,
  /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{10,})\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9._~+/-]{10,}\b/,
];

function containsSecret(text) {
  return SECRET_PATTERNS.some(re => re.test(text));
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXPORT_PARTS = new Set(['flows', 'notes', 'recent', 'health']);

export const PROJECT_CONFIG_NAME = '.nullform.json';
export const GLOBAL_CONFIG_REL = join('.nullform', 'config.json');

export const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: 1,
  enabled: true,
  mode: 'factory',
  language: 'auto',
  intake: Object.freeze({
    enabled: true,
    maxQuestions: 5,
    groupInSingleRound: true,
    skipWhenClear: true,
    proactiveCritique: true,
    warnOnImpossible: true,
    raiseToQualityStandard: true,
  }),
  coding: Object.freeze({
    commentsPolicy: 'none',
    allowDocstrings: false,
    forbidCommentedOutCode: true,
    solutionLadder: true,
    noUnrequestedDependencies: true,
    preserveUnrelatedEdits: true,
  }),
  execution: Object.freeze({
    maxReviewAttempts: 3,
    checkTimeoutMs: 60000,
    requireActualChange: true,
    requireAcceptanceCard: true,
    delegation: 'native-first',
  }),
  review: Object.freeze({
    selfReviewRequired: true,
    adversarialMode: false,
    strictQualityGates: false,
    requireFrozenStageB: false,
    requireBlindOracle: false,
  }),
  learning: Object.freeze({
    enabled: true,
    requireExplicitHumanApproval: true,
    maxRecalledLessons: 5,
    verifyLessonFilesUnchanged: true,
  }),
  agents: Object.freeze({
    roles: Object.freeze(emptyRoleAssignments()),
  }),
  floorplan: Object.freeze({
    enabled: true,
    defaultInclude: Object.freeze(['flows', 'notes']),
  }),
  omp: Object.freeze({
    adaptiveExtension: true,
    profile: 'guided',
    contextProjection: true,
    autoCheckOnStop: true,
  }),
  safety: Object.freeze({
    confirmDestructiveGit: true,
    redactSecrets: true,
    forbidUnsolicitedPaidCalls: true,
    forbidSilentTestWeakening: true,
  }),
});

const FIELD_RULES = {
  schemaVersion: v => v === 1,
  enabled: v => typeof v === 'boolean',
  mode: v => ['factory', 'strict', 'lite'].includes(v),
  language: v => ['auto', 'ru', 'en'].includes(v),
  'intake.enabled': v => typeof v === 'boolean',
  'intake.maxQuestions': v => Number.isInteger(v) && v >= 0 && v <= 20,
  'intake.groupInSingleRound': v => typeof v === 'boolean',
  'intake.skipWhenClear': v => typeof v === 'boolean',
  'intake.proactiveCritique': v => typeof v === 'boolean',
  'intake.warnOnImpossible': v => typeof v === 'boolean',
  'intake.raiseToQualityStandard': v => typeof v === 'boolean',
  'coding.commentsPolicy': v => ['none', 'why-only', 'standard'].includes(v),
  'coding.allowDocstrings': v => typeof v === 'boolean',
  'coding.forbidCommentedOutCode': v => typeof v === 'boolean',
  'coding.solutionLadder': v => typeof v === 'boolean',
  'coding.noUnrequestedDependencies': v => typeof v === 'boolean',
  'coding.preserveUnrelatedEdits': v => typeof v === 'boolean',
  'execution.maxReviewAttempts': v => Number.isInteger(v) && v >= 1 && v <= 10,
  'execution.checkTimeoutMs': v => Number.isInteger(v) && v >= 5000 && v <= 600000,
  'execution.requireActualChange': v => typeof v === 'boolean',
  'execution.requireAcceptanceCard': v => typeof v === 'boolean',
  'execution.delegation': v => ['native-first', 'single-agent', 'worktrees'].includes(v),
  'review.selfReviewRequired': v => typeof v === 'boolean',
  'review.adversarialMode': v => typeof v === 'boolean',
  'review.strictQualityGates': v => typeof v === 'boolean',
  'review.requireFrozenStageB': v => typeof v === 'boolean',
  'review.requireBlindOracle': v => typeof v === 'boolean',
  'learning.enabled': v => typeof v === 'boolean',
  'learning.requireExplicitHumanApproval': v => typeof v === 'boolean',
  'learning.maxRecalledLessons': v => Number.isInteger(v) && v >= 0 && v <= 20,
  'learning.verifyLessonFilesUnchanged': v => typeof v === 'boolean',
  'floorplan.enabled': v => typeof v === 'boolean',
  'floorplan.defaultInclude': v => Array.isArray(v) && v.every(item => EXPORT_PARTS.has(item)),
  'omp.adaptiveExtension': v => typeof v === 'boolean',
  'omp.profile': v => ['auto', 'guided', 'autonomous', 'strict'].includes(v),
  'omp.contextProjection': v => typeof v === 'boolean',
  'omp.autoCheckOnStop': v => typeof v === 'boolean',
  'safety.confirmDestructiveGit': v => typeof v === 'boolean',
  'safety.redactSecrets': v => typeof v === 'boolean',
  'safety.forbidUnsolicitedPaidCalls': v => typeof v === 'boolean',
  'safety.forbidSilentTestWeakening': v => typeof v === 'boolean',
};

const SECTIONS = new Set(['intake', 'coding', 'execution', 'review', 'learning', 'agents', 'floorplan', 'omp', 'safety']);
const ROLE_FIELD_RULES = Object.fromEntries(AGENT_ROLE_IDS.map((id) => [`agents.roles.${id}`, isValidModelSelector]));

function ruleFor(dotPath) {
  if (Object.hasOwn(FIELD_RULES, dotPath)) return FIELD_RULES[dotPath];
  if (Object.hasOwn(ROLE_FIELD_RULES, dotPath)) return ROLE_FIELD_RULES[dotPath];
}

function isPlain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneDefault() {
  return structuredClone(DEFAULT_CONFIG);
}

export function resolveConfigUserHome(userHome, env = process.env) {
  const raw = userHome || env.NULLFORM_USER_HOME || env.USERPROFILE || env.HOME || homedir();
  return resolve(raw);
}

export function getGlobalConfigPath(userHome, env = process.env) {
  return join(resolveConfigUserHome(userHome, env), GLOBAL_CONFIG_REL);
}

export function getProjectConfigPath(cwd = process.cwd()) {
  return join(resolve(cwd), PROJECT_CONFIG_NAME);
}

function validateAgentsSection(value, errors) {
  if (!isPlain(value)) {
    errors.push('agents must be an object');
    return;
  }
  for (const [key, roles] of Object.entries(value)) {
    if (key !== 'roles') {
      errors.push(`Unknown config field "agents.${key}"`);
      continue;
    }
    if (!isPlain(roles)) {
      errors.push('agents.roles must be an object');
      continue;
    }
    for (const [role, selector] of Object.entries(roles)) {
      if (!AGENT_ROLE_IDS.includes(role)) {
        errors.push(`Unknown config field "agents.roles.${role}"`);
        continue;
      }
      if (!isValidModelSelector(selector)) errors.push(`Invalid value for "agents.roles.${role}"`);
    }
  }
}

export function validateConfigObject(input, { allowPartial = true } = {}) {
  const errors = [];
  if (!isPlain(input)) return { ok: false, errors: ['Config must be a JSON object'] };
  for (const [key, value] of Object.entries(input)) {
    if (key === '$schema') {
      if (typeof value !== 'string') errors.push('$schema must be a string');
      continue;
    }
    if (key === 'agents') {
      validateAgentsSection(value, errors);
      continue;
    }
    if (SECTIONS.has(key)) {
      if (!isPlain(value)) {
        errors.push(`${key} must be an object`);
        continue;
      }
      for (const [subKey, subValue] of Object.entries(value)) {
        const path = `${key}.${subKey}`;
        const rule = FIELD_RULES[path];
        if (!rule) errors.push(`Unknown config field "${path}"`);
        else if (!rule(subValue)) errors.push(`Invalid value for "${path}"`);
      }
      continue;
    }
    const rule = Object.hasOwn(FIELD_RULES, key) && FIELD_RULES[key];
    if (!rule) errors.push(`Unknown config field "${key}"`);
    else if (!rule(value)) errors.push(`Invalid value for "${key}"`);
  }
  if (!allowPartial && input.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  const serialized = JSON.stringify(input);
  if (containsSecret(serialized)) errors.push('Config must not contain secrets or credentials');
  return { ok: errors.length === 0, errors };
}

function readConfigFile(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw Object.assign(new Error(`Malformed JSON in ${filePath}: ${err.message}`), { code: 'INVALID_CONFIG' });
  }
  const check = validateConfigObject(parsed, { allowPartial: true });
  if (!check.ok) {
    throw Object.assign(new Error(`Invalid config in ${filePath}: ${check.errors.join('; ')}`), { code: 'INVALID_CONFIG' });
  }
  return parsed;
}

function mergePlain(base, override) {
  if (!isPlain(base) || !isPlain(override)) return structuredClone(override);
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    out[key] = isPlain(value) && isPlain(out[key]) ? mergePlain(out[key], value) : structuredClone(value);
  }
  return out;
}

function mergeConfig(base, override) {
  if (!override) return base;
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    if (key === '$schema') continue;
    if (SECTIONS.has(key) && isPlain(value)) {
      out[key] = mergePlain(out[key] || {}, value);
    } else {
      out[key] = structuredClone(value);
    }
  }
  return out;
}

export function loadEffectiveConfig({ cwd = process.cwd(), userHome, env = process.env, includeGlobal = false } = {}) {
  const globalPath = getGlobalConfigPath(userHome, env);
  const projectPath = getProjectConfigPath(cwd);
  const globalCfg = readConfigFile(globalPath);
  const projectCfg = readConfigFile(projectPath);
  const personal = mergeConfig(cloneDefault(), globalCfg);
  return {
    config: mergeConfig(personal, projectCfg),
    ...(includeGlobal ? { globalConfig: personal } : {}),
    sources: {
      defaults: join(REPO_ROOT, 'templates', 'nullform.config.json'),
      global: { path: globalPath, exists: Boolean(globalCfg) },
      project: { path: projectPath, exists: Boolean(projectCfg) },
    },
  };
}

export function extractAgentPolicy(config) {
  return {
    enabled: config.enabled,
    mode: config.mode,
    language: config.language,
    commentsPolicy: config.coding.commentsPolicy,
    allowDocstrings: config.coding.allowDocstrings,
    forbidCommentedOutCode: config.coding.forbidCommentedOutCode,
    proactiveCritique: config.intake.proactiveCritique,
    warnOnImpossible: config.intake.warnOnImpossible,
    raiseToQualityStandard: config.intake.raiseToQualityStandard,
    adversarialMode: config.review.adversarialMode,
    strictQualityGates: config.review.strictQualityGates,
    roles: { ...config.agents.roles },
  };
}

export function writeConfigFile(filePath, data) {
  const check = validateConfigObject(data, { allowPartial: true });
  if (!check.ok) {
    throw Object.assign(new Error(`Invalid config: ${check.errors.join('; ')}`), { code: 'INVALID_CONFIG' });
  }
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  renameSync(temp, filePath);
  return filePath;
}

export function getConfigValue(config, dotPath) {
  const parts = String(dotPath || '').split('.').filter(Boolean);
  const path = parts.join('.');
  if (!parts.length || !ruleFor(path)) {
    throw Object.assign(new Error(`Unknown config key "${dotPath}"`), { code: 'UNKNOWN_KEY' });
  }
  let current = config;
  for (const part of parts) {
    if (current === null || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

export function parseTypedValue(raw, dotPath) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (dotPath === 'floorplan.defaultInclude') {
    if (trimmed.startsWith('[')) return JSON.parse(trimmed);
    return trimmed ? trimmed.split(',').map(s => s.trim()).filter(Boolean) : [];
  }
  return trimmed;
}

export function setConfigKey(filePath, dotPath, rawValue) {
  const rule = ruleFor(dotPath);
  if (!rule) {
    throw Object.assign(new Error(`Unknown config key "${dotPath}"`), { code: 'UNKNOWN_KEY' });
  }
  const value = parseTypedValue(rawValue, dotPath);
  if (!rule(value)) {
    throw Object.assign(new Error(`Invalid value for "${dotPath}"`), { code: 'INVALID_VALUE' });
  }
  const existing = existsSync(filePath) ? readConfigFile(filePath) : { schemaVersion: 1 };
  const next = structuredClone(existing);
  if (next.schemaVersion === undefined) next.schemaVersion = 1;
  const parts = dotPath.split('.');
  const previous = getConfigValue(next, dotPath);
  let current = next;
  for (let index = 0; index < parts.length - 1; index++) {
    if (!isPlain(current[parts[index]])) current[parts[index]] = {};
    current = current[parts[index]];
  }
  current[parts[parts.length - 1]] = value;
  writeConfigFile(filePath, next);
  return { filePath, key: dotPath, previous, value, config: next };
}

export function updateConfigFile(filePath, patch) {
  const check = validateConfigObject(patch, { allowPartial: true });
  if (!check.ok) {
    throw Object.assign(new Error(`Invalid config patch: ${check.errors.join('; ')}`), { code: 'INVALID_CONFIG' });
  }
  const existing = existsSync(filePath) ? readConfigFile(filePath) : { schemaVersion: 1 };
  const next = mergeConfig(existing, patch);
  if (next.schemaVersion === undefined) next.schemaVersion = 1;
  writeConfigFile(filePath, next);
  return next;
}

function parseConfigCliArgs(argv) {
  const opts = { _: [], scope: null, json: false, userHome: null, cwd: null, help: false, noOpen: false, port: 0, harness: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--global') opts.scope = 'global';
    else if (a === '--project') opts.scope = 'project';
    else if (a === '--json') opts.json = true;
    else if (a === '--no-open') opts.noOpen = true;
    else if (a === '--port') {
      const raw = argv[++i];
      const port = Number(raw);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port expects 0-65535');
      opts.port = port;
    }
    else if (a === '--harness') opts.harness = argv[++i] || null;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--user-home') opts.userHome = argv[++i];
    else if (a === '--root') opts.cwd = argv[++i];
    else if (a.startsWith('-')) throw new Error(`Unknown option "${a}"`);
    else opts._.push(a);
  }
  return opts;
}

function resolveTargetScope(opts, cwd, userHome, env) {
  const projectPath = getProjectConfigPath(cwd);
  const globalPath = getGlobalConfigPath(userHome, env);
  if (opts.scope === 'project') return { scope: 'project', path: projectPath };
  if (opts.scope === 'global') return { scope: 'global', path: globalPath };
  return existsSync(projectPath) ? { scope: 'project', path: projectPath } : { scope: 'global', path: globalPath };
}

function printConfigHelp(out) {
  out.write([
    'Usage: nullform config <command> [options]',
    '',
    'Commands:',
    '  show [--json]                               Show merged effective config and source paths',
    '  init [--global|--project] [--json]          Create full editable JSON config file',
    '  get <key> [--json]                          Read effective value (e.g. coding.commentsPolicy)',
    '  set <key> <value> [--global|--project]      Update a single validated config key',
    '  validate [--global|--project] [--json]      Validate config JSON and schema',
    '  reset [--global|--project] [--json]         Reset target config file to defaults',
    '  path [--global|--project] [--json]          Print resolved config file path(s)',
    '  ui [--project|--global] [--port N] [--no-open] Open local browser setup and role/model configurator',
    '',
  ].join('\n'));
}

export async function runConfigCli(argv = [], deps = {}) {
  const out = deps.stdout || process.stdout;
  const errOut = deps.stderr || process.stderr;
  const env = deps.env || process.env;
  let opts;
  try {
    opts = parseConfigCliArgs(argv);
  } catch (err) {
    errOut.write(`config error: ${err.message}\n`);
    return 2;
  }
  if (opts.help || opts._.length === 0) {
    printConfigHelp(out);
    return opts.help ? 0 : 2;
  }
  const cwd = opts.cwd || deps.cwd || process.cwd();
  const userHome = opts.userHome || deps.userHome;
  const cmd = opts._[0];

  try {
    if (cmd === 'show') {
      const loaded = loadEffectiveConfig({ cwd, userHome, env });
      out.write(`${JSON.stringify(loaded, null, 2)}\n`);
      return 0;
    }
    if (cmd === 'ui') {
      const { runSetupUiCommand } = await import('./setup-ui.mjs');
      return runSetupUiCommand({
        cwd,
        userHome,
        env,
        scope: opts.scope,
        port: opts.port,
        open: !opts.noOpen,
        defaultHarness: opts.harness,
        stdout: out,
        stderr: errOut,
      });
    }
    if (cmd === 'path') {
      const payload = {
        global: getGlobalConfigPath(userHome, env),
        project: getProjectConfigPath(cwd),
      };
      out.write(opts.json ? `${JSON.stringify(payload, null, 2)}\n` : `global:  ${payload.global}\nproject: ${payload.project}\n`);
      return 0;
    }
    if (cmd === 'init' || cmd === 'reset') {
      const target = opts.scope ? resolveTargetScope(opts, cwd, userHome, env) : { scope: 'project', path: getProjectConfigPath(cwd) };
      if (cmd === 'init' && existsSync(target.path)) {
        const msg = `Config already exists at ${target.path}; use "nullform config reset" to overwrite.`;
        if (opts.json) out.write(`${JSON.stringify({ ok: false, error: 'EXISTS', path: target.path, detail: msg })}\n`);
        else errOut.write(`${msg}\n`);
        return 1;
      }
      writeConfigFile(target.path, cloneDefault());
      const payload = { ok: true, action: cmd, scope: target.scope, path: target.path };
      out.write(opts.json ? `${JSON.stringify(payload, null, 2)}\n` : `Wrote ${target.scope} config: ${target.path}\n`);
      return 0;
    }
    if (cmd === 'get') {
      const key = opts._[1];
      if (!key) { errOut.write('config get requires <key>\n'); return 2; }
      const { config } = loadEffectiveConfig({ cwd, userHome, env });
      const value = getConfigValue(config, key);
      out.write(opts.json ? `${JSON.stringify({ ok: true, key, value })}\n` : `${typeof value === 'object' ? JSON.stringify(value) : String(value)}\n`);
      return 0;
    }
    if (cmd === 'set') {
      const key = opts._[1];
      const rawValue = opts._[2];
      if (!key || rawValue === undefined) { errOut.write('config set requires <key> <value>\n'); return 2; }
      const target = resolveTargetScope(opts, cwd, userHome, env);
      const res = setConfigKey(target.path, key, rawValue);
      const payload = { ok: true, scope: target.scope, path: target.path, key, previous: res.previous ?? null, value: res.value };
      out.write(opts.json ? `${JSON.stringify(payload, null, 2)}\n` : `Updated ${target.scope} config (${target.path}): ${key} = ${JSON.stringify(res.value)}\n`);
      return 0;
    }
    if (cmd === 'validate') {
      if (opts.scope) {
        const target = resolveTargetScope(opts, cwd, userHome, env);
        if (!existsSync(target.path)) {
          const msg = `No config file at ${target.path}`;
          out.write(opts.json ? `${JSON.stringify({ ok: true, exists: false, path: target.path, detail: msg })}\n` : `${msg} (defaults active)\n`);
          return 0;
        }
        readConfigFile(target.path);
        out.write(opts.json ? `${JSON.stringify({ ok: true, exists: true, path: target.path })}\n` : `Config valid: ${target.path}\n`);
        return 0;
      }
      const loaded = loadEffectiveConfig({ cwd, userHome, env });
      out.write(opts.json ? `${JSON.stringify({ ok: true, sources: loaded.sources })}\n` : `Configuration valid (enabled=${loaded.config.enabled}, mode=${loaded.config.mode}).\n`);
      return 0;
    }
    errOut.write(`Unknown config command "${cmd}"\n`);
    return 2;
  } catch (err) {
    if (opts.json) out.write(`${JSON.stringify({ ok: false, error: err.code || 'CONFIG_ERROR', detail: err.message })}\n`);
    else errOut.write(`config error: ${err.message}\n`);
    return 1;
  }
}
