import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

import {
  KNOWN_TASK_AGENTS,
  DAILY_MODEL,
  DAILY_ROLES,
  parseSelector,
  buildCatalogIndex,
  validateSelector,
} from "../daily-roles.mjs";

const TOOL = join(dirname(fileURLToPath(import.meta.url)), "..", "daily-roles.mjs");

const CATALOG = {
  models: [
    { provider: "opencode-go", kind: "chat", id: "muse-ember-1.1-free", selector: "opencode-go/muse-ember-1.1-free", thinking: ["minimal", "low", "medium", "high", "xhigh", "max"] },
    { provider: "openai-codex", kind: "chat", id: "gpt-6-astra", selector: "openai-codex/gpt-6-astra", thinking: ["low", "medium", "high"] },
    { provider: "plain-provider", kind: "chat", id: "basic-1", selector: "plain-provider/basic-1", thinking: [] },
  ],
};

const BASE_CONFIG = [
  "# my omp config — keep me",
  "providers:",
  "  webSearchOrder: # web stays",
  "    - brave",
  "    - google",
  "modelRoles:",
  "  default: openai-codex/gpt-6-astra:high # chat default (Astra)",
  "  smol: plain-provider/basic-1",
  "task:",
  "  maxConcurrency: 8",
  "  agentModelOverrides:",
  "    fixer: openai-codex/gpt-6-astra:high # old fallback-ish pin",
  "theme:",
  "  dark: titanium",
  "",
].join("\n");

function setup(configText = BASE_CONFIG) {
  const dir = mkdtempSync(join(tmpdir(), "daily-roles-"));
  const config = join(dir, "config.yml");
  const catalog = join(dir, "catalog.json");
  writeFileSync(config, configText, "utf8");
  writeFileSync(catalog, JSON.stringify(CATALOG), "utf8");
  return { dir, config, catalog };
}

function runCli(args, { config, catalog }) {
  const res = spawnSync(process.execPath, [TOOL, "--config", config, "--catalog", catalog, ...args], {
    encoding: "utf8",
  });
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
}

const sha256 = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

// ---------- pure selector/catalog validation ----------

test("parseSelector: provider/model and provider/model:effort", () => {
  assert.deepEqual(parseSelector("opencode-go/muse-ember-1.1-free"), {
    provider: "opencode-go", model: "muse-ember-1.1-free", effort: null, selector: "opencode-go/muse-ember-1.1-free",
  });
  assert.deepEqual(parseSelector("openai-codex/gpt-6-astra:high"), {
    provider: "openai-codex", model: "gpt-6-astra", effort: "high", selector: "openai-codex/gpt-6-astra",
  });
});

test("validateSelector: rejects fallback lists, junk, unknown models, bad effort", () => {
  const idx = buildCatalogIndex(CATALOG.models);
  assert.equal(validateSelector(idx, "opencode-go/muse-ember-1.1-free"), "opencode-go/muse-ember-1.1-free");
  assert.equal(validateSelector(idx, "openai-codex/gpt-6-astra:high"), "openai-codex/gpt-6-astra:high");
  // cross-provider fallback list must never be written
  assert.throws(() => validateSelector(idx, "openai-codex/gpt-6-astra,opencode-go/muse-ember-1.1-free"), /fallback|single/);
  assert.throws(() => validateSelector(idx, "no-slash"), /provider\/model/);
  assert.throws(() => validateSelector(idx, "ghost-provider/x"), /not in live catalog/);
  assert.throws(() => validateSelector(idx, "opencode-go/muse-ember-1.1-free:ultra"), /effort/);
  assert.throws(() => validateSelector(idx, "plain-provider/basic-1:high"), /effort/);
  assert.throws(() => validateSelector(idx, ""), /provider\/model/);
});

test("KNOWN_TASK_AGENTS has the 11 named task agents incl orchestrator + security-reviewer", () => {
  assert.equal(KNOWN_TASK_AGENTS.length, 11);
  assert.ok(KNOWN_TASK_AGENTS.includes("orchestrator"));
  assert.ok(KNOWN_TASK_AGENTS.includes("security-reviewer"));
  assert.equal(new Set(KNOWN_TASK_AGENTS).size, 11);
});

// ---------- CLI: show ----------

test("show: assignments only, no write, no unrelated dump", () => {
  const f = setup();
  try {
    const before = sha256(f.config);
    const r = runCli(["show"], f);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /modelRoles:/);
    assert.match(r.stdout, /default: openai-codex\/gpt-6-astra:high/);
    assert.match(r.stdout, /task\.maxConcurrency: 8/);
    assert.match(r.stdout, /agentModelOverrides:/);
    assert.match(r.stdout, /fixer: openai-codex\/gpt-6-astra:high/);
    assert.doesNotMatch(r.stdout, /titanium/); // unrelated theme key not dumped
    assert.equal(sha256(f.config), before);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

// ---------- CLI: preview vs apply ----------

test("--daily preview: plans 11 Muse pins + maxConcurrency 3, writes nothing", () => {
  const f = setup();
  try {
    const before = readFileSync(f.config, "utf8");
    const r = runCli(["set", "--daily"], f);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /preview/i);
    assert.match(r.stdout, /task\.maxConcurrency: 8 → 3/);
    for (const a of KNOWN_TASK_AGENTS) {
      assert.match(r.stdout, new RegExp(`task\\.agentModelOverrides\\.${a}: .* → ${DAILY_MODEL.replace(/\//g, "\\/")}`), a);
    }
    for (const role of DAILY_ROLES) {
      assert.match(r.stdout, new RegExp(`modelRoles\\.${role}: .* → ${DAILY_MODEL.replace(/\//g, "\\/")}`), role);
    }
    assert.doesNotMatch(r.stdout, /modelRoles\.default:/); // chat default never in --daily plan
    assert.match(r.stdout, /base_sha256: [0-9a-f]{64}/);
    assert.equal(readFileSync(f.config, "utf8"), before);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("--daily --apply: preserves comments, web, chat default, unrelated keys", () => {
  const f = setup();
  try {
    const r = runCli(["set", "--daily", "--apply"], f);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const text = readFileSync(f.config, "utf8");
    assert.match(text, /# my omp config — keep me/);
    assert.match(text, /# web stays/);
    assert.match(text, /default: openai-codex\/gpt-6-astra:high/); // chat default untouched
    assert.match(text, /dark: titanium/);
    assert.match(text, /- brave/);
    assert.match(text, /maxConcurrency: 3/);
    for (const a of KNOWN_TASK_AGENTS) {
      assert.match(text, new RegExp(`^ {4}${a}: ${DAILY_MODEL.replace(/\//g, "\\/")}(\\s|$)`, "m"), a);
    }
    for (const role of DAILY_ROLES) {
      assert.match(text, new RegExp(`^ {2}${role}: ${DAILY_MODEL.replace(/\//g, "\\/")}$`, "m"), `modelRoles.${role}`);
    }
    // idempotent: second apply reports no changes and leaves bytes identical
    const afterFirst = readFileSync(f.config, "utf8");
    const r2 = runCli(["set", "--daily", "--apply"], f);
    assert.equal(r2.status, 0, r2.stderr);
    assert.match(r2.stdout, /no changes/i);
    assert.equal(readFileSync(f.config, "utf8"), afterFirst);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("--daily creates task/agentModelOverrides when absent, keeps siblings", () => {
  const f = setup("modelRoles:\n  default: openai-codex/gpt-6-astra\ntheme:\n  dark: titanium\n");
  try {
    const r = runCli(["set", "--daily", "--apply"], f);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const text = readFileSync(f.config, "utf8");
    assert.match(text, /maxConcurrency: 3/);
    assert.match(text, /security-reviewer: opencode-go\/muse-ember-1\.1-free/);
    assert.match(text, /default: openai-codex\/gpt-6-astra$/m);
    assert.match(text, /dark: titanium/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

// ---------- CLI: per-agent / generic role ----------

test("set --agent/--role with effort: validated against catalog, preview then apply", () => {
  const f = setup();
  try {
    const bad = runCli(["set", "--agent", "fixer=ghost-provider/x", "--apply"], f);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr + bad.stdout, /not in live catalog|effort|provider\/model/);
    assert.match(readFileSync(f.config, "utf8"), /fixer: openai-codex\/gpt-6-astra:high/);

    const badEffort = runCli(["set", "--role", "smol=opencode-go/muse-ember-1.1-free:ultra", "--apply"], f);
    assert.notEqual(badEffort.status, 0);

    const badAgent = runCli(["set", "--agent", "fixxer=opencode-go/muse-ember-1.1-free", "--apply"], f);
    assert.notEqual(badAgent.status, 0);
    assert.match(badAgent.stderr + badAgent.stdout, /unknown agent/);

    const ok = runCli(["set", "--agent", "fixer=opencode-go/muse-ember-1.1-free:high", "--role", "smol=plain-provider/basic-1", "--apply"], f);
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    const text = readFileSync(f.config, "utf8");
    assert.match(text, /fixer: opencode-go\/muse-ember-1\.1-free:high/);
    assert.match(text, /smol: plain-provider\/basic-1/);
    assert.match(text, /default: openai-codex\/gpt-6-astra:high/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("set rejects cross-provider fallback value", () => {
  const f = setup();
  try {
    const r = runCli(["set", "--agent", "fixer=openai-codex/gpt-6-astra,opencode-go/muse-ember-1.1-free", "--apply"], f);
    assert.notEqual(r.status, 0);
    assert.match(readFileSync(f.config, "utf8"), /gpt-6-astra:high # old/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

// ---------- CLI: stale / unsafe ----------

test("stale write refused via --if-match mismatch; file untouched", () => {
  const f = setup();
  try {
    const before = readFileSync(f.config, "utf8");
    const r = runCli(["set", "--daily", "--apply", "--if-match", "0".repeat(64)], f);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr + r.stdout, /stale|changed|if-match/i);
    assert.equal(readFileSync(f.config, "utf8"), before);

    const goodHash = sha256(f.config);
    const ok = runCli(["set", "--daily", "--apply", "--if-match", goodHash], f);
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.match(readFileSync(f.config, "utf8"), /maxConcurrency: 3/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("invalid YAML refused, file untouched; missing config refused", () => {
  const f = setup("task:\n  maxConcurrency: [1, 2\nbroken: [\n");
  try {
    const before = readFileSync(f.config, "utf8");
    const r = runCli(["set", "--daily", "--apply"], f);
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(f.config, "utf8"), before);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }

  const dir = mkdtempSync(join(tmpdir(), "daily-roles-missing-"));
  try {
    const missing = join(dir, "nope.yml");
    const catalog = join(dir, "catalog.json");
    writeFileSync(catalog, JSON.stringify(CATALOG), "utf8");
    const r = runCli(["show"], { config: missing, catalog });
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(missing), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("--daily pins pre-existing unknown agentModelOverrides keys and custom modelRoles too", () => {
  const f = setup([
    "modelRoles:",
    "  default: openai-codex/gpt-6-astra",
    "  judge: openai-codex/gpt-6-astra:high",
    "task:",
    "  maxConcurrency: 9",
    "  agentModelOverrides:",
    "    custom-bot: openai-codex/gpt-6-astra:high",
    "    fixer: openai-codex/gpt-6-astra",
    "",
  ].join("\n"));
  try {
    const r = runCli(["set", "--daily", "--apply"], f);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const text = readFileSync(f.config, "utf8");
    assert.match(text, /^ {4}custom-bot: opencode-go\/muse-ember-1\.1-free$/m);
    assert.match(text, /^ {4}fixer: opencode-go\/muse-ember-1\.1-free$/m);
    assert.match(text, /^ {2}judge: opencode-go\/muse-ember-1\.1-free$/m); // custom role pinned
    assert.match(text, /^ {2}default: openai-codex\/gpt-6-astra$/m); // chat preserved
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("symlinked config: link preserved, target written, mode preserved", (t) => {
  const f = setup();
  try {
    const target = join(f.dir, "real-config.yml");
    writeFileSync(target, readFileSync(f.config, "utf8"), "utf8");
    chmodSync(target, 0o640);
    const link = join(f.dir, "link-config.yml");
    try {
      symlinkSync(target, link);
    } catch {
      t.skip("symlink creation not permitted");
      return;
    }
    const modeBefore = statSync(target).mode & 0o777;
    const r = runCli(["set", "--daily", "--apply"], { config: link, catalog: f.catalog });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(lstatSync(link).isSymbolicLink(), "config path must remain a symlink");
    const text = readFileSync(target, "utf8"); // written through to the real target
    assert.match(text, /maxConcurrency: 3/);
    assert.match(text, /^ {4}security-reviewer: opencode-go\/muse-ember-1\.1-free$/m);
    assert.equal(statSync(target).mode & 0o777, modeBefore, "target mode preserved across rename");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("models command lists live catalog selectors from --catalog file", () => {
  const f = setup();
  try {
    const r = runCli(["models"], f);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /opencode-go\/muse-ember-1\.1-free/);
    assert.match(r.stdout, /openai-codex\/gpt-6-astra/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
