import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { improve, findingId } from "../workflow/improve.mjs";

const modulePath = fileURLToPath(new URL("../workflow/improve.mjs", import.meta.url));
const moduleUrl = pathToFileURL(modulePath).href;

function fixture(t, state = {}) {
  const root = mkdtempSync(join(tmpdir(), "improve-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dir = join(root, "fixtures");
  mkdirSync(dir, { recursive: true });
  const full = {
    findings: [{ key: "a1", title: "Broken thing", file: "src/a.mjs", line: 3 }],
    fixClears: true, verifyFails: false, auditDuplicates: false,
    ...state,
  };
  const writeState = (s) => writeFileSync(join(root, "state.json"), JSON.stringify(s));
  writeState(full);
  const head = `import { readFileSync, writeFileSync, appendFileSync } from "node:fs";\nimport { findingId } from ${JSON.stringify(moduleUrl)};\nconsole.error("SECRET-LOG");\nconst load=()=>JSON.parse(readFileSync("state.json","utf8"));\nconst save=(s)=>writeFileSync("state.json",JSON.stringify(s));\n`;
  writeFileSync(join(dir, "audit.mjs"), `${head}const s=load();const list=s.findings.filter(f=>f.broken!==false).map(f=>{const{broken,reproduced,...r}=f;return r});if(s.auditDuplicates&&list[0])list.push({...list[0]});console.log(JSON.stringify({findings:list}));\n`);
  writeFileSync(join(dir, "reproduce.mjs"), `${head}const s=load();const f=s.findings.find(x=>findingId(x)===process.argv[2]);if(!f)process.exit(0);process.exit((f.reproduced??f.broken??true)?1:0);\n`);
  writeFileSync(join(dir, "fix.mjs"), `${head}appendFileSync("fix-calls.txt",process.argv[2]+"\\n");const s=load();if(s.fixClears){const f=s.findings.find(x=>findingId(x)===process.argv[2]);if(f)f.broken=false;save(s);}process.exit(0);\n`);
  writeFileSync(join(dir, "verify.mjs"), `${head}const s=load();if(s.verifyFails)process.exit(1);const id=process.argv[2];if(id){const f=s.findings.find(x=>findingId(x)===id);process.exit(f&&f.broken!==false?1:0);}process.exit(s.findings.some(f=>f.broken!==false)?1:0);\n`);
  const spec = (over = {}) => ({
    schemaVersion: 1, goal: "Fix reproduced findings and pass independent verification",
    budget: { maxRounds: 3, maxFixes: 10, maxDurationMs: 60000 },
    commands: Object.fromEntries(["audit", "reproduce", "fix", "verify"].map((k) => [k, [process.execPath, join(dir, `${k}.mjs`)]])),
    success: { requireVerify: true, allowEmptyAudit: false },
    ...over,
  });
  const writeSpec = (over = {}) => {
    const s = spec(over);
    writeFileSync(join(root, "spec.json"), JSON.stringify(s));
    return s;
  };
  const fixCalls = () => existsSync(join(root, "fix-calls.txt")) ? readFileSync(join(root, "fix-calls.txt"), "utf8").trim().split("\n").filter(Boolean) : [];
  return { root, dir, writeState, writeSpec, fixCalls, state: full };
}

test("finding ids are stable, key-based and dedup ignores duplicates", () => {
  assert.equal(findingId({ title: "  Broken   Thing ", file: "a.mjs" }), findingId({ title: "broken thing", file: "a.mjs" }));
  assert.equal(findingId({ key: "a1", title: "one" }), findingId({ key: "a1", title: "two" }));
  assert.notEqual(findingId({ title: "one" }), findingId({ title: "two" }));
});

test("preview runs audit and reproduce only, dedups, and never fixes or echoes logs", async (t) => {
  const f = fixture(t, { auditDuplicates: true });
  f.writeSpec();
  const r = await improve(f.root, { input: "spec.json", audit: true });
  assert.equal(r.ok, true);
  assert.equal(r.status, "preview");
  assert.equal(r.goalSuccess, false);
  assert.equal(r.mode, "preview");
  assert.equal(r.duplicatesRemoved, 1);
  assert.equal(r.findings.length, 1);
  assert.deepEqual(r.reproduced, [r.findings[0].id]);
  assert.deepEqual(f.fixCalls(), []);
  assert.equal(r.counts.fix, 0);
  assert.equal(r.counts.verify, 0);
  assert.doesNotMatch(JSON.stringify(r), /SECRET-LOG/);
});

test("execute fixes reproduced findings, re-audits clean and reaches explicit goal success", async (t) => {
  const f = fixture(t);
  f.writeSpec();
  const r = await improve(f.root, { input: join(f.root, "spec.json"), execute: true });
  assert.equal(r.ok, true);
  assert.equal(r.status, "goal-met");
  assert.equal(r.goalSuccess, true);
  assert.equal(r.rounds, 2);
  assert.equal(f.fixCalls().length, 1);
  assert.deepEqual(r.fixed, r.verified);
  assert.deepEqual(r.findings, []);
});

test("only reproduced findings are fixed; unreproduced remainder stops inconclusive", async (t) => {
  const f = fixture(t, { findings: [
    { key: "a1", title: "Real bug", file: "src/a.mjs" },
    { key: "b2", title: "False alarm", file: "src/b.mjs", reproduced: false },
  ] });
  f.writeSpec();
  const r = await improve(f.root, { input: "spec.json", execute: true });
  assert.equal(r.ok, false);
  assert.equal(r.status, "inconclusive");
  assert.equal(r.error, "no-reproduced-findings");
  assert.equal(f.fixCalls().length, 1);
  assert.equal(f.fixCalls()[0], findingId({ key: "a1", title: "Real bug", file: "src/a.mjs" }));
});

test("same reproduced set after a fix stops as no-progress without refixing", async (t) => {
  const f = fixture(t, { fixClears: false });
  writeFileSync(join(f.dir, "verify.mjs"), "process.exit(0);\n");
  f.writeSpec();
  const r = await improve(f.root, { input: "spec.json", execute: true });
  assert.equal(r.status, "no-progress");
  assert.equal(r.ok, false);
  assert.equal(r.goalSuccess, false);
  assert.equal(f.fixCalls().length, 1);
});

test("round and fix budgets stop the loop", async (t) => {
  const a = fixture(t);
  a.writeSpec({ budget: { maxRounds: 1, maxFixes: 10, maxDurationMs: 60000 } });
  const ra = await improve(a.root, { input: "spec.json", execute: true });
  assert.equal(ra.status, "stopped-budget");
  assert.equal(a.fixCalls().length, 1);
  const b = fixture(t, { findings: [
    { key: "a1", title: "One", file: "src/a.mjs" },
    { key: "b2", title: "Two", file: "src/b.mjs" },
  ] });
  b.writeSpec({ budget: { maxRounds: 3, maxFixes: 1, maxDurationMs: 60000 } });
  const rb = await improve(b.root, { input: "spec.json", execute: true });
  assert.equal(rb.status, "stopped-budget");
  assert.equal(b.fixCalls().length, 1);
});

test("stop file stops before any command runs", async (t) => {
  const f = fixture(t);
  f.writeSpec({ stopFile: "stop-here" });
  writeFileSync(join(f.root, "stop-here"), "stop");
  const r = await improve(f.root, { input: "spec.json", execute: true });
  assert.equal(r.status, "stopped-stop-file");
  assert.equal(r.ok, false);
  assert.deepEqual(r.counts, { audit: 0, reproduce: 0, fix: 0, verify: 0 });
});

test("invalid trusted input fails closed and runs nothing", async (t) => {
  const f = fixture(t);
  for (const over of [
    { goal: " " },
    { commands: "node audit.mjs" },
    { success: { requireVerify: false, allowEmptyAudit: true } },
    { budget: { maxRounds: 0, maxFixes: 1, maxDurationMs: 60000 } },
    { budget: { maxRounds: 1, maxFixes: 1, maxDurationMs: 10 } },
    { unexpected: true },
  ]) {
    f.writeSpec(over);
    const r = await improve(f.root, { input: "spec.json", execute: true });
    assert.equal(r.ok, false, JSON.stringify(over));
    assert.equal(r.status, "invalid-input");
    assert.deepEqual(r.counts, { audit: 0, reproduce: 0, fix: 0, verify: 0 });
  }
  assert.deepEqual(f.fixCalls(), []);
});

test("failed independent verify after a fix is inconclusive, never goal success", async (t) => {
  const f = fixture(t, { verifyFails: true });
  f.writeSpec();
  const r = await improve(f.root, { input: "spec.json", execute: true });
  assert.equal(r.status, "inconclusive");
  assert.equal(r.error, "verify-exit-1");
  assert.equal(r.goalSuccess, false);
  assert.equal(f.fixCalls().length, 1);
});

test("empty audit counts only when success explicitly allows it", async (t) => {
  const a = fixture(t, { findings: [] });
  a.writeSpec();
  const ra = await improve(a.root, { input: "spec.json", execute: true });
  assert.equal(ra.status, "inconclusive");
  assert.equal(ra.error, "empty-audit-not-accepted");
  const b = fixture(t, { findings: [] });
  b.writeSpec({ success: { requireVerify: true, allowEmptyAudit: true } });
  const rb = await improve(b.root, { input: "spec.json", execute: true });
  assert.equal(rb.status, "goal-met");
  assert.equal(rb.goalSuccess, true);
  assert.equal(rb.counts.verify, 1);
});

test("command timeout is inconclusive and oversized noisy audit output is never echoed", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, "reproduce.mjs"), "console.error('SECRET-LOG');while(true){}\n");
  f.writeSpec({ timeoutMs: 250 });
  const r = await improve(f.root, { input: "spec.json", execute: true });
  assert.equal(r.status, "inconclusive");
  assert.equal(r.error, "reproduce-timeout");
  assert.deepEqual(f.fixCalls(), []);
  assert.doesNotMatch(JSON.stringify(r), /SECRET-LOG/);
  const g = fixture(t);
  writeFileSync(join(g.dir, "audit.mjs"), "console.error('SECRET-LOG');console.log(JSON.stringify({findings:[],pad:'x'.repeat(200000)}));\n");
  g.writeSpec({ timeoutMs: 5000 });
  const rg = await improve(g.root, { input: "spec.json", execute: true });
  assert.equal(rg.status, "inconclusive");
  assert.match(rg.error, /^audit-(output-overflow|timeout)$/);
  assert.doesNotMatch(JSON.stringify(rg), /SECRET-LOG|xxx/);
});

test("CLI preview exits zero with JSON and invalid invocation exits nonzero", async (t) => {
  const f = fixture(t);
  f.writeSpec();
  const cli = fileURLToPath(new URL("../workflow.mjs", import.meta.url));
  const ok = spawnSync(process.execPath, [cli, "improve", "--root", f.root, "--input", "spec.json"], { encoding: "utf8", cwd: f.root });
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.status, "preview");
  assert.deepEqual(f.fixCalls(), []);
  assert.equal(parsed.counts.audit, 0);
  const bad = spawnSync(process.execPath, [cli, "improve", "--root", f.root], { encoding: "utf8", cwd: f.root });
  assert.notEqual(bad.status, 0);
  assert.equal(JSON.parse(bad.stdout).ok, false);
  const exec = spawnSync(process.execPath, [cli, "improve", "--root", f.root, "--input", "spec.json", "--execute"], { encoding: "utf8", cwd: f.root });
  assert.equal(exec.status, 0, exec.stderr);
  assert.equal(JSON.parse(exec.stdout).status, "goal-met");
});
