import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { main as launch, resolveOmpLaunch, parseContextDietArgs, buildOmpArgs } from '../context-diet.mjs';
import { selectAutonomy } from '../model-router.mjs';
import { compare } from './compare.mjs';
import { inspectOverhead } from './overhead.mjs';

const string = { type: 'string' };
const flag = { type: 'boolean' };
const extension = fileURLToPath(new URL('./adaptive-extension.js', import.meta.url));
const guidance = {
  guided: 'Identify the goal, constraints and affected callers. Make the smallest appropriate change, verify it and report evidence and limits. Preserve all required approval and acceptance gates.',
  autonomous: 'Choose your implementation strategy. Preserve all required approvals, verification and independent acceptance.',
  strict: 'Apply the strict Nullform workflow from skill://nullform-workflow-full and core/PORTABLE.md. Satisfy the applicable tier gates, including frozen tests and independent acceptance where required.',
};

function flags(args, options) {
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  if (tokens.length !== Object.keys(values).length) throw new Error('Duplicate runtime option');
  return values;
}

function render(cwd, env) {
  const { file, prefixArgs } = resolveOmpLaunch({ cwd, env });
  const capture = extra => {
    const result = spawnSync(file, [...prefixArgs, 'render-system', ...extra], {
      cwd, env, shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30000,
    });
    if (result.status !== 0 || !result.stdout?.trim()) throw new Error('OMP render-system failed or returned no data');
    return result.stdout;
  };
  return { system: capture([]), tools: capture(['--tool-prompts']) };
}

function captureFile(path) {
  const info = statSync(path);
  if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error('Invalid capture size');
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof data?.system !== 'string' || typeof data.tools !== 'string' ||
      (data.usedTools != null && !Array.isArray(data.usedTools))) throw new Error('Invalid capture format');
  return data;
}

export function overhead(args, { cwd = process.cwd(), env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const options = flags(args, { render: flag, input: string, json: flag });
    if (options.render && options.input !== undefined) throw new Error('Choose one source');
    let source = 'bootstrap-only';
    let capture;
    if (options.render) {
      source = 'omp-render-system';
      capture = render(cwd, env);
    } else if (options.input !== undefined) {
      source = 'operator-capture';
      capture = captureFile(resolve(cwd, options.input));
    } else {
      capture = { system: readFileSync(new URL('../../agent/AGENTS.md', import.meta.url), 'utf8'), tools: '' };
    }
    stdout.write(JSON.stringify({ source, report: inspectOverhead(capture) }) + '\n');
    return 0;
  } catch {
    stderr.write('Cannot measure overhead. Use --render in a trusted OMP workspace or --input with JSON {system, tools}.\n');
    return 2;
  }
}

export function runtime(args, deps = {}) {
  const { cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr, env = process.env } = deps;
  try {
    const split = args.indexOf('--');
    const tail = split < 0 ? [] : args.slice(split + 1);
    const options = flags(split < 0 ? args : args.slice(0, split), {
      model: string, evidence: string, profile: string, domain: string, 'dry-run': flag, 'native-tools': flag, 'raw-context': flag, metrics: flag,
    });
    if (tail.some(a => /^(?:--(?:model|provider|models|tools|no-tools|config|system-prompt|system-prompt-template)|-m)(?:=|$)/.test(a))) {
      throw new Error('Use wrapper options to select model and profile');
    }
    const request = options.profile ?? 'auto';
    const model = options.model;
    if (model !== undefined && !/^[\w.-]+\/[\w.-]+(?::[\w-]+)?$/.test(model)) throw new Error('Use an exact provider/model selector');
    if (options.evidence !== undefined && !model) throw new Error('--evidence requires --model');
    const evidence = options.evidence === undefined ? null : compare(cwd, { input: options.evidence });
    const recommendation = selectAutonomy(model, evidence);
    const profile = request === 'auto' ? recommendation.profile : request;
    if (!Object.hasOwn(guidance, profile)) throw new Error('Unknown profile');
    const diet = options.domain === undefined ? [] : ['--domain', options.domain];
    const parsed = parseContextDietArgs(diet);
    const nativeTools = profile === 'strict' || !!options['native-tools'];
    const config = { profile, domains: parsed.domains, nativeTools, rawContext: !!options['raw-context'], metrics: !!options.metrics };
    const pass = ['--extension', extension, '--append-system-prompt', guidance[profile]];
    if (model) pass.push('--model', model);
    const launchArgs = [...diet, '--', ...pass, ...tail];
    if (options['dry-run']) {
      const skills = buildOmpArgs(parseContextDietArgs(launchArgs))[1].split(',');
      stdout.write(JSON.stringify({ ...config, model: model ?? null, recommendation, skills, executed: false }) + '\n');
      return 0;
    }
    return launch(launchArgs, { ...deps, cwd, env: { ...env, NULLFORM_RUNTIME: JSON.stringify(config) } });
  } catch (error) {
    stderr.write(`runtime: ${error instanceof SyntaxError ? 'invalid evidence JSON' : error.message}\n`);
    return 2;
  }
}
