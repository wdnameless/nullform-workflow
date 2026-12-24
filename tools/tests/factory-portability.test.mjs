import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyHarnessAdapter } from "../installation/adapters.mjs";
import { resolveNpmInvocation } from "../package-archive.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const CLI_REL = "bin/nullform.mjs";
const INIT_HARNESSES = ["codex", "claude", "omp"];
const HOST_ENV_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "OPENCODE_CONFIG_DIR",
  "OMP_CONFIG_DIR",
  "OPENCLAW_STATE_DIR",
  "HERMES_HOME",
  "HERMES_DATA_DIR_SUFFIX",
  "HERMES_SUPERVISED_CHILD",
  "HERMES_S6_SUPERVISED_CHILD",
  "HERMES_GATEWAY_EXTERNAL_SUPERVISOR",
];

function createTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function isolatedEnv(userHome) {
  const env = {
    ...process.env,
    HOME: userHome,
    USERPROFILE: userHome,
    NULLFORM_USER_HOME: userHome,
    LOCALAPPDATA: join(userHome, "AppData", "Local"),
    XDG_CONFIG_HOME: join(userHome, ".config"),
  };
  for (const key of HOST_ENV_KEYS) delete env[key];
  return env;
}

async function runProcess(command, args, { cwd, env = process.env, timeoutMs = 60000, shell = false } = {}) {
  const request = promisify(execFile)(command, args, { cwd, env, shell, windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  request.child.stdin?.end();
  try {
    return { status: 0, ...await request };
  } catch (error) {
    if (!Number.isInteger(error.code)) throw error;
    return { status: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

function parseJsonOutput(result, label) {
  assert.ok(result.stdout.trim(), `${label}: ${result.stderr.slice(0, 600)}`);
  return JSON.parse(result.stdout);
}

async function runNpm(args, { cwd, env = process.env, timeoutMs = 60000 } = {}) {
  const invocation = resolveNpmInvocation(process.env);
  return runProcess(invocation.command, [...invocation.prefixArgs, ...args], {
    cwd,
    env,
    timeoutMs,
    shell: invocation.shell,
  });
}

async function preparePackedSource(baseDir) {
  const packDir = join(baseDir, "pack");
  const installDir = join(baseDir, "installed");
  const packCache = join(baseDir, "npm-pack-cache");
  mkdirSync(packDir, { recursive: true });
  mkdirSync(installDir, { recursive: true });

  const pack = await runNpm(["pack", "--ignore-scripts", "--offline", "--json", "--pack-destination", packDir], {
    cwd: REPO_ROOT,
    env: { ...process.env, npm_config_cache: packCache },
  });
  assert.equal(pack.status, 0, `npm pack failed: status=${pack.status}\nstdout=${pack.stdout}\nstderr=${pack.stderr}`);

  let filename = null;
  try {
    const info = JSON.parse(pack.stdout.trim());
    if (Array.isArray(info) && info[0] && typeof info[0].filename === "string") filename = info[0].filename;
  } catch {}
  if (!filename) filename = readdirSync(packDir).find((name) => name.endsWith(".tgz")) || null;
  assert.ok(filename, `npm pack produced no tarball: ${pack.stdout}`);
  const tarball = join(packDir, filename);
  assert.ok(existsSync(tarball), `npm pack tarball missing at ${tarball}`);

  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const dependencies = Object.entries(manifest.dependencies).map(([name, version]) => {
    const path = join(REPO_ROOT, 'node_modules', name);
    assert.equal(JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')).version, version);
    return path;
  });
  const install = await runNpm([
    "install",
    "--prefix", installDir,
    "--ignore-scripts",
    "--offline",
    "--no-audit",
    "--no-fund",
    "--no-save",
    "--no-package-lock",
    "--omit=dev",
    "--install-links",
    ...dependencies, tarball,
  ], { cwd: installDir, env: { ...process.env, npm_config_cache: packCache } });
  assert.equal(install.status, 0, `npm install --offline failed: status=${install.status}\nstdout=${install.stdout}\nstderr=${install.stderr}`);

  const savedRoot = join(installDir, "node_modules", "nullform-workflow");
  const cli = join(savedRoot, CLI_REL);
  assert.ok(existsSync(cli), `installed package CLI missing at ${cli}`);
  return { name: "packed", cli, savedRoot };
}

function routedNativeDocs(harness, root, userHome) {
  if (harness === "codex") {
    return [
      join(root, "AGENTS.md"),
      join(userHome, ".codex", "AGENTS.md"),
    ];
  }
  if (harness === "claude") {
    return [
      join(root, "CLAUDE.md"),
      join(userHome, ".claude", "CLAUDE.md"),
    ];
  }
  if (harness === "omp") {
    return [join(userHome, ".omp", "agent", "AGENTS.md")];
  }
  return [];
}

function assertFactoryPointer(docPath, installedRoot, label) {
  assert.ok(existsSync(docPath), `${label}: routed native document missing at ${docPath}`);
  const content = readFileSync(docPath, "utf8");
  const factoryFile = join(installedRoot, "core", "FACTORY.md");
  assert.ok(existsSync(factoryFile), `${label}: installed core/FACTORY.md missing at ${factoryFile}`);

  const slashContent = content.replace(/\\/g, "/");
  const slashFactory = factoryFile.replace(/\\/g, "/");
  const absoluteHit = process.platform === "win32"
    ? slashContent.toLowerCase().includes(slashFactory.toLowerCase())
    : slashContent.includes(slashFactory);
  const relativeHit = /(?:^|[^A-Za-z0-9_/-])(?:\.\/)?core\/FACTORY\.md(?![A-Za-z0-9_/-])/.test(slashContent);
  assert.ok(
    absoluteHit || relativeHit,
    `${label}: ${docPath} lacks factory activation pointing to installed ${factoryFile}\ncontent=${content.slice(0, 1000)}`
  );
}

async function initWithSource(source, baseDir) {
  return Promise.all(INIT_HARNESSES.map(async (harness) => {
    const root = join(baseDir, `${source.name}-${harness}-root`);
    const userHome = join(baseDir, `${source.name}-${harness}-home`);
    mkdirSync(root, { recursive: true });
    mkdirSync(userHome, { recursive: true });
    const result = await runProcess(process.execPath, [
      source.cli,
      "init",
      "--harness", harness,
      "--root", root,
      "--user-home", userHome,
      "--yes",
      "--json",
      "--skip-release-check",
    ], {
      cwd: baseDir,
      env: isolatedEnv(userHome),
      timeoutMs: 240000,
    });
    const json = parseJsonOutput(result, `${source.name}/${harness} init`);
    assert.equal(result.status, 0, `${source.name}/${harness} init exited ${result.status}\nstdout=${result.stdout}\nstderr=${result.stderr}`);
    assert.equal(json.ok, true, `${source.name}/${harness} init did not report ok: ${result.stdout}`);
    assert.equal(json.harness, harness, `${source.name}/${harness} init harness mismatch`);
    assert.equal(json.root, resolve(root), `${source.name}/${harness} init root mismatch`);
    assert.ok(existsSync(join(root, CLI_REL)), `${source.name}/${harness} installed CLI missing at ${join(root, CLI_REL)}`);
    for (const docPath of routedNativeDocs(harness, root, userHome)) {
      assertFactoryPointer(docPath, root, `${source.name}/${harness}`);
    }
    return { harness, root, userHome, json };
  }));
}

function createFactoryClient(cli, projectDir, label) {
  const home = join(projectDir, ".isolated-home");
  const inputsDir = join(projectDir, "inputs");
  mkdirSync(home, { recursive: true });
  mkdirSync(inputsDir, { recursive: true });
  const env = isolatedEnv(home);

  const writeInput = (name, value) => {
    const relative = `inputs/${name}`;
    writeFileSync(join(projectDir, relative), JSON.stringify(value), "utf8");
    return relative;
  };
  const call = async (action, task, inputName, { expectFailure = false } = {}) => {
    const args = [cli, "factory", action, "--task", task];
    if (inputName) args.push("--input", inputName);
    const result = await runProcess(process.execPath, args, { cwd: projectDir, env, timeoutMs: 60000 });
    const json = parseJsonOutput(result, `${label} factory ${action}`);
    if (expectFailure) {
      assert.notEqual(result.status, 0, `${label} factory ${action} unexpectedly succeeded: ${result.stdout}`);
    } else {
      assert.equal(result.status, 0, `${label} factory ${action} exited ${result.status}\nstdout=${result.stdout}\nstderr=${result.stderr}`);
    }
    return { json, status: result.status };
  };
  const statusOf = async (task) => (await call("status", task, undefined)).json;
  return { writeInput, call, statusOf };
}

async function assertFactoryContract(cli, projectDir, label) {
  const { writeInput, call, statusOf } = createFactoryClient(cli, projectDir, label);

  const task = "answer-gate";
  const lesson = "Verify the artifact through the gate before accepting";
  const started = await call("start", task, writeInput("start.json", {
    goal: "Produce answer.txt containing the exact value 42",
    questions: ["Which exact value must answer.txt contain?"],
  }));
  assert.equal(started.json.phase, "intake", `${label}: start must enter intake`);
  assert.equal((await statusOf(task)).phase, "intake", `${label}: status must be intake after start`);

  await call("decide", task, writeInput("decide-forged-before-review.json", {
    receipt: "forged-before-review",
    decision: "accept",
    reply: "Принимаю",
    lesson: "forged lesson must not persist",
  }), { expectFailure: true });
  assert.notEqual((await statusOf(task)).phase, "accepted", `${label}: decide before review must not accept`);

  const planned = await call("plan", task, writeInput("plan.json", {
    answers: ["42"],
    steps: ["Write 42 into answer.txt", "Run the requirement check"],
    files: ["answer.txt"],
    requirements: [{
      text: "answer.txt returns 42",
      check: [
        process.execPath,
        "-e",
        "if(require('fs').readFileSync('answer.txt','utf8')!=='42')process.exit(1)",
      ],
    }],
  }));
  assert.equal(planned.json.phase, "implement", `${label}: plan must enter implement`);
  assert.equal((await statusOf(task)).phase, "implement", `${label}: status must be implement after plan`);

  await call("decide", task, writeInput("decide-before-review.json", {
    receipt: "not-issued",
    decision: "accept",
    reply: "Принимаю",
    lesson: "premature acceptance must fail",
  }), { expectFailure: true });
  const afterPremature = await statusOf(task);
  assert.ok(!["acceptance", "accepted"].includes(afterPremature.phase), `${label}: premature decide reached ${afterPremature.phase}`);

  const reviewInput = writeInput("review.json", { summary: "Check answer.txt content", findings: [] });
  writeFileSync(join(projectDir, "answer.txt"), "wrong", "utf8");
  await call("review", task, reviewInput, { expectFailure: true });
  const afterFailedReview = await statusOf(task);
  assert.ok(
    !["acceptance", "accepted"].includes(afterFailedReview.phase),
    `${label}: incorrect answer must fail review gate, got phase ${afterFailedReview.phase}`
  );

  await call("decide", task, writeInput("decide-after-failed-review.json", {
    receipt: "failed-review-receipt",
    decision: "accept",
    reply: "Принимаю",
    lesson: "failed gate must not accept",
  }), { expectFailure: true });
  assert.notEqual((await statusOf(task)).phase, "accepted", `${label}: failed review must not allow acceptance`);

  writeFileSync(join(projectDir, "answer.txt"), "42", "utf8");
  const reviewed = await call("review", task, reviewInput);
  assert.equal(reviewed.json.phase, "acceptance", `${label}: passing review must enter acceptance`);
  assert.equal(typeof reviewed.json.receipt, "string", `${label}: passing review must return receipt string`);
  assert.ok(reviewed.json.receipt.length > 0, `${label}: receipt must be non-empty`);
  assert.equal((await statusOf(task)).phase, "acceptance", `${label}: status must be acceptance after review`);

  await call("decide", task, writeInput("decide-tampered.json", {
    receipt: `${reviewed.json.receipt}-tampered`,
    decision: "accept",
    reply: "Принимаю",
    lesson: "tampered receipt must not persist",
  }), { expectFailure: true });
  assert.notEqual((await statusOf(task)).phase, "accepted", `${label}: tampered receipt must not accept`);

  const accepted = await call("decide", task, writeInput("decide.json", {
    receipt: reviewed.json.receipt,
    decision: "accept",
    reply: "Принимаю",
    lesson,
  }));
  assert.equal(accepted.json.phase, "accepted", `${label}: decide must enter accepted`);
  assert.equal((await statusOf(task)).phase, "accepted", `${label}: status must be accepted after decide`);

  const nextTask = "answer-gate-followup";
  const nextStarted = await call("start", nextTask, writeInput("start-next.json", {
    goal: "Export answer.txt with a second value",
    questions: [],
  }));
  assert.equal(nextStarted.json.phase, "intake", `${label}: second start must enter intake`);
  assert.ok(Array.isArray(nextStarted.json.lessons), `${label}: second start must return lessons array`);
  assert.ok(
    nextStarted.json.lessons.some((record) => record && typeof record === "object" && record.lesson === lesson),
    `${label}: lessons must include the accepted lesson: ${JSON.stringify(nextStarted.json.lessons)}`
  );
  assert.equal((await statusOf(nextTask)).phase, "intake", `${label}: new task status must be intake`);
}

test("factory CLI and init routing work from checkout and from npm packed installed archive", async () => {
  const baseDir = createTempDir("factory-portability-");
  try {
    const checkout = { name: "checkout", cli: join(REPO_ROOT, CLI_REL) };
    const packed = await preparePackedSource(baseDir);
    assert.notEqual(resolve(packed.cli), resolve(checkout.cli), "packed source must execute its installed archive copy");

    for (const source of [checkout, packed]) {
      const inits = await initWithSource(source, baseDir);
      await Promise.all(inits.map(async ({ harness, root }) => {
        const projectDir = join(baseDir, `${source.name}-${harness}-project`);
        mkdirSync(projectDir);
        await assertFactoryContract(join(root, CLI_REL), projectDir, `${source.name}/${harness}`);
      }));
    }
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("remaining host adapters route factory activation to installed core/FACTORY.md", () => {
  const baseDir = createTempDir("factory-adapter-parity-");
  try {
    const targetRoot = join(baseDir, "root");
    const projectRoot = join(baseDir, "project");
    const hostHome = join(baseDir, "host-home");
    const coreDir = join(targetRoot, "core");
    mkdirSync(coreDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(hostHome, { recursive: true });
    writeFileSync(join(coreDir, "FACTORY.md"), "# Factory\n", "utf8");
    const slashRoot = targetRoot.replace(/\\/g, "/");
    const expectedDocs = {
      opencode: join(targetRoot, "AGENTS.md"),
      cursor: join(projectRoot, ".cursor", "rules", "00-workflow.mdc"),
      openclaw: join(targetRoot, "AGENTS.md"),
      hermes: join(targetRoot, "AGENTS.md"),
      openhuman: join(targetRoot, "AGENTS.md"),
      custom: join(projectRoot, "AGENTS.md"),
    };

    for (const harness of Object.keys(expectedDocs)) {
      const writeAdapter = (filePath, content) => {
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(filePath, content, "utf8");
      };
      const readExisting = (filePath) => (existsSync(filePath) ? readFileSync(filePath, "utf8") : "");
      const plan = { warnings: [], managedFiles: {}, activation: null };
      applyHarnessAdapter(harness, {
        targetRoot,
        projectRoot,
        hostHome,
        slashRoot,
        report: { modules: {} },
        shouldWriteHome: false,
        hostManifest: { instructionsFile: "AGENTS.md" },
        plan,
        options: { managedFiles: {} },
        hermesActivation: { activation: { status: "none" }, writes: [], warnings: [] },
        writeAdapter,
        readExisting,
      });
      assertFactoryPointer(expectedDocs[harness], targetRoot, `adapter/${harness}`);
    }
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});
