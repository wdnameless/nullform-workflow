#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const BASE_SKILLS = Object.freeze([
  "ccc",
  "gortex",
  "nullform-workflow-full",
  "codebase-design",
  "systematic-debugging",
  "test-driven-development",
  "requesting-code-review",
]);

export const DOMAIN_PROFILES = Object.freeze({
  ui: Object.freeze(["frontend-design", "ui-ux-pro-max", "better-ui", "apple-design"]),
  audit: Object.freeze(["adversarial-code-review", "hermaguard", "auditable-pipeline-review", "cross-modal-review"]),
});

const OVERRIDE_FLAGS = new Set(["--skills", "--skill", "--no-skills"]);
const SKILL_PATTERN = /^[A-Za-z0-9_*?][A-Za-z0-9_*?.+\-]*$/;

export const USAGE = `Usage:
  node tools/context-diet.mjs [--dry-run] [--domain <ui|audit>] [--ui] [--audit]
                             [--extra-skill <pattern>]... [-- <omp args...>]

Launch OMP with a lean, curated coding skill set (--skills) instead of the
full discovered skill list. Nothing is read from or written to any config,
and OMP is spawned directly (no shell).

Wrapper options:
  --dry-run            Preview selected skills without printing private arguments.
  --domain <ui|audit>  Add a domain profile. Repeatable or comma-separated.
                       Opt-in only: profiles are never enabled by default.
  --ui                 Shorthand for --domain ui.
  --audit              Shorthand for --domain audit.
  --extra-skill <p>    Add one explicit skill name or glob pattern (repeatable,
                       comma-separated). Deduped against the base/profile sets.
  -h, --help           Show this help.

Pass-through:
  Everything after -- is forwarded verbatim to omp. A bare prompt (the first
  positional argument) also starts pass-through. Example:
    node tools/context-diet.mjs --domain ui -- -p "restyle the hero section"

Overrides rejected:
  --skills, --skill and --no-skills are refused everywhere (the wrapper owns
  the single --skills argument). Use --extra-skill or --domain instead.

Environment:
  CONTEXT_DIET_OMP_BIN  Absolute path to omp (.exe), its JS CLI entry, or a
                        name resolved on PATH. Useful when omp is only a
                        .cmd shim without a resolvable JS entry.
`;

function isOverrideToken(token) {
  if (OVERRIDE_FLAGS.has(token)) return true;
  const eq = token.indexOf("=");
  return eq > 0 && OVERRIDE_FLAGS.has(token.slice(0, eq));
}

function assertNoOverride(token) {
  if (isOverrideToken(token)) {
    throw new Error(`refusing skill override ${JSON.stringify(token)}; the diet owns --skills, use --extra-skill or --domain`);
  }
}

function splitList(value) {
  return value.split(",").map((part) => part.trim()).filter(Boolean);
}

function addDomain(parsed, raw) {
  const domains = splitList(raw);
  if (!domains.length) throw new Error("empty --domain value");
  for (const part of domains) {
    const domain = part.toLowerCase();
    if (!Object.hasOwn(DOMAIN_PROFILES, domain)) {
      throw new Error(`unknown domain profile ${JSON.stringify(part)}; expected ui or audit`);
    }
    if (!parsed.domains.includes(domain)) parsed.domains.push(domain);
  }
}

function addExtraSkills(parsed, raw) {
  const parts = splitList(raw);
  if (parts.length === 0) throw new Error("empty --extra-skill value");
  for (const part of parts) {
    if (!SKILL_PATTERN.test(part)) {
      throw new Error(`invalid skill pattern ${JSON.stringify(part)}; expected a skill name or glob such as git-*`);
    }
    if (!parsed.extraSkills.includes(part)) parsed.extraSkills.push(part);
  }
}

function takeValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value === "--") throw new Error(`${flag} requires a value`);
  return value;
}

export function parseContextDietArgs(argv = []) {
  const parsed = { dryRun: false, help: false, domains: [], extraSkills: [], passthrough: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--" || !token.startsWith("-") || token === "-") {
      parsed.passthrough = argv.slice(token === "--" ? i + 1 : i);
      parsed.passthrough.forEach(assertNoOverride);
      break;
    }
    assertNoOverride(token);
    if (token === "-h" || token === "--help") {
      parsed.help = true;
      continue;
    }
    if (token === "--dry-run") {
      parsed.dryRun = true;
      continue;
    }
    if (token === "--ui") {
      addDomain(parsed, "ui");
      continue;
    }
    if (token === "--audit") {
      addDomain(parsed, "audit");
      continue;
    }
    const eq = token.indexOf("=");
    const flag = eq > 0 ? token.slice(0, eq) : token;
    const inlineValue = eq > 0 ? token.slice(eq + 1) : null;
    if (flag === "--domain" || flag === "--extra-skill" || flag === "--extra-skills") {
      const value = inlineValue ?? takeValue(argv, i, flag);
      if (inlineValue === null) i += 1;
      assertNoOverride(value);
      if (flag === "--domain") addDomain(parsed, value);
      else addExtraSkills(parsed, value);
      continue;
    }
    throw new Error(`unknown wrapper option ${JSON.stringify(token)}; put omp arguments after --`);
  }
  return parsed;
}

export function buildOmpArgs(parsed = {}) {
  const skills = new Set(BASE_SKILLS);
  for (const domain of parsed.domains ?? []) {
    if (!Object.hasOwn(DOMAIN_PROFILES, domain)) throw new Error(`unknown domain profile ${domain}`);
    for (const skill of DOMAIN_PROFILES[domain]) skills.add(skill);
  }
  for (const skill of parsed.extraSkills ?? []) skills.add(skill);
  const passthrough = parsed.passthrough ?? [];
  for (const token of passthrough) assertNoOverride(token);
  return ["--skills", [...skills].join(","), ...passthrough];
}

export function formatCommand(args) {
  return args.map((arg) => {
    const text = String(arg);
    if (text === "" || /[\s"']/.test(text)) return `"${text.replace(/(["\\])/g, "\\$1")}"`;
    return text;
  }).join(" ");
}

function isBatchFile(file) {
  return /\.(?:cmd|bat)$/i.test(file);
}

function isScriptFile(file) {
  return /\.(?:js|mjs|cjs)$/i.test(file);
}

function commandForFile(file) {
  if (isBatchFile(file)) return unwrapBatchFile(file);
  if (isScriptFile(file)) return { file: process.execPath, prefixArgs: [file] };
  return { file, prefixArgs: [] };
}

function unwrapBatchFile(file) {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    text = "";
  }
  const dir = dirname(file);
  const matches = text.matchAll(/%~dp0[\\/ ]"?([^"\r\n]+?\.(?:exe|js|mjs|cjs))"?/gi);
  for (const match of matches) {
    const entry = join(dir, match[1].replace(/^[\\/]+/, ""));
    if (!existsSync(entry)) continue;
    if (/[/\\]node\.exe$/i.test(entry)) continue;
    if (/\.exe$/i.test(entry)) return { file: entry, prefixArgs: [] };
    return { file: process.execPath, prefixArgs: [entry] };
  }
  throw new Error(`omp was found only as the batch shim ${JSON.stringify(file)} with no resolvable entry point; set CONTEXT_DIET_OMP_BIN to the omp executable or its JS CLI entry`);
}

function findOnPath(name, env, platform) {
  const isWin = platform === "win32";
  const pathValue = isWin ? (env.PATH ?? env.Path ?? "") : (env.PATH ?? "");
  const dirs = String(pathValue).split(isWin ? ";" : ":").filter(Boolean);
  const exts = isWin
    ? (extname(name) ? [""] : String(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map(ext => ext.trim().toLowerCase()).filter(ext => ext.startsWith(".") && !/[/\\]/.test(ext)))
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = ext ? join(dir, `${name}${ext}`) : join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveOmpLaunch({ env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  const override = String(env.CONTEXT_DIET_OMP_BIN ?? "").trim();
  if (override) {
    if (/[/\\]/.test(override) || extname(override)) {
      const file = isAbsolute(override) ? override : resolve(cwd, override);
      return commandForFile(file);
    }
    const found = findOnPath(override, env, platform);
    return found ? commandForFile(found) : { file: override, prefixArgs: [] };
  }
  const found = findOnPath("omp", env, platform);
  if (!found) return { file: "omp", prefixArgs: [] };
  return commandForFile(found);
}

export function main(argv = process.argv.slice(2), opts = {}) {
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const spawnImpl = opts.spawnImpl ?? spawnSync;
  let parsed;
  try {
    parsed = parseContextDietArgs(argv);
  } catch (err) {
    stderr.write(`context-diet: ${err.message}\nTry --help for usage.\n`);
    return 2;
  }
  if (parsed.help) {
    stdout.write(USAGE);
    return 0;
  }
  let ompArgs;
  try {
    ompArgs = buildOmpArgs(parsed);
  } catch (err) {
    stderr.write(`context-diet: ${err.message}\nTry --help for usage.\n`);
    return 2;
  }
  if (parsed.dryRun) {
    stdout.write(`${formatCommand(["omp", ...ompArgs.slice(0, 2)])}\n`);
    return 0;
  }
  let launch;
  try {
    launch = resolveOmpLaunch({ env: opts.env, platform: opts.platform, cwd: opts.cwd });
  } catch (err) {
    stderr.write(`context-diet: ${err.message}\n`);
    return 127;
  }
  const result = spawnImpl(launch.file, [...launch.prefixArgs, ...ompArgs], {
    cwd: opts.cwd ?? process.cwd(),
    env: opts.env ?? process.env,
    shell: false,
    stdio: "inherit",
  });
  if (result?.error) {
    stderr.write(`context-diet: failed to launch omp: ${result.error.message}\n`);
    return result.error.code === "ENOENT" ? 127 : 1;
  }
  if (result?.signal) {
    stderr.write(`context-diet: omp terminated by signal ${result.signal}\n`);
    return 1;
  }
  return typeof result?.status === "number" ? result.status : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
