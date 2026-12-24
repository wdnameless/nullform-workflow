import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readInstallationState } from '../installation/state.mjs';
import { applyManagedSection, applyCursorMdc, getDisabledMarkdownAdapter, getMarkdownAdapter, MANAGED_START } from '../installation/config.mjs';
import { inspectHarness, resolveHostHome } from '../installation/profiles.mjs';
import { updateHermesConfigYaml } from '../installation/hermes-policy.mjs';
import { safeAtomicWrite } from '../installation/journal.mjs';
import {
  getGlobalConfigPath,
  getProjectConfigPath,
  loadEffectiveConfig,
  resolveConfigUserHome,
  setConfigKey,
} from './config.mjs';

function parseToggleArgs(argv) {
  const opts = { scope: null, json: false, userHome: null, cwd: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--global') opts.scope = 'global';
    else if (a === '--project') opts.scope = 'project';
    else if (a === '--json') opts.json = true;
    else if (a === '--user-home') opts.userHome = argv[++i];
    else if (a === '--root') opts.cwd = argv[++i];
    else if (a.startsWith('-')) throw new Error(`Unknown option "${a}"`);
  }
  return opts;
}

function adapterTargetsForState(state, env) {
  const harness = state.harness;
  const targetRoot = resolve(state.root);
  const userHome = resolve(state.userHome);
  const hostHome = state.hostHome
    ? resolve(state.hostHome)
    : resolveHostHome({ harness, userHome, env }).path;
  if (harness === 'omp') {
    return [{ kind: 'omp', path: join(hostHome, 'AGENTS.md') }];
  }
  if (harness === 'cursor') {
    const base = state.projectRoot ? resolve(state.projectRoot) : targetRoot;
    return [{ kind: 'cursor', path: join(base, '.cursor', 'rules', '00-workflow.mdc') }];
  }
  if (harness === 'custom' && state.projectRoot && state.hostManifest?.instructionsFile) {
    return [{ kind: 'md', path: join(resolve(state.projectRoot), state.hostManifest.instructionsFile) }];
  }
  if (harness === 'hermes') {
    return [
      { kind: 'md', path: join(targetRoot, 'AGENTS.md') },
      { kind: 'hermes', path: join(hostHome, 'config.yaml') },
    ];
  }
  const filename = harness === 'claude' ? 'CLAUDE.md' : 'AGENTS.md';
  const dirs = new Set([targetRoot, hostHome]);
  return [...dirs].map(dir => ({ kind: 'md', path: join(dir, filename) }));
}

function activeAdapterBody(state, env) {
  const slashRoot = resolve(state.root).replace(/\\/g, '/');
  if (state.harness === 'omp') {
    const lawPath = join(resolve(state.root), 'agent', 'AGENTS.md');
    if (existsSync(lawPath)) {
      return readFileSync(lawPath, 'utf8').split('<HARNESS>').join(slashRoot);
    }
    return getMarkdownAdapter(slashRoot, 'Oh My Pi Orchestrator Law');
  }
  const report = inspectHarness({
    harness: state.harness,
    userHome: state.userHome,
    hostHome: state.hostHome,
    hostManifest: state.hostManifest,
    projectRoot: state.projectRoot,
    env,
  });
  const title = state.harness === 'hermes'
    ? 'Hermes Agent NULLFORM WORKFLOW Adapter'
    : state.harness === 'opencode'
      ? 'OpenCode NULLFORM WORKFLOW Adapter'
      : `${state.harness} NULLFORM WORKFLOW Adapter`;
  return getMarkdownAdapter(slashRoot, title, report);
}

function syncInstalledAdapters(enabled, { userHome, env }) {
  const updated = [];
  let state = null;
  try {
    state = readInstallationState(userHome);
  } catch {
    return updated;
  }
  if (!state) return updated;
  const slashRoot = resolve(state.root).replace(/\\/g, '/');
  const body = enabled ? activeAdapterBody(state, env) : getDisabledMarkdownAdapter(slashRoot);
  for (const target of adapterTargetsForState(state, env)) {
    if (!existsSync(target.path)) continue;
    const existing = readFileSync(target.path, 'utf8');
    if (target.kind === 'hermes') {
      if (!existing.includes(MANAGED_START)) continue;
      const next = updateHermesConfigYaml(target.path, existing, body, { ownedConfigHash: null });
      if (next !== existing) {
        safeAtomicWrite(target.path, next, 'utf8');
        updated.push(target.path);
      }
      continue;
    }
    if (!existing.includes(MANAGED_START)) continue;
    const next = target.kind === 'cursor'
      ? applyCursorMdc(existing, body)
      : applyManagedSection(existing, body);
    if (next !== existing) {
      safeAtomicWrite(target.path, next, 'utf8');
      updated.push(target.path);
    }
  }
  return updated;
}

export function runToggleCommand(action, argv = [], deps = {}) {
  const out = deps.stdout || process.stdout;
  const errOut = deps.stderr || process.stderr;
  const env = deps.env || process.env;
  let opts;
  try {
    opts = parseToggleArgs(argv);
  } catch (err) {
    errOut.write(`workflow ${action} error: ${err.message}\n`);
    return 2;
  }
  const cwd = opts.cwd || deps.cwd || process.cwd();
  const userHome = resolveConfigUserHome(opts.userHome || deps.userHome, env);

  if (action === 'state' || action === 'toggle-status') {
    const loaded = loadEffectiveConfig({ cwd, userHome, env });
    const payload = {
      ok: true,
      enabled: loaded.config.enabled,
      mode: loaded.config.mode,
      sources: loaded.sources,
    };
    if (opts.json) out.write(`${JSON.stringify(payload, null, 2)}\n`);
    else out.write(`Nullform Workflow: ${loaded.config.enabled ? 'ON' : 'OFF'} (mode=${loaded.config.mode})\n`);
    return 0;
  }

  const enabled = action === 'on';
  const projectPath = getProjectConfigPath(cwd);
  const globalPath = getGlobalConfigPath(userHome, env);
  const scope = opts.scope || (existsSync(projectPath) ? 'project' : 'global');
  const targetPath = scope === 'project' ? projectPath : globalPath;

  const updatedConfig = setConfigKey(targetPath, 'enabled', enabled);
  const syncedAdapters = scope === 'global' ? syncInstalledAdapters(enabled, { userHome, env }) : [];
  const effective = loadEffectiveConfig({ cwd, userHome, env }).config;

  const payload = {
    ok: true,
    action,
    scope,
    path: updatedConfig.filePath,
    enabled: effective.enabled,
    scopeEnabled: enabled,
    syncedAdapters,
    ...(scope === 'global' && effective.enabled !== enabled
      ? { warning: `Project config ${projectPath} overrides enabled=${effective.enabled}.` }
      : {}),
  };

  if (opts.json) {
    out.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    out.write(`Nullform Workflow turned ${enabled ? 'ON' : 'OFF'} (${scope}: ${targetPath}).\n`);
    if (syncedAdapters.length) out.write(`  Synced harness adapters: ${syncedAdapters.join(', ')}\n`);
    if (payload.warning) out.write(`  [WARN] ${payload.warning}\n`);
  }
  return 0;
}
