import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runInit } from "../../bin/nullform.mjs";
import { readInstallationState } from "../installation/state.mjs";
import {
  DEFAULT_CONFIG,
  extractAgentPolicy,
  getConfigValue,
  getGlobalConfigPath,
  getProjectConfigPath,
  loadEffectiveConfig,
  setConfigKey,
  validateConfigObject,
} from "../workflow/config.mjs";
import { saveSetupConfig } from "../workflow/onboarding.mjs";
import { startSetupUi } from "../workflow/setup-ui.mjs";

function sandbox(t, prefix = "nullform-onboarding-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE_|CODEX_|OPENCODE_|OPENCLAW_|OPENHUMAN_|HERMES_|OMP_|NULLFORM_|NPM_CONFIG_|npm_config_)/i.test(key)) delete env[key];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    NULLFORM_USER_HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    APPDATA: join(home, "AppData", "Roaming"),
    NF_NO_OPEN: "1",
    CI: "1",
  });
  return { root, home, project, env };
}

function pipedIO(inputText) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.end(inputText);
  let stdout = "";
  let stderr = "";
  return {
    stdin,
    stdout: { isTTY: true, write: (chunk) => { stdout += chunk; } },
    stderr: { write: (chunk) => { stderr += chunk; } },
    isTTY: true,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

test("agent role models validate selectors, merge across scopes, and reach factory policy", t => {
  const { home, project, env } = sandbox(t);
  assert.deepEqual(Object.keys(DEFAULT_CONFIG.agents.roles), [
    "orchestrator", "designer", "fixer", "reviewer", "oracle", "explorer", "librarian",
  ]);
  assert.equal(validateConfigObject(DEFAULT_CONFIG, { allowPartial: false }).ok, true);
  assert.equal(validateConfigObject({ agents: { roles: { oracle: "anthropic/claude-opus:high" } } }).ok, true);
  assert.equal(validateConfigObject({ agents: { roles: { oracle: "" } } }).ok, true);
  assert.equal(validateConfigObject({ agents: { roles: { oracle: "bad selector" } } }).ok, false);
  assert.equal(validateConfigObject({ agents: { roles: { oracle: "a/b,c/d" } } }).ok, false);
  assert.equal(validateConfigObject({ agents: { roles: { unknown: "a/b" } } }).ok, false);
  assert.equal(validateConfigObject({ agents: { other: {} } }).ok, false);

  const globalPath = getGlobalConfigPath(home, env);
  const projectPath = getProjectConfigPath(project);
  setConfigKey(globalPath, "agents.roles.oracle", "anthropic/claude-opus:high");
  setConfigKey(globalPath, "agents.roles.fixer", "openai/gpt-5-mini");
  setConfigKey(projectPath, "agents.roles.fixer", "openai/gpt-5");
  const loaded = loadEffectiveConfig({ cwd: project, userHome: home, env }).config;
  assert.equal(loaded.agents.roles.oracle, "anthropic/claude-opus:high");
  assert.equal(loaded.agents.roles.fixer, "openai/gpt-5");
  assert.equal(loaded.agents.roles.designer, "");
  assert.equal(getConfigValue(loaded, "agents.roles.oracle"), "anthropic/claude-opus:high");
  assert.deepEqual(extractAgentPolicy(loaded).roles, loaded.agents.roles);
});

test("choosing a flow never confirms a later installation", async t => {
  const { home, project, env } = sandbox(t);
  const io = pipedIO("y\n1\nn\n");
  const code = await runInit({ harness: "claude", userHome: home }, { ...io, cwd: project, env });
  assert.equal(code, 1);
  assert.match(io.getStdout(), /Proceed with installation/);
  assert.equal(existsSync(join(home, ".nullform", "installation.json")), false);
});

test("UI saves to the project displayed even when launched elsewhere", async t => {
  const { root, home, project, env } = sandbox(t);
  setConfigKey(getGlobalConfigPath(home, env), "mode", "factory");
  setConfigKey(getProjectConfigPath(project), "mode", "lite");
  const server = await startSetupUi({ cwd: root, projectRoot: project, userHome: home, env });
  t.after(() => server.close());
  const headers = { "x-nullform-token": server.token, "content-type": "application/json" };
  const state = await (await fetch(new URL("/api/state", server.url), { headers })).json();
  assert.equal(state.config.mode, "lite");
  assert.equal(state.scopes.global.config.mode, "factory");
  const response = await fetch(new URL("/api/config", server.url), {
    method: "POST", headers, body: JSON.stringify({ scope: "project", patch: { mode: "strict" } }),
  });
  assert.equal((await response.json()).path, state.scopes.project.path);
  assert.equal(loadEffectiveConfig({ cwd: project, userHome: home, env }).config.mode, "strict");
  assert.equal(existsSync(join(root, ".nullform.json")), false);
});

for (const scope of ["global", "project"]) {
test(`interactive init edits ${scope} settings after returning from preview`, async t => {
  const { home, project, env } = sandbox(t, "nullform-init-config-");
  if (scope === "project") setConfigKey(getProjectConfigPath(project), "mode", "lite");
  const root = join(home, ".nullform", "claude");
  const installCalls = [];
  const input = [
    "quick",
    "1",
    "..",
    "2",
    "en",
    "strict",
    "why-only",
    "openai/gpt-5:high",
    "",
    "openai/gpt-5-mini",
    "",
    "anthropic/claude-opus:high",
    "",
    "",
    "y",
  ].join("\n");
  const io = pipedIO(input);
  const code = await runInit(
    { harness: "claude", userHome: home, root },
    {
      ...io,
      cwd: project,
      env,
      installHarness(options) {
        installCalls.push(options);
        return {
          harness: options.harness,
          root: options.root,
          userHome: options.userHome,
          dryRun: options.dryRun,
          filesToCopy: ["CLAUDE.md"],
          adapters: [join(options.userHome, ".claude", "CLAUDE.md")],
          managedFiles: {},
        };
      },
      runDoctor() {
        return { ok: true, checks: [], summary: { pass: 1, fail: 0, warn: 0, skip: 0 } };
      },
    },
  );
  assert.equal(code, 0, io.getStderr() || io.getStdout());
  assert.deepEqual(installCalls.map(call => call.dryRun), [true, true, false]);
  assert.equal(installCalls.at(-1).flow, "quick");
  assert.match(io.getStdout(), new RegExp(`Config:\\s+${scope}`));
  const configPath = scope === "project" ? getProjectConfigPath(project) : getGlobalConfigPath(home, env);
  if (scope === "project") assert.equal(existsSync(getGlobalConfigPath(home, env)), false);
  assert.equal(existsSync(configPath), true);
  const saved = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(saved.mode, "strict");
  assert.equal(saved.language, "en");
  assert.equal(saved.coding.commentsPolicy, "why-only");
  assert.equal(saved.agents.roles.orchestrator, "openai/gpt-5:high");
  assert.equal(saved.agents.roles.fixer, "openai/gpt-5-mini");
  assert.equal(saved.agents.roles.oracle, "anthropic/claude-opus:high");
  assert.equal(saved.agents.roles.designer, undefined);
  const effective = loadEffectiveConfig({ cwd: project, userHome: home, env }).config;
  assert.equal(effective.agents.roles.reviewer, "");
  assert.equal(effective.enabled, true);
});
}

test("setup UI server gates the API, serves the app, and validates writes", async t => {
  const { home, project, env } = sandbox(t, "nullform-ui-api-");
  const server = await startSetupUi({ cwd: project, env, userHome: home, port: 0 });
  try {
    const page = await fetch(server.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") || "", /default-src 'none'/);
    const html = await page.text();
    assert.equal(html.includes("__NULLFORM_TOKEN__"), false);
    assert.ok(html.includes(server.token));
    assert.match(html, /Agent roles/);

    const denied = await fetch(new URL("/api/state", server.url));
    assert.equal(denied.status, 403);
    const headers = { "x-nullform-token": server.token };
    const stateRes = await fetch(new URL("/api/state", server.url), { headers });
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.ok, true);
    assert.equal(state.roles.length, 7);
    assert.equal(state.harnesses.length, 8);
    assert.equal(state.scopes.global.path, join(home, ".nullform", "config.json"));
    assert.equal(state.scopes.project.path, join(project, ".nullform.json"));

    const saveRes = await fetch(new URL("/api/config", server.url), {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        scope: "global",
        patch: {
          mode: "strict",
          agents: { roles: { oracle: "anthropic/claude-opus:high", fixer: "openai/gpt-5-mini" } },
        },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json();
    assert.equal(saved.ok, true);
    assert.equal(saved.changed, true);
    const effective = loadEffectiveConfig({ cwd: project, userHome: home, env }).config;
    assert.equal(effective.mode, "strict");
    assert.equal(effective.agents.roles.oracle, "anthropic/claude-opus:high");
    assert.equal(effective.agents.roles.fixer, "openai/gpt-5-mini");

    const badRes = await fetch(new URL("/api/config", server.url), {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ scope: "global", patch: { agents: { roles: { oracle: "bad,selector" } } } }),
    });
    assert.equal(badRes.status, 400);
    assert.equal((await badRes.json()).error, "INVALID_CONFIG");
    assert.equal(loadEffectiveConfig({ cwd: project, userHome: home, env }).config.mode, "strict");

    const noToken = await fetch(new URL("/api/config", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "global", patch: { mode: "lite" } }),
    });
    assert.equal(noToken.status, 403);
  } finally {
    await server.close();
  }
});

test("setup UI installs a clean harness and saves project-scoped config", async t => {
  const { root, home, project, env } = sandbox(t, "nullform-ui-install-");
  const server = await startSetupUi({ cwd: project, env, userHome: home, port: 0 });
  try {
    const headers = { "x-nullform-token": server.token, "content-type": "application/json" };
    const installRes = await fetch(new URL("/api/install", server.url), {
      method: "POST",
      headers,
      body: JSON.stringify({ harness: "claude", projectRoot: project }),
    });
    const installText = await installRes.text();
    assert.equal(installRes.status, 200, installText);
    const installed = JSON.parse(installText);
    assert.equal(installed.ok, true);
    assert.equal(installed.harness, "claude");
    assert.equal(installed.installation.harness, "claude");
    const state = readInstallationState(home);
    assert.equal(state.harness, "claude");
    assert.equal(existsSync(join(state.root, "CLAUDE.md")), true);
    assert.equal(existsSync(join(home, ".claude", "CLAUDE.md")), true);

    const projectConfig = join(project, ".nullform.json");
    const save = await fetch(new URL("/api/config", server.url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        scope: "project",
        patch: { agents: { roles: { reviewer: "openai/gpt-5:high" } } },
      }),
    });
    assert.equal(save.status, 200, await save.text());
    assert.equal(existsSync(projectConfig), true);
    const contents = JSON.parse(readFileSync(projectConfig, "utf8"));
    assert.equal(contents.agents.roles.reviewer, "openai/gpt-5:high");
    assert.equal(contents.mode, undefined);
    const refreshed = await (await fetch(new URL("/api/state", server.url), { headers })).json();
    assert.equal(refreshed.config.agents.roles.reviewer, "openai/gpt-5:high");

    const projectWrite = await fetch(new URL("/api/config", server.url), {
      method: "POST",
      headers,
      body: JSON.stringify({ scope: "project", patch: { mode: "lite" } }),
    });
    assert.equal(projectWrite.status, 200);
    assert.equal(loadEffectiveConfig({ cwd: project, userHome: home, env }).config.mode, "lite");

    const outside = await fetch(new URL("/api/config", server.url), {
      method: "POST",
      headers,
      body: JSON.stringify({ scope: "root", patch: { mode: "strict" } }),
    });
    assert.equal(outside.status, 400);
    assert.equal(existsSync(join(root, ".nullform.json")), false);
  } finally {
    await server.close();
  }
});

test("saveSetupConfig rejects empty-shape patches and invalid scopes", () => {
  const root = mkdtempSync(join(tmpdir(), "nullform-save-"));
  try {
    assert.throws(() => saveSetupConfig({ cwd: root, userHome: root, scope: "nope", patch: { mode: "lite" } }), { code: "INVALID_SCOPE" });
    assert.throws(() => saveSetupConfig({ cwd: root, userHome: root, patch: [] }), { code: "INVALID_PATCH" });
    assert.throws(() => saveSetupConfig({ cwd: root, userHome: root, patch: { agents: { roles: { oracle: "sk-1234567890abcdefghijklmnop" } } } }), { code: "INVALID_CONFIG" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
