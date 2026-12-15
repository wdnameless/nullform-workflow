import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const EXT_PATH = resolve(here, "../../../agent/extensions/google-decision.ts");

function runBun(t, body) {
  let bunOk = false;
  try {
    bunOk = spawnSync("bun", ["--version"], { encoding: "utf8", shell: false, windowsHide: true }).status === 0;
  } catch {}
  if (!bunOk || !existsSync(EXT_PATH)) {
    t.skip("bun or google-decision extension unavailable");
    return;
  }
  const code = [
    'import assert from "node:assert/strict";',
    "import { createGoogleDecisionExtension, getEffectiveNativeSkills } from " + JSON.stringify(pathToFileURL(EXT_PATH).href) + ";",
    "function mockPi(commands) {",
    "  const handlers = new Map();",
    "  const logs = [];",
    "  return { handlers, logs, on(e, h) { handlers.set(e, h); }, getCommands: () => commands, logger: { warn: (m) => logs.push(String(m)) } };",
    "}",
    'const SKILLS = [{ source: "skill", name: "skill:s1", description: "desc one" }, { source: "skill", name: "skill:s2", description: "desc two" }];',
    "function fetchReturning(payload, counter) {",
    "  return async () => { if (counter) counter.n++; if (typeof payload === 'string') return { ok: true, json: async () => ({ answers: {} }) }; return { ok: true, json: async () => ({ answers: { skill: { choice: payload.skill, confidence: payload.confidence, probabilities: {} } } }) }; };",
    "}",
    "const TASK = 'please refactor the dashboard collectors module structure';",
    "async function runOnce(options, pi, ctx) {",
    "  const ext = createGoogleDecisionExtension(options);",
    "  await ext(pi);",
    "  const h = pi.handlers.get('before_agent_start');",
    "  assert.ok(h, 'before_agent_start must be registered');",
    "  return h({ type: 'before_agent_start', prompt: TASK }, ctx || { agent: { kind: 'main' } });",
    "}",
    body,
  ].join("\n");
  const res = spawnSync("bun", ["-e", code], { encoding: "utf8", shell: false, windowsHide: true, timeout: 60000 });
  assert.equal(res.status, 0, "bun failed:\n" + res.stdout + "\n" + res.stderr);
}

test("google-decision: roster strictly requires source skill", (t) => {
  runBun(t, [
    "const pi = mockPi([...SKILLS, { source: 'prompt', name: 'skill:spoof', description: 'x' }, { source: 'extension', name: 'skill:spoof2', description: 'y' }, null]);",
    "const skills = getEffectiveNativeSkills(pi);",
    "assert.equal(skills.length, 2);",
    "assert.deepEqual(skills.map((s) => s.name), ['s1', 's2']);",
    "assert.equal(getEffectiveNativeSkills({}), null);",
  ].join("\n"));
});

test("google-decision: high confidence suggests exact skill", (t) => {
  runBun(t, [
    "const pi = mockPi(SKILLS);",
    "const res = await runOnce({ env: { GOOGLE_AI_STUDIO_API_KEY: 'k' }, fetchFn: fetchReturning({ skill: 's1', confidence: 0.95 }) }, pi);",
    "assert.ok(res && res.message, 'high confidence must suggest');",
    "assert.equal(res.message.content, '[Google Decision] Recommended skill: s1');",
  ].join("\n"));
});

test("google-decision: low, invalid and ghost decisions stay silent", (t) => {
  runBun(t, [
    "assert.equal(await runOnce({ env: { GOOGLE_AI_STUDIO_API_KEY: 'k' }, fetchFn: fetchReturning({ skill: 's1', confidence: 0.79 }) }, mockPi(SKILLS)), undefined);",
    "assert.equal(await runOnce({ env: { GOOGLE_AI_STUDIO_API_KEY: 'k' }, fetchFn: fetchReturning({ skill: 's1', confidence: 1.05 }) }, mockPi(SKILLS)), undefined);",
    "assert.equal(await runOnce({ env: { GOOGLE_AI_STUDIO_API_KEY: 'k' }, fetchFn: fetchReturning('not json') }, mockPi(SKILLS)), undefined);",
    "assert.equal(await runOnce({ env: { GOOGLE_AI_STUDIO_API_KEY: 'k' }, fetchFn: fetchReturning({ skill: 'ghost', confidence: 0.99 }) }, mockPi(SKILLS)), undefined);",
  ].join("\n"));
});

test("google-decision: no key, opt-out, secret prompt and sub-agent never call the API", (t) => {
  runBun(t, [
    "let counter = { n: 0 };",
    "assert.equal(await runOnce({ env: {}, home: '/nonexistent-home-xyz', fetchFn: fetchReturning({ skill: 's1', confidence: 0.99 }, counter) }, mockPi(SKILLS)), undefined);",
    "assert.equal(counter.n, 0);",
    "assert.equal(await runOnce({ env: { GOOGLE_AI_STUDIO_API_KEY: 'k', GOOGLE_DECISION_OPTOUT: '1' }, fetchFn: fetchReturning({ skill: 's1', confidence: 0.99 }, counter) }, mockPi(SKILLS)), undefined);",
    "assert.equal(counter.n, 0);",
    "assert.equal(await runOnce({ env: { GOOGLE_AI_STUDIO_API_KEY: 'k' }, fetchFn: fetchReturning({ skill: 's1', confidence: 0.99 }, counter) }, mockPi(SKILLS), { agent: { kind: 'sub' } }), undefined);",
    "assert.equal(counter.n, 0);",
    "const piSecret = mockPi(SKILLS);",
    "const extSecret = createGoogleDecisionExtension({ env: { GOOGLE_AI_STUDIO_API_KEY: 'k' }, fetchFn: fetchReturning({ skill: 's1', confidence: 0.99 }, counter) });",
    "await extSecret(piSecret);",
    "const secretRes = await piSecret.handlers.get('before_agent_start')({ type: 'before_agent_start', prompt: 'my api_key = abcdefghijklmnop please refactor this module' }, { agent: { kind: 'main' } });",
    "assert.equal(secretRes, undefined);",
    "assert.equal(counter.n, 0);",
  ].join("\n"));
});

test("google-decision: generateContent fallback for non-decision models", (t) => {
  runBun(t, [
    "const pi = mockPi(SKILLS);",
    "const fetchFn = async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ skill: 's2', confidence: 0.9 }) }] } }] }) });",
    "const res = await runOnce({ env: { GOOGLE_AI_STUDIO_API_KEY: 'k' }, model: 'gemini-2.5-flash', fetchFn }, pi);",
    "assert.ok(res && res.message, 'flash fallback must suggest');",
    "assert.equal(res.message.content, '[Google Decision] Recommended skill: s2');",
  ].join("\n"));
});

test("google-decision: multi-question answers add model hint and clarify lines", (t) => {
  runBun(t, [
    "const payload = { answers: { skill: { choice: 's1', confidence: 0.95, probabilities: { s1: 0.95 } }, complexity: { score: 2.94, confidence: 0.95, probabilities: { 0: 0.01, 1: 0.02, 2: 0.03, 3: 0.94 }, legend: { 0: 'small', 1: 'medium', 2: 'complex', 3: 'architectural' } }, clarify: { noul: 0.91, confidence: 0.91 } } };",
    "const pi = mockPi(SKILLS);",
    "const res = await runOnce({ env: { GOOGLE_AI_STUDIO_API_KEY: 'k' }, fetchFn: async () => ({ ok: true, json: async () => payload }) }, pi);",
    "assert.ok(res && res.message, 'multi answers must suggest');",
    "assert.ok(res.message.content.includes('[Google Decision] Recommended skill: s1'));",
    "assert.ok(res.message.content.includes('Model hint: architectural (complexity 2.94/3)'));",
    "assert.ok(res.message.content.includes('Clarify first: task looks ambiguous (0.91).'));",
    "const quiet = { answers: { skill: { choice: 's1', confidence: 0.95 }, clarify: { noul: 0.2, confidence: 0.9 } } };",
    "const res2 = await runOnce({ env: { GOOGLE_AI_STUDIO_API_KEY: 'k' }, fetchFn: async () => ({ ok: true, json: async () => quiet }) }, mockPi(SKILLS));",
    "assert.equal(res2.message.content, '[Google Decision] Recommended skill: s1');",
  ].join("\n"));
});

test("google-decision: fetch errors are sanitized in logs", (t) => {
  runBun(t, [
    "const pi = mockPi(SKILLS);",
    "const res = await runOnce({ env: { GOOGLE_AI_STUDIO_API_KEY: 'k' }, fetchFn: async () => { throw new Error('boom supersecretvalue'); } }, pi);",
    "assert.equal(res, undefined);",
    "assert.ok(!pi.logs.join(' ').includes('supersecretvalue'), 'logs must not contain raw error text');",
  ].join("\n"));
});
