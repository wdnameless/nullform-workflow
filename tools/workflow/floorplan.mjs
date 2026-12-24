import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, copyFileSync, statSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { cleanGitEnv } from '../worktree-snapshot.mjs';

const UPSTREAM_URL = 'https://github.com/haydenschmitty/floorplan.git';
const PINNED_COMMIT = '94f81b463b7617e06d873ac71323ce71644c8399';
const RUNTIME_REL = '.workflow/floorplan-runtime';
const EXPORT_PARTS = ['flows', 'notes', 'recent', 'health'];
const EXPORT_DEFAULT = ['flows', 'notes'];
const MAX_BUFFER = 128 * 1024 * 1024;

const ARCHITECTURE_EXAMPLE = `{
  "project": { "name": "App", "summary": "One or two sentences on what the product does." },
  "nodes": [
    {
      "id": "app",
      "label": "App",
      "kind": "service",
      "summary": "What this part is responsible for.",
      "paths": ["src/**"]
    }
  ]
}`;

const USAGE = `Usage: nullform floorplan <command> [options]

Commands:
  setup                         Install pinned floorplan ${PINNED_COMMIT.slice(0, 12)}
                                into ${RUNTIME_REL} (git fetch over fixed HTTPS)
  scan                          Scan the project; writes floorplan/.cache/scan.json
  build                         Build floorplan/ from floorplan/architecture.json
  refresh                       Scan, reconcile and rebuild an existing map
  export [--include <list>]     Write an offline single-file copy to floorplan/map.html
                                <list>: comma-separated from flows,notes,recent,health
                                (default: flows,notes)

Typical sequence:
  nullform floorplan setup
  nullform floorplan scan
  Author floorplan/architecture.json with your host model before build.
  nullform floorplan build
  nullform floorplan refresh
  nullform floorplan export

floorplan/architecture.json schema:
${ARCHITECTURE_EXAMPLE}
  project.name and project.summary are required.
  nodes[].id, label, kind and summary are standard.
  kind: ui | service | worker | library | feature | data | config | test | script | infra | external
  Node optional fields: parent, details, paths, exclude, packages, hosts, tags.
  Optional top level: edges, annotations, flows, tour, audience, include, ignore, editor.
  Full schema: ${RUNTIME_REL}/skills/floorplan/references/schema.md (after setup).

All upstream steps run with FLOORPLAN_UNATTENDED=1 --json from the verified pinned
checkout. No model is invoked, no server is started and nothing is auto-opened.
Exit codes: 0 ok, 1 command/cache failure, 2 usage or unsafe/missing input.
`;

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function writeTo(stream, text) {
  if (typeof stream === 'function') stream(text);
  else if (stream && typeof stream.write === 'function') stream.write(text);
}

function lstatMaybe(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function samePath(a, b) {
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function realCwd(cwd) {
  const raw = resolve(cwd);
  let real;
  try {
    real = realpathSync(raw);
  } catch {
    throw new CliError(`working directory does not exist: ${cwd}`, 2);
  }
  const st = lstatSync(real);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new CliError('working directory must be a real directory', 2);
  return real;
}

function assertNoSymlinks(dir, label) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) throw new Error(`${label} contains a symlink: ${name}`);
    if (st.isDirectory()) assertNoSymlinks(abs, label);
  }
}

function workflowState(root) {
  const workflowDir = join(root, '.workflow');
  const st = lstatMaybe(workflowDir);
  if (!st) return { workflowDir, exists: false };
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new CliError('.workflow must be a real directory inside the project', 2);
  }
  const real = realpathSync(workflowDir);
  if (!samePath(real, workflowDir) || !isInside(root, real)) {
    throw new CliError('.workflow resolves outside the project', 2);
  }
  return { workflowDir, exists: true };
}

function assertRuntimeLocation(root, runtime) {
  const workflow = workflowState(root);
  if (!workflow.exists) throw new CliError(`floorplan runtime is missing; run "nullform floorplan setup"`, 2);
  const st = lstatMaybe(runtime);
  if (!st) throw new CliError(`floorplan runtime is missing; run "nullform floorplan setup"`, 2);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new CliError('floorplan runtime is not a real directory; remove it and run setup', 1);
  }
  const real = realpathSync(runtime);
  const expected = join(root, '.workflow', 'floorplan-runtime');
  if (!isInside(root, real) || !samePath(real, expected)) {
    throw new CliError('floorplan runtime resolves outside the expected cache path', 1);
  }
  return real;
}

function gitEnv(extra = {}) {
  return { ...cleanGitEnv(), GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', ...extra };
}

function git(args, cwd, extraEnv = {}) {
  const result = spawnSync(
    'git',
    ['-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', ...args],
    { cwd, env: gitEnv(extraEnv), encoding: 'utf8', windowsHide: true, shell: false, timeout: 60000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) throw new Error(`git could not start (${result.error.code || result.error.message})`);
  return result;
}

function gitOk(args, cwd, extraEnv = {}, what = 'git command') {
  const result = git(args, cwd, extraEnv);
  if (result.status !== 0) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
    throw new Error(`${what} failed${detail ? `: ${detail}` : ''}`);
  }
  return result.stdout || '';
}

function blobSha(buffer) {
  return createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex');
}

function safeTreePath(path) {
  if (!path || path.startsWith('/') || path.includes('\\') || /^[A-Za-z]:/.test(path)) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..' && segment !== '.git');
}

function parseTree(output) {
  const entries = new Map();
  for (const token of output.split('\0')) {
    if (!token) continue;
    const tab = token.indexOf('\t');
    if (tab < 0) throw new Error('git ls-tree returned an unexpected record');
    const meta = token.slice(0, tab).split(' ');
    const path = token.slice(tab + 1);
    if (meta.length !== 3) throw new Error('git ls-tree returned an unexpected record');
    const [mode, type, hash] = meta;
    if (!safeTreePath(path)) throw new Error(`cache tree entry has an unsafe path: ${path}`);
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
      throw new Error(`cache tree entry is not a regular file: ${path}`);
    }
    entries.set(path, hash);
  }
  if (entries.size === 0) throw new Error('cache tree is empty');
  return entries;
}

function verifyWorkingTree(dir, expected) {
  const expectedDirs = new Set();
  for (const path of expected.keys()) {
    let index = path.lastIndexOf('/');
    while (index > 0) {
      expectedDirs.add(path.slice(0, index));
      index = path.lastIndexOf('/', index - 1);
    }
  }
  const seen = new Set();
  const walk = (abs, rel) => {
    for (const name of readdirSync(abs)) {
      const childAbs = join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const st = lstatSync(childAbs);
      if (st.isSymbolicLink()) throw new Error(`cache contains a symlink: ${childRel}`);
      if (!rel && name === '.git') {
        if (!st.isDirectory()) throw new Error('cache .git is not a directory');
        continue;
      }
      if (st.isDirectory()) {
        if (!expectedDirs.has(childRel)) throw new Error(`cache contains an unexpected directory: ${childRel}`);
        walk(childAbs, childRel);
      } else if (st.isFile()) {
        const hash = expected.get(childRel);
        if (!hash) throw new Error(`cache contains an unexpected file: ${childRel}`);
        if (blobSha(readFileSync(childAbs)) !== hash) throw new Error(`cache file does not match the pinned commit: ${childRel}`);
        seen.add(childRel);
      } else {
        throw new Error(`cache contains an unsupported entry: ${childRel}`);
      }
    }
  };
  walk(dir, '');
  for (const path of expected.keys()) {
    if (!seen.has(path)) throw new Error(`cache is missing file: ${path}`);
  }
}

function verifyCheckedOutTree(dir) {
  const gitDir = join(dir, '.git');
  const gitStat = lstatMaybe(gitDir);
  if (!gitStat || gitStat.isSymbolicLink() || !gitStat.isDirectory()) {
    throw new Error('cache has no real .git directory');
  }
  try {
    assertNoSymlinks(gitDir, 'cache .git');
  } catch (error) {
    throw new Error(error.message);
  }
  const head = gitOk(['-C', dir, 'rev-parse', '--verify', 'HEAD'], dir, {}, 'git rev-parse').trim();
  if (head !== PINNED_COMMIT) {
    throw new Error(`cache HEAD ${head || '(none)'} does not match pinned commit ${PINNED_COMMIT}`);
  }
  const tree = gitOk(['-C', dir, 'ls-tree', '-r', '-z', '--full-tree', PINNED_COMMIT], dir, {}, 'git ls-tree');
  const entries = parseTree(tree);
  verifyWorkingTree(dir, entries);
}

function verifyRuntime(root) {
  const runtime = join(root, '.workflow', 'floorplan-runtime');
  const real = assertRuntimeLocation(root, runtime);
  try {
    verifyCheckedOutTree(real);
  } catch (error) {
    throw new CliError(
      `floorplan cache failed verification (${error.message}); remove ${RUNTIME_REL} and run "nullform floorplan setup"`,
      1,
    );
  }
  return real;
}

function safeMapDir(root) {
  const mapDir = join(root, 'floorplan');
  const st = lstatMaybe(mapDir);
  if (!st) return { mapDir, exists: false };
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new CliError('floorplan must be a real directory inside the project', 2);
  }
  const real = realpathSync(mapDir);
  if (!isInside(root, real)) throw new CliError('floorplan resolves outside the project', 2);
  try {
    assertNoSymlinks(real, 'floorplan');
  } catch (error) {
    throw new CliError(error.message, 2);
  }
  return { mapDir: real, exists: true };
}

function requireRegularFile(path, label) {
  const st = lstatMaybe(path);
  if (!st) throw new CliError(`${label} is missing`, 2);
  if (st.isSymbolicLink() || !st.isFile()) throw new CliError(`${label} must be a regular file`, 2);
}

function architectureGuidance(root) {
  return [
    'floorplan: floorplan/architecture.json is missing.',
    'Author it yourself before building; this tool does not call a model.',
    '',
    '  floorplan/architecture.json:',
    ARCHITECTURE_EXAMPLE.split('\n').map((line) => `  ${line}`).join('\n'),
    '',
    '  Required: project.name, project.summary, nodes[].id/label/kind/summary.',
    '  Node kinds: ui, service, worker, library, feature, data, config, test, script, infra, external.',
    `  Full schema: ${join(root, RUNTIME_REL, 'skills', 'floorplan', 'references', 'schema.md')}`,
    '  Commands: nullform floorplan scan, then nullform floorplan build.',
  ].join('\n') + '\n';
}

function parseNoArgs(command, rest) {
  if (rest.length > 0) throw new CliError(`${command} takes no arguments\n${USAGE}`, 2);
}

function parseExportArgs(rest) {
  let include = null;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    let value;
    if (arg === '--include') {
      if (include !== null) throw new CliError('--include may be given only once', 2);
      value = rest[++index];
      if (value === undefined) throw new CliError('--include needs a comma-separated list', 2);
    } else if (arg.startsWith('--include=')) {
      if (include !== null) throw new CliError('--include may be given only once', 2);
      value = arg.slice('--include='.length);
    } else {
      throw new CliError(`unexpected export argument: ${arg}`, 2);
    }
    const parts = value.split(',').map((part) => part.trim().toLowerCase());
    if (parts.length === 0 || parts.some((part) => !EXPORT_PARTS.includes(part))) {
      throw new CliError(`--include accepts a comma-separated subset of: ${EXPORT_PARTS.join(',')}`, 2);
    }
    include = EXPORT_PARTS.filter((part) => parts.includes(part));
  }
  return include ?? [...EXPORT_DEFAULT];
}

async function commandSetup(root, deps) {
  const workflow = workflowState(root);
  const runtime = join(root, '.workflow', 'floorplan-runtime');
  const existing = lstatMaybe(runtime);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new CliError(`existing ${RUNTIME_REL} is not a real directory; remove it before running setup`, 1);
    }
    try {
      verifyCheckedOutTree(realpathSync(runtime));
      writeTo(deps.stdout, `${JSON.stringify({ ok: true, command: 'setup', status: 'present', runtime: RUNTIME_REL, commit: PINNED_COMMIT })}\n`);
      return 0;
    } catch (error) {
      throw new CliError(
        `existing ${RUNTIME_REL} failed verification (${error.message}); remove it before running setup`,
        1,
      );
    }
  }
  if (!workflow.exists) mkdirSync(workflow.workflowDir);
  const staging = mkdtempSync(join(workflow.workflowDir, '.floorplan-runtime-'));
  try {
    gitOk(['init', '-q'], staging, {}, 'git init');
    gitOk(['remote', 'add', 'origin', UPSTREAM_URL], staging, {}, 'git remote add');
    gitOk(
      ['fetch', '--depth', '1', '--no-tags', 'origin', PINNED_COMMIT],
      staging,
      { GIT_ALLOW_PROTOCOL: 'https' },
      'git fetch pinned commit',
    );
    gitOk(
      ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-c', 'core.symlinks=false', 'checkout', '-q', '--detach', 'FETCH_HEAD'],
      staging,
      {},
      'git checkout pinned commit',
    );
    verifyCheckedOutTree(staging);
    if (lstatMaybe(runtime)) throw new CliError(`${RUNTIME_REL} appeared during setup; retry`, 1);
    renameSync(staging, runtime);
    assertRuntimeLocation(root, runtime);
  } catch (error) {
    try { rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    if (error instanceof CliError) throw error;
    throw new CliError(`setup failed: ${error.message}`, 1);
  }
  writeTo(deps.stdout, `${JSON.stringify({ ok: true, command: 'setup', status: 'installed', runtime: RUNTIME_REL, commit: PINNED_COMMIT })}\n`);
  return 0;
}

function commandUpstream(root, deps, script) {
  safeMapDir(root);
  if (script === 'build') {
    const arch = join(root, 'floorplan', 'architecture.json');
    if (!lstatMaybe(arch)) throw new CliError(architectureGuidance(root).trimEnd(), 2);
    requireRegularFile(arch, 'floorplan/architecture.json');
  }
  const runtime = verifyRuntime(root);
  const scriptPath = join(runtime, 'skills', 'floorplan', 'scripts', `${script}.mjs`);
  const env = gitEnv({ FLOORPLAN_UNATTENDED: '1', FLOORPLAN_AGENT: 'none' });
  const result = spawnSync(
    process.execPath,
    [scriptPath, root, '--json', '--unattended'],
    {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
      maxBuffer: MAX_BUFFER,
      timeout: 120000,
    },
  );
  if (result.error) throw new CliError(`${script} failed to start (${result.error.code || result.error.message})`, 1);
  if (result.stdout) writeTo(deps.stdout, result.stdout);
  if (result.stderr) writeTo(deps.stderr, result.stderr);
  if (typeof result.status === 'number') return result.status;
  return 1;
}

function commandExport(root, deps, include) {
  const map = safeMapDir(root);
  if (!map.exists) throw new CliError('floorplan/ is missing; run "nullform floorplan build" first', 2);
  const index = join(map.mapDir, 'index.html');
  requireRegularFile(index, 'floorplan/index.html');
  const assets = join(verifyRuntime(root), 'skills', 'floorplan', 'assets');
  const target = join(map.mapDir, 'map.html');
  const staging = mkdtempSync(join(root, '.workflow', '.floorplan-export-'));
  try {
    for (const name of ['serve.mjs', 'page-safety.mjs']) copyFileSync(join(assets, name), join(staging, name));
    copyFileSync(index, join(staging, 'index.html'));
    const dismissed = join(map.mapDir, 'health-dismissed.json');
    if (include.includes('health') && lstatMaybe(dismissed)?.isFile()) copyFileSync(dismissed, join(staging, 'health-dismissed.json'));
    const temp = join(staging, 'map.html');
    const run = spawnSync(process.execPath, [join(staging, 'serve.mjs'), '--export', temp, '--include', include.join(',')], {
      cwd: staging, windowsHide: true, timeout: 30000, encoding: 'utf8', env: gitEnv(),
    });
    if (run.status !== 0) throw new CliError('Floorplan export failed; rebuild the map');
    const bytes = statSync(temp).size;
    renameSync(temp, target);
    writeTo(deps.stdout, `${JSON.stringify({ ok: true, command: 'export', path: 'floorplan/map.html', include, bytes })}\n`);
    return 0;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function main(argv = [], deps = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const outDeps = { ...deps, stdout, stderr };
  const command = args[0];
  try {
    if (command === undefined) {
      writeTo(stderr, USAGE);
      return 2;
    }
    if (command === 'help' || command === '--help' || command === '-h') {
      writeTo(stdout, USAGE);
      return 0;
    }
    const rest = args.slice(1);
    if (!['setup', 'scan', 'build', 'refresh', 'export'].includes(command)) {
      throw new CliError(`unknown floorplan command: ${command}\n${USAGE}`, 2);
    }
    const root = realCwd(deps.cwd || process.cwd());
    if (command === 'export') {
      const include = parseExportArgs(rest);
      return await commandExport(root, outDeps, include);
    }
    parseNoArgs(command, rest);
    if (command === 'setup') return await commandSetup(root, outDeps);
    return commandUpstream(root, outDeps, command);
  } catch (error) {
    if (error instanceof CliError) {
      writeTo(stderr, error.message.endsWith('\n') ? error.message : `${error.message}\n`);
      return error.exitCode;
    }
    writeTo(stderr, `floorplan: ${error?.message || String(error)}\n`);
    return 1;
  }
}
