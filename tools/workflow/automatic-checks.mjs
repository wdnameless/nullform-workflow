import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { canonicalRoot, verifyChanges } from './auto-check.mjs';
import { recordOutcome } from './outcome-history.mjs';

function trusted(data, project) {
  const path = join(data, 'trusted-projects.json');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1 || info.size > 65536) return false;
  const roots = JSON.parse(readFileSync(path, 'utf8'));
  return Array.isArray(roots) && roots.some(root => typeof root === 'string' && isAbsolute(root) &&
    resolve(root) === root && relative(project, canonicalRoot(root)) === '');
}

function observedCheck(event) {
  const command = event.input?.command?.trim();
  if (!command || !/^node\s+--test(?:\s+[\w./-]+)*$/.test(command)) return null;
  const info = event.details;
  if (info?.backgroundJobs?.length || info?.timedOut || info?.outputIncomplete) return null;
  const text = event.content?.filter(part => part.type === 'text').map(part => part.text).join('\n') ?? '';
  const count = key => Number(new RegExp(`^(?:ℹ|#) ${key} (\\d+)\\r?$`, 'm').exec(text)?.[1]);
  const tested = count('pass'), failed = count('fail');
  if (!Number.isSafeInteger(tested) || !Number.isSafeInteger(failed)) return null;
  const complete = tested > 0 && tested === count('tests') && !failed;
  const status = event.isError || failed || info?.exitCode ? 'fail' : complete ? 'pass' : 'partial';
  return { status, tested, failed, suites: command.split(/\s+/).slice(2), checked: 0 };
}

function pathsOf(event) {
  if (event.toolName === 'bash' || event.toolName === 'eval') return event.details?.changes?.map(c => c.args?.path) ?? [];
  if (event.isError) return [];
  if (event.toolName === 'ast_edit' && event.details?.applied) return event.details.files ?? [];
  if (event.toolName === 'write') return [event.details?.resolvedPath ?? event.input?.path];
  if (event.toolName !== 'edit') return [];
  const changes = event.details?.perFileResults ?? [event.details];
  return changes.flatMap(file => [file?.sourcePath, file?.path ?? event.input?.path]);
}

function suiteIdentity(project, suite) {
  const file = resolve(project, suite);
  const local = relative(project, realpathSync(file));
  const stat = lstatSync(file);
  if (!stat.isFile() || local.startsWith('..') || isAbsolute(local) || stat.size > 2 ** 20) {
    throw new Error('Unverifiable suite identity');
  }
  return createHash('sha256').update(local).update('\\0').update(readFileSync(file)).digest('hex');
}

function description(result, source, history, savedBytes) {
  const scope = source === 'observed' ? 'observed only' : `${result.checked}/${result.total} files`;
  const trend = { recovered: 'FAIL → PASS', regressed: 'PASS → FAIL' }[history?.trend];
  const previous = history ? `${history.pass}/${history.samples} comparable runs passed` : 'history unavailable';
  const median = history?.samples > 1 ? `median ${(history.medianMs / 1000).toFixed(1)}s` : '';
  const cost = history?.costPerPass > 0 ? `~$${history.costPerPass.toFixed(3)}/pass` : '';
  return [`Nullform ${result.status.toUpperCase()} (${scope})`, `${result.tested} passed, ${result.failed} failed`,
    result.reason, trend, previous, median, cost, savedBytes > 0 ? `${savedBytes} bytes omitted` : ''].filter(Boolean).join(' · ');
}

export function createAutomaticChecks(data) {
  const paths = new Set();
  let observed = null, incomplete = false;
  function observe(event, ctx) {
    if (ctx.agent?.kind === 'sub') return;
    const changes = pathsOf(event);
    if (event.details?.changesOmitted > 0) incomplete = true;
    if (!changes.length && event.toolName === 'bash' && paths.size) {
      const check = observedCheck(event);
      if (check || event.details?.access !== 'read') observed = check;
    }
    for (const file of changes) {
      if (typeof file !== 'string' || !file || file.includes('://')) continue;
      paths.add(relative(ctx.cwd, resolve(ctx.cwd, file)));
      observed = null;
    }
  }
  async function finish(ctx, metrics) {
    if (!paths.size && !incomplete) return null;
    const files = [...paths].sort();
    const observation = observed;
    const omitted = incomplete;
    paths.clear();
    observed = null;
    incomplete = false;
    const project = realpathSync(ctx.cwd);
    const folder = lstatSync(data, { throwIfNoEntry: false });
    if (folder && !folder.isDirectory()) throw new Error('Unsafe evidence directory');
    const automatic = trusted(data, project);
    const started = Date.now();
    const source = automatic ? 'automatic' : 'observed';
    const result = automatic ? await verifyChanges(project, files) : observation ?? {
      status: 'unverified', tested: 0, failed: 0, checked: 0, suites: [], reason: 'no observed tests after last edit',
    };
    if (omitted && result.status === 'pass') {
      result.status = 'partial';
      result.reason = 'some changed files were omitted by the host';
    }
    const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : 'unknown';
    let history;
    try {
      const suites = automatic ? result.suites.map(suite => suiteIdentity(project, suite)) : result.suites;
      history = await recordOutcome(join(data, 'outcomes'), {
        ...metrics, project, model, files, source, total: files.length, ...result, suites,
        durationMs: metrics.durationMs + Date.now() - started, savedBytes: Math.max(0, metrics.savedBytes),
      });
    } catch {
      history = null;
    }
    return { ...result, source, trend: history?.trend ?? 'unknown', message: description(result, source, history, metrics.savedBytes) };
  }
  return { observe, finish };
}
