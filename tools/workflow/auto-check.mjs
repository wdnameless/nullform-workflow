import { spawn } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { findMatchingSuite } from '../changed-scope.mjs';

const BUDGET_MS = 11_000;
const MAX_OUT = 256 * 1024;
const JS_TEST = /\.test\.(?:js|mjs|cjs)$/i;
const NON_SOURCE = new Set([
  '.md', '.mdx', '.txt', '.json', '.jsonc', '.json5', '.yaml', '.yml', '.toml', '.ini', '.cfg',
  '.lock', '.csv', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.html', '.htm',
  '.css', '.scss', '.xml', '.log',
]);
const EMPTY = { status: 'unverified', tested: 0, failed: 0, checked: 0, total: 0, suites: [], reason: 'invalid-input' };

function result(reason, extra = {}) {
  return { ...EMPTY, ...extra, reason };
}
function isInside(rootReal, p) {
  const rel = relative(rootReal, p);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
function cleanEnv() {
  const keys = process.platform === 'win32'
    ? ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'ComSpec', 'TEMP', 'TMP']
    : ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'];
  const env = {};
  for (const k of keys) if (typeof process.env[k] === 'string') env[k] = process.env[k];
  return env;
}

function run(cmd, args, cwd, env, ms) {
  return new Promise((done) => {
    if (!(ms > 0)) return done({ timedOut: true, code: null, out: '' });
    let child, out = '', finished = false, timedOut = false, hardTimer;
    const finish = (r) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(hardTimer);
      done({ timedOut, out, ...r });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform !== 'win32' || !process.env.SystemRoot) child.kill('SIGKILL');
      else if (child.pid && child.exitCode === null) {
        const stop = spawn(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
          { shell: false, stdio: 'ignore', windowsHide: true, env });
        stop.on('error', () => child.kill('SIGKILL'));
      }
      hardTimer = setTimeout(() => finish({ code: null, signal: 'SIGKILL', spawnError: false }), 300);
    }, Math.max(1, ms));
    try {
      child = spawn(cmd, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return finish({ code: null, spawnError: true });
    }
    const append = (chunk) => { out += chunk; if (out.length > MAX_OUT) out = out.slice(out.length - MAX_OUT); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', () => finish({ code: null, spawnError: true }));
    child.on('close', (code, signal) => finish({ code, signal, spawnError: false }));
  });
}

const normPath = (p) => p.trim().replace(/\\\\/g, '/').replace(/\\/g, '/');

function parseTap(out, suiteAbs) {
  const last = (re) => {
    let v = null;
    for (const m of out.matchAll(re)) v = Number(m[1]);
    return v;
  };
  const parsed = {
    tests: last(/^# tests (\d+)$/gm),
    pass: last(/^# pass (\d+)$/gm),
    fail: last(/^# fail (\d+)$/gm),
    skipped: (last(/^# skipped (\d+)$/gm) ?? 0) + (last(/^# todo (\d+)$/gm) ?? 0),
    cancelled: last(/^# cancelled (\d+)$/gm) ?? 0,
  };
  if (parsed.tests === 1 && parsed.pass === 1 && parsed.fail === 0) {
    const top = [...out.matchAll(/^ok \d+ - (.+)$/gm)];
    const same = (a) => (process.platform === 'win32' ? a.toLowerCase() === normPath(suiteAbs).toLowerCase() : a === normPath(suiteAbs));
    if (top.length === 1 && same(normPath(top[0][1]))) {
      parsed.tests = 0;
      parsed.pass = 0;
    }
  }
  return parsed;
}

function parseUnittest(out) {
  const ran = out.match(/Ran (\d+) tests?/);
  if (!ran) return null;
  let failures = 0, errors = 0;
  const failedLine = out.match(/FAILED \(([^)]*)\)/);
  if (failedLine) {
    for (const m of failedLine[1].matchAll(/(failures|errors)=(\d+)/g)) {
      if (m[1] === 'failures') failures += Number(m[2]); else errors += Number(m[2]);
    }
  }
  const skipped = Number(out.match(/skipped=(\d+)/)?.[1] ?? 0);
  return { ran: Number(ran[1]), failures, errors, skipped };
}

const isFile = (p) => existsSync(p) && statSync(p).isFile();

function discoverJsSuites(root, rel) {
  const found = new Set();
  const matched = findMatchingSuite(root, rel.replace(/\\/g, '/'));
  const base = basename(rel).replace(/\.[^.]+$/, '');
  if (matched && (basename(matched) === `${base}.test.mjs` ||
    (rel.startsWith('tools/workflow/') && ['task-completion', 'task-outcomes', 'workflow-operations', 'workflow-gate', `workflow-${base}`]
      .includes(basename(matched, '.test.mjs'))))) found.add(matched);
  const dir = dirname(rel).replace(/\\/g, '/');
  const stripped = base.replace(/^(?:workflow|bench)-/, '');
  const dirs = new Set([dir === '.' ? '' : dir, dir === '.' ? 'tests' : `${dir}/tests`, 'tools/tests', 'tests']);
  const names = new Set([base, stripped]);
  for (const d of dirs) {
    for (const name of names) {
      for (const ext of ['js', 'cjs', 'mjs']) {
        const cand = d ? `${d}/${name}.test.${ext}` : `${name}.test.${ext}`;
        if (isFile(join(root, cand))) found.add(cand);
      }
    }
  }
  for (const prefix of ['u-', 'p-']) {
    for (const ext of ['js', 'cjs', 'mjs']) {
      const cand = `tools/tests/${prefix}${base}.test.${ext}`;
      if (isFile(join(root, cand))) found.add(cand);
    }
  }
  return [...found];
}

function discoverPySuites(root, rel) {
  if (/(?:^|\/)(?:test_.*|.*_test)\.py$/i.test(rel.replace(/\\/g, '/'))) return [rel];
  const base = basename(rel, '.py');
  const dir = dirname(rel);
  const dirs = new Set([dir, join(dir, 'tests'), 'tests']);
  const out = [];
  for (const d of dirs) {
    for (const name of [`test_${base}.py`, `${base}_test.py`]) {
      const cand = join(d, name);
      if (isFile(join(root, cand))) out.push(cand.replace(/\\/g, '/'));
    }
  }
  return out;
}

function validatePath(root, rootReal, raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0') || /[\r\n\t]/.test(raw) || raw.startsWith('-')) {
    return { error: 'invalid-input' };
  }
  if (raw.startsWith('..\\')) return { error: 'path-escape' };
  const abs = resolve(root, raw);
  if (abs === root || !isInside(root, abs)) return { error: 'path-escape' };
  let probe = abs;
  while (!existsSync(probe)) {
    const up = dirname(probe);
    if (up === probe) return { error: 'path-escape' };
    probe = up;
  }
  let realProbe, real = null;
  try { realProbe = realpathSync(probe); } catch { return { error: 'path-escape' }; }
  if (realProbe !== rootReal && !isInside(rootReal, realProbe)) return { error: 'path-escape' };
  if (existsSync(abs)) {
    try { real = realpathSync(abs); } catch { return { error: 'path-escape' }; }
    if (real !== rootReal && !isInside(rootReal, real)) return { error: 'path-escape' };
    try { if (statSync(real).isDirectory()) return { error: 'unsupported-path' }; } catch { return { error: 'path-escape' }; }
  }
  return { rel: relative(root, abs).split(sep).join('/'), abs: real ?? abs, missing: real === null };
}

export function canonicalRoot(root) {
  return process.platform === 'darwin' && /^\/(?:var|tmp)(?:\/|$)/.test(root) ? `/private${root}` : root;
}

function validateRoot(root) {
  if (typeof root !== 'string' || !root || !isAbsolute(root) || resolve(root) !== root) return { error: 'untrusted-root' };
  let rootReal;
  try {
    if (!statSync(root).isDirectory()) return { error: 'untrusted-root' };
    rootReal = realpathSync(root);
  } catch { return { error: 'untrusted-root' }; }
  const expected = canonicalRoot(root);
  if (process.platform === 'win32' ? rootReal.toLowerCase() !== expected.toLowerCase() : rootReal !== expected) {
    return { error: 'untrusted-root' };
  }
  return { rootReal };
}

function collectSources(root, rootReal, paths) {
  if (!Array.isArray(paths)) return { error: 'invalid-input' };
  const seen = new Set();
  const sources = [];
  let missing = false;
  for (const raw of paths) {
    const v = validatePath(root, rootReal, raw);
    if (v.error) return { error: v.error };
    if (v.missing) missing = true;
    if (seen.has(v.rel) || v.missing) continue;
    seen.add(v.rel);
    const ext = extname(v.rel).toLowerCase();
    if (NON_SOURCE.has(ext)) continue;
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') sources.push({ rel: v.rel, real: v.abs, kind: 'js' });
    else if (ext === '.py') sources.push({ rel: v.rel, real: v.abs, kind: 'py' });
    else return { error: 'unsupported-path' };
  }
  return { sources, missing };
}

function planChecks(root, rootReal, sources) {
  const suites = new Map();
  const suiteAbs = new Map();
  const syntax = [];
  const addSuite = (suiteRel, source) => {
    const abs = resolve(root, suiteRel);
    let real;
    try { real = realpathSync(abs); } catch { return 'path-escape'; }
    if (!isInside(rootReal, real)) return 'path-escape';
    const norm = relative(root, abs).split(sep).join('/');
    if (!suites.has(norm)) suites.set(norm, new Set());
    suites.get(norm).add(source.rel);
    suiteAbs.set(norm, real);
    return null;
  };
  for (const src of sources) {
    let discovered;
    if (src.kind === 'js') {
      if (JS_TEST.test(src.rel)) discovered = [src.rel];
      else discovered = discoverJsSuites(root, src.rel);
    } else {
      discovered = discoverPySuites(root, src.rel);
    }
    if (!discovered.length) { syntax.push(src); continue; }
    for (const suiteRel of discovered) {
      const err = addSuite(suiteRel, src);
      if (err) return { error: err };
    }
  }
  return { suites, suiteAbs, syntax };
}

export async function verifyChanges(root, paths) {
  const deadline = Date.now() + BUDGET_MS;
  const left = () => deadline - Date.now();
  const { error: rootError, rootReal } = validateRoot(root);
  if (rootError) return result(rootError);
  const { error: pathError, sources, missing } = collectSources(root, rootReal, paths);
  if (pathError) return result(pathError);
  if (!sources.length) return result('no-source-changes');
  const plan = planChecks(root, rootReal, sources);
  if (plan.error) return result(plan.error);
  const { suites, suiteAbs, syntax } = plan;

  const env = cleanEnv();
  let pyExe = null, pyChecked = false;
  const ensurePy = async () => {
    if (pyChecked) return pyExe;
    pyChecked = true;
    const pyCandidates = process.platform === 'win32'
      ? [['py', ['-3']], ['python', []], ['python3', []]]
      : [['python3', []], ['python', []]];
    for (const [exe, prefix] of pyCandidates) {
      if (left() <= 0) break;
      const r = await run(exe, [...prefix, '-B', '-c', 'import ast,sys'], root, env, Math.min(2_000, left()));
      if (!r.spawnError && !r.timedOut && r.code === 0) { pyExe = { exe, prefix }; break; }
    }
    return pyExe;
  };

  const checkedSet = new Set();
  const ranSuites = [];
  const state = {
    tested: 0, failed: 0, skipped: 0, hard: false, hardReason: null,
    syntaxOnly: false, zeroTests: false, pyUnavailable: false,
  };
  const markHard = (reason) => { state.hard = true; state.hardReason ??= reason; };

  for (const [suiteRel, srcSet] of suites) {
    const abs = suiteAbs.get(suiteRel);
    const pySuite = suiteRel.toLowerCase().endsWith('.py');
    let r;
    if (pySuite) {
      const py = await ensurePy();
      if (!py) { state.pyUnavailable = true; continue; }
      ranSuites.push(suiteRel);
      r = await run(py.exe, [...py.prefix, '-B', '-m', 'unittest', abs], root, env, left());
    } else {
      ranSuites.push(suiteRel);
      r = await run('node', ['--test', '--test-reporter=tap', abs], root, env, left());
    }
    if (r.timedOut) { markHard('timeout'); break; }
    if (r.spawnError) { markHard('spawn-error'); continue; }
    if (pySuite) {
      const u = parseUnittest(r.out);
      if (!u) { markHard('suite-error'); continue; }
      const bad = u.failures + u.errors;
      const pass = Math.max(0, u.ran - bad - u.skipped);
      state.tested += pass;
      state.failed += bad;
      state.skipped += u.skipped;
      if (u.ran > 0 && pass + bad > 0) for (const s of srcSet) checkedSet.add(s);
      if (u.ran === 0) state.zeroTests = true;
      if (r.code !== 0 || bad > 0) markHard(bad > 0 ? 'tests-failed' : 'suite-error');
    } else {
      const t = parseTap(r.out, abs);
      if (t.tests === null || t.pass === null || t.fail === null) { markHard('suite-error'); continue; }
      state.tested += t.pass;
      state.failed += t.fail;
      state.skipped += t.skipped;
      if (t.tests === 0) state.zeroTests = true;
      if (t.tests > 0 && t.pass + t.fail > 0) for (const s of srcSet) checkedSet.add(s);
      if (t.cancelled > 0) markHard('suite-error');
      if (r.code !== 0 || r.signal) markHard(t.fail > 0 ? 'tests-failed' : 'suite-error');
    }
  }

  for (const src of syntax) {
    let r;
    if (src.kind === 'js') {
      r = await run('node', ['--check', src.real], root, env, left());
    } else {
      const py = await ensurePy();
      if (!py) { state.pyUnavailable = true; continue; }
      r = await run(py.exe, [...py.prefix, '-B', '-c', 'import ast,sys; ast.parse(open(sys.argv[1],"rb").read(), filename=sys.argv[1])', src.real], root, env, left());
    }
    if (r.timedOut) { markHard('timeout'); break; }
    if (r.spawnError) { markHard('spawn-error'); continue; }
    checkedSet.add(src.rel);
    state.syntaxOnly = true;
    if (r.code !== 0) markHard('syntax-error');
  }

  const suitePaths = ranSuites.sort();
  const checked = checkedSet.size;
  const uncovered = sources.some((s) => !checkedSet.has(s.rel));
  const base = { tested: state.tested, failed: state.failed, checked, total: sources.length, suites: suitePaths };

  if (state.hard || state.failed > 0) {
    return { ...EMPTY, ...base, status: 'fail', reason: state.hardReason ?? 'tests-failed' };
  }
  if (missing) return { ...base, status: 'partial', reason: 'missing-file' };
  if (state.tested === 0) {
    if (checked > 0) return { ...EMPTY, ...base, status: 'partial', reason: state.syntaxOnly ? 'syntax-only' : 'partial-coverage' };
    if (state.skipped > 0) return { ...EMPTY, ...base, status: 'partial', reason: 'skipped' };
    if (state.zeroTests) return { ...EMPTY, ...base, status: 'partial', reason: 'zero-tests' };
    return { ...EMPTY, ...base, status: 'unverified', reason: state.pyUnavailable ? 'python-unavailable' : 'no-tests' };
  }
  if (uncovered) return { ...EMPTY, ...base, status: 'partial', reason: state.pyUnavailable ? 'python-unavailable' : 'partial-coverage' };
  if (state.syntaxOnly) return { ...EMPTY, ...base, status: 'partial', reason: 'syntax-only' };
  if (state.skipped > 0) return { ...EMPTY, ...base, status: 'partial', reason: 'skipped' };
  if (state.zeroTests) return { ...EMPTY, ...base, status: 'partial', reason: 'zero-tests' };
  return { ...EMPTY, ...base, status: 'pass', reason: 'ok' };
}
