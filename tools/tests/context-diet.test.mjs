import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BASE_SKILLS,
  DOMAIN_PROFILES,
  buildOmpArgs,
  formatCommand,
  main,
  parseContextDietArgs,
  resolveOmpLaunch,
} from "../context-diet.mjs";

const CLI = fileURLToPath(new URL("../context-diet.mjs", import.meta.url));

function capture() {
  const io = { out: "", err: "" };
  io.stdout = { write: (text) => { io.out += text; } };
  io.stderr = { write: (text) => { io.err += text; } };
  return io;
}

test("default parse yields only the lean base set via a single --skills argument", () => {
  const args = buildOmpArgs(parseContextDietArgs([]));
  assert.equal(args[0], "--skills");
  assert.equal(args[1], BASE_SKILLS.join(","));
  assert.equal(args.filter((arg) => arg === "--skills").length, 1);
  assert.equal(args.length, 2);
  assert.ok(BASE_SKILLS.length <= 8);
});

test("domain profiles are opt-in and deduped in order", () => {
  assert.deepEqual(parseContextDietArgs(["--domain", "ui"]).domains, ["ui"]);
  assert.deepEqual(parseContextDietArgs(["--ui", "--domain", "audit,ui"]).domains, ["ui", "audit"]);
  const ui = buildOmpArgs(parseContextDietArgs(["--domain", "ui"]));
  assert.equal(ui[1], [...BASE_SKILLS, ...DOMAIN_PROFILES.ui].join(","));
  const both = buildOmpArgs(parseContextDietArgs(["--audit", "--ui"]));
  assert.equal(both[1], [...BASE_SKILLS, ...DOMAIN_PROFILES.audit, ...DOMAIN_PROFILES.ui].join(","));
  assert.throws(() => parseContextDietArgs(["--domain", "backend"]), /unknown domain profile/);
  assert.throws(() => parseContextDietArgs(["--domain"]), /requires a value/);
});

test("explicit --extra-skill values append once, support commas and globs", () => {
  const parsed = parseContextDietArgs(["--extra-skill", "git-*,docker", "--extra-skills=ccc,github"]);
  assert.deepEqual(parsed.extraSkills, ["git-*", "docker", "ccc", "github"]);
  const args = buildOmpArgs(parsed);
  assert.ok(args[1].endsWith(",git-*,docker,github"));
  assert.equal(args[1].split(",").filter((skill) => skill === "ccc").length, 1);
  assert.throws(() => parseContextDietArgs(["--extra-skill", ""]), /empty --extra-skill/);
  assert.throws(() => parseContextDietArgs(["--extra-skill", "-evil"]), /invalid skill pattern/);
  assert.throws(() => parseContextDietArgs(["--extra-skill", "has space"]), /invalid skill pattern/);
});

test("skill overrides are rejected before and after -- and as bare prompt tail", () => {
  for (const argv of [
    ["--skills", "everything"],
    ["--skills=everything"],
    ["--skill", "/somewhere"],
    ["--no-skills"],
    ["--dry-run", "--", "--skills", "everything"],
    ["--", "-p", "--skills=everything"],
    ["fix it", "--no-skills"],
  ]) {
    assert.throws(() => parseContextDietArgs(argv), /refusing skill override/, argv.join(" "));
  }
  assert.throws(() => buildOmpArgs({ passthrough: ["--skills", "x"] }), /refusing skill override/);
});

test("args after -- and bare prompts pass through transparently", () => {
  const parsed = parseContextDietArgs(["--domain", "audit", "--", "-p", "review this diff", "--model", "opus"]);
  assert.deepEqual(parsed.passthrough, ["-p", "review this diff", "--model", "opus"]);
  assert.deepEqual(buildOmpArgs(parsed).slice(2), parsed.passthrough);
  const bare = parseContextDietArgs(["--ui", "restyle the hero"]);
  assert.deepEqual(bare.passthrough, ["restyle the hero"]);
  assert.deepEqual(bare.domains, ["ui"]);
});

test("unknown wrapper flags are rejected and must use -- for omp args", () => {
  assert.throws(() => parseContextDietArgs(["--model", "opus"]), /unknown wrapper option/);
  assert.throws(() => parseContextDietArgs(["-p", "hi"]), /unknown wrapper option/);
});

test("formatCommand quotes only what needs quoting", () => {
  assert.equal(formatCommand(["omp", "--skills", "a,b"]), "omp --skills a,b");
  assert.equal(formatCommand(["omp", "-p", "fix the build"]), 'omp -p "fix the build"');
  assert.equal(formatCommand(["omp", ""]), 'omp ""');
});

test("--dry-run prints the logical command, exits 0, and never spawns", () => {
  const io = capture();
  let spawned = false;
  const code = main(["--dry-run", "--domain", "ui", "--", "-p", "restyle hero"], {
    stdout: io.stdout,
    stderr: io.stderr,
    spawnImpl: () => { spawned = true; return { status: 0 }; },
  });
  assert.equal(code, 0);
  assert.equal(spawned, false);
  assert.equal(io.err, "");
  assert.match(io.out, /frontend-design/);
  assert.doesNotMatch(io.out, /restyle hero/);
});

test("--help prints usage and exits 0 without spawning", () => {
  const io = capture();
  const code = main(["--help"], { stdout: io.stdout, stderr: io.stderr, spawnImpl: () => { throw new Error("must not spawn"); } });
  assert.equal(code, 0);
  assert.match(io.out, /--extra-skill/);
  assert.match(io.out, /node tools\/context-diet\.mjs/);
});

test("usage errors exit 2 on stderr with no spawn", () => {
  const io = capture();
  const code = main(["--skills", "everything"], { stdout: io.stdout, stderr: io.stderr, spawnImpl: () => { throw new Error("must not spawn"); } });
  assert.equal(code, 2);
  assert.match(io.err, /refusing skill override/);
  assert.equal(io.out, "");
});

test("launch spawns omp directly with shell:false and inherited stdio", () => {
  const io = capture();
  const calls = [];
  const code = main(["--", "-p", "hi"], {
    stdout: io.stdout,
    stderr: io.stderr,
    env: { PATH: "" },
    spawnImpl: (file, args, opts) => { calls.push({ file, args, opts }); return { status: 7 }; },
  });
  assert.equal(code, 7);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "omp");
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.stdio, "inherit");
  assert.deepEqual(calls[0].args, ["--skills", BASE_SKILLS.join(","), "-p", "hi"]);
});

test("spawn ENOENT maps to 127", () => {
  const io = capture();
  const err = Object.assign(new Error("spawn omp ENOENT"), { code: "ENOENT" });
  const code = main([], { stdout: io.stdout, stderr: io.stderr, env: { PATH: "" }, spawnImpl: () => ({ error: err }) });
  assert.equal(code, 127);
  assert.match(io.err, /failed to launch omp/);
});

test("POSIX PATH does not resolve a neighbouring Windows executable", () => {
  const dir = mkdtempSync(join(tmpdir(), "context-diet-"));
  try {
    writeFileSync(join(dir, "omp.exe"), "");
    writeFileSync(join(dir, "omp"), "");
    const launch = resolveOmpLaunch({ env: { PATH: ".", PATHEXT: ".EXE" }, platform: "linux", cwd: dir });
    assert.equal(launch.file, join(dir, "omp"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a named PATH override can use a numeric executable extension", () => {
  const dir = mkdtempSync(join(tmpdir(), "context-diet-"));
  try {
    writeFileSync(join(dir, "agent.x64"), "");
    const env = { CONTEXT_DIET_OMP_BIN: "agent", PATH: ".", PATHEXT: ".X64" };
    const launch = resolveOmpLaunch({ env, platform: "win32", cwd: dir });
    assert.equal(launch.file, join(dir, "agent.x64"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows PATH ignores malformed suffixes and respects the first valid PATHEXT entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "context-diet-"));
  try {
    writeFileSync(join(dir, "ompbad"), "");
    writeFileSync(join(dir, "omp.exe"), "");
    const launch = resolveOmpLaunch({ env: { PATH: dir, PATHEXT: "bad; .EXE ;.CMD" }, platform: "win32" });
    assert.equal(launch.file, join(dir, "omp.exe"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveOmpLaunch unwraps a Windows .cmd shim pointing at a JS entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "context-diet-"));
  try {
    writeFileSync(join(dir, "cli.js"), "", "utf8");
    writeFileSync(join(dir, "node.exe"), "");
    writeFileSync(join(dir, "omp.cmd"), '@ECHO off\r\n"%~dp0\\node.exe"  "%~dp0\\cli.js" %*\r\n', "utf8");
    const launch = resolveOmpLaunch({ env: { PATH: dir, PATHEXT: ".CMD;.EXE" }, platform: "win32", cwd: dir });
    assert.equal(launch.file, process.execPath);
    assert.deepEqual(launch.prefixArgs, [join(dir, "cli.js")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI dry-run via node exits 0 and prints one omp line anywhere", () => {
  const res = spawnSync(process.execPath, [CLI, "--dry-run", "--audit", "--extra-skill", "git-*", "--", "-p", "audit this"], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr);
  const line = res.stdout.trim();
  assert.ok(line.startsWith("omp --skills "));
  assert.ok(line.includes("adversarial-code-review"));
  assert.ok(line.includes("git-*"));
  assert.ok(!line.includes("audit this"));
});

test("CLI rejects overrides via node with exit 2", () => {
  const res = spawnSync(process.execPath, [CLI, "--skills", "everything"], { encoding: "utf8", shell: false, windowsHide: true });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /refusing skill override/);
});
