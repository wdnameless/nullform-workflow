import { createWorkingContext } from './working-context.mjs';
import { inspectPayload } from './overhead.mjs';
import { createAutomaticChecks } from './automatic-checks.mjs';
import { loadEffectiveConfig } from './config.mjs';

const core = new Set(['read', 'edit', 'write', 'bash', 'find', 'grep', 'glob', 'ask', 'wait', 'todo', 'lsp', 'yield', 'nullform_context']);
const assisted = new Set(['task', 'eval', 'ast_edit', 'ast_grep', 'web_search']);

export function selectTools(active, profile, domains) {
  if (profile === 'strict') return active;
  return active.filter(name => core.has(name) ||
    (profile === 'guided' && assisted.has(name)) ||
    (domains.includes('ui') && ['eval', 'task'].includes(name)) ||
    (domains.includes('audit') && ['task', 'ast_grep', 'web_search'].includes(name)));
}

function textBytes({ content }) {
  return typeof content === 'string' ? Buffer.byteLength(content) :
    content.reduce((sum, block) => sum + Buffer.byteLength(block.text), 0);
}

const amount = value => Number.isFinite(value) && value >= 0;
const money = value => amount(value) ? `$${value.toFixed(4)}` : 'unknown';

export function resourceMeter() {
  const started = Date.now();
  const children = new Map();
  const usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let requests = 0, calls = 0, total = 0, initialContext = null, peakContext = null;
  function record(usage, agent) {
    const cost = usage?.cost?.total;
    total = amount(cost) ? total + cost : NaN;
    if (agent) {
      const name = /^[a-z][a-z0-9_-]{0,40}$/i.test(agent) ? agent : 'child';
      children.set(name, amount(cost) ? (children.get(name) ?? 0) + cost : NaN);
    }
    for (const key of Object.keys(usageTotals)) usageTotals[key] += amount(usage?.[key]) ? usage[key] : NaN;
  }
  function turn({ message, toolResults }) {
    const usage = message.usage;
    const size = usage?.input + usage?.cacheRead + usage?.cacheWrite;
    if (!requests && size > 0) initialContext = size;
    if (size > 0) peakContext = Math.max(peakContext ?? 0, size);
    requests++;
    calls += toolResults.length;
    record(message.usage);
    for (const result of toolResults) {
      if (result.toolName !== 'task') continue;
      const details = result.details;
      if (details?.results?.length && details.results.every(r => r.usage)) {
        for (const child of details.results) record(child.usage, child.agent);
      } else record(details?.usage, 'children');
    }
  }
  function status(context) {
    const ctx = context ? `${context.tokens}/${context.contextWindow}` : 'unknown';
    const { input, cacheRead, cacheWrite } = usageTotals;
    const tokens = input + cacheRead + cacheWrite;
    const ratio = tokens > 0 ? `${Math.round(cacheRead / tokens * 100)}%` : 'unknown';
    const cost = requests ? money(total) : 'unknown';
    const breakdown = Array.from(children, ([name, value]) => `${name}=${money(value)}`).slice(0, 8);
    return [`CTX≈${ctx}`, `cache=${ratio}`, `cost=${cost}`, `time=${Math.floor((Date.now() - started) / 1000)}s`, `calls=${calls}`, ...breakdown].join(' ');
  }
  function summary() {
    return { initialContext, peakContext, toolCalls: calls, requests, durationMs: Date.now() - started,
      usage: { ...usageTotals }, cost: { total_usd: requests && amount(total) ? total : null } };
  }
  return { turn, status, summary };
}

export default function adaptive(pi, installation) {
  if (!installation && !process.env.NULLFORM_RUNTIME) return;
  const options = installation ?? JSON.parse(process.env.NULLFORM_RUNTIME);
  const z = pi.zod;
  let working, meter, lastRequest, automatic, feedback, savedBytes, enabled = true, ompConfig = null;
  function readPolicy(cwd) {
    try {
      const { config } = loadEffectiveConfig({ cwd: cwd || process.cwd() });
      return { enabled: Boolean(config.enabled && config.omp.adaptiveExtension), omp: config.omp };
    } catch {
      return { enabled: true, omp: { contextProjection: true, autoCheckOnStop: true } };
    }
  }
  function reset() {
    working = createWorkingContext();
    meter = resourceMeter();
    lastRequest = null;
    automatic = installation ? createAutomaticChecks(installation.data) : null;
    feedback = null;
    savedBytes = 0;
  }
  pi.on('session_start', async (_event, ctx) => {
    reset();
    const policy = readPolicy(ctx?.cwd);
    enabled = policy.enabled;
    ompConfig = policy.omp;
    if (!enabled || ctx.agent?.kind === 'sub') return;
    const active = pi.getActiveTools();
    const selected = options.nativeTools ? active : selectTools(active, options.profile, options.domains);
    if (selected.length !== active.length) await pi.setActiveTools(selected);
    if (options.metrics) process.stderr.write(`nullform_start ${JSON.stringify({ profile: options.profile, active: pi.getActiveTools().length, contextTool: pi.getActiveTools().includes('nullform_context') })}\n`);
  });
  if (installation) {
    pi.on('agent_start', () => {
      meter = resourceMeter();
      savedBytes = 0;
    });
    pi.on('tool_result', (event, ctx) => {
      if (!enabled || ompConfig?.autoCheckOnStop === false) return;
      automatic.observe(event, ctx);
    });
    pi.on('session_stop', async (event, ctx) => {
      const policy = readPolicy(ctx?.cwd);
      enabled = policy.enabled;
      ompConfig = policy.omp;
      if (!enabled || ompConfig?.autoCheckOnStop === false) return;
      if (event.signal.aborted || ctx.agent?.kind === 'sub') return;
      const session = automatic;
      let report;
      try {
        report = await session.finish(ctx, { ...meter.summary(), profile: options.profile, savedBytes });
      } catch {
        report = { status: 'unverified', message: 'Nullform UNVERIFIED · check failed to run; inspect trust settings and local storage.' };
      }
      if (!report || automatic !== session || event.signal.aborted) return;
      feedback = report.status;
      if (ctx.hasUI && ctx.mode !== 'print' && ctx.mode !== 'json') {
        ctx.ui.setStatus('nullform', `Nullform: ${feedback}`);
        ctx.ui.notify(report.message, feedback === 'pass' ? 'info' : 'warning');
      } else {
        process.stderr.write(`${report.message}\n`);
      }
    });
  }
  pi.on('session_switch', reset);
  pi.on('session_branch', reset);
  pi.on('turn_end', event => { meter.turn(event); });
  if (options.metrics) pi.on('agent_end', (_event, ctx) => {
    if (ctx.agent?.kind === 'sub') return;
    const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null;
    process.stderr.write(`nullform_metrics ${JSON.stringify({ model, arm: options.profile, ...meter.summary() })}\n`);
  });
  pi.on('before_provider_request', event => { lastRequest = inspectPayload(event.payload); });
  pi.on('context', (event, ctx) => {
    const policy = readPolicy(ctx?.cwd);
    enabled = policy.enabled;
    ompConfig = policy.omp;
    if (!enabled) return { messages: event.messages };
    const project = !options.rawContext && ompConfig?.contextProjection !== false && pi.getActiveTools().includes('nullform_context');
    const messages = project ? working.project(event.messages) : event.messages;
    if (installation && project) {
      for (let i = 0; i < messages.length; i++) {
        if (messages[i] === event.messages[i]) continue;
        savedBytes += textBytes(event.messages[i]) - textBytes(messages[i]);
      }
    }
    const previous = feedback && feedback !== 'pass' ? ` Last edit verification: ${feedback}. Check unresolved failures before building on that change.` : '';
    const status = { role: 'developer', content: meter.status(ctx.getContextUsage()) + previous, timestamp: Date.now() };
    return { messages: [...messages, status] };
  });
  pi.registerTool({
    name: 'nullform_context', label: 'Working context', approval: 'read', loadMode: 'essential',
    description: 'Inspect resource measurements and tool results. Pin or restore full output by id, drop it, extract lines (start/end), or checkpoint/restore projection by name. History stays unchanged.',
    parameters: z.object({
      action: z.enum(['inspect', 'pin', 'drop', 'extract', 'checkpoint', 'restore']),
      id: z.string().optional(), name: z.string().optional(), start: z.number().int().positive().optional(), end: z.number().int().positive().optional(),
    }),
    async execute(_id, args, _signal, _update, ctx) {
      const state = options.rawContext ? 'Projection disabled' : working.control(args);
      const text = args.action === 'inspect' ? `${meter.status(ctx.getContextUsage())}\n${JSON.stringify(lastRequest)}\n${state}` : state;
      return { content: [{ type: 'text', text }], details: {} };
    },
  });
}
