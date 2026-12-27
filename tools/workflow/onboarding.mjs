import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONCRETE_HARNESSES, readInstallationState } from "../installation/state.mjs";
import { discoverCandidatesDetailed } from "../install-harness.mjs";
import { runDoctor } from "../doctor.mjs";
import { AGENT_ROLES, isValidModelSelector } from "./agent-roles.mjs";
import {
  DEFAULT_CONFIG,
  getGlobalConfigPath,
  getProjectConfigPath,
  loadEffectiveConfig,
  resolveConfigUserHome,
  updateConfigFile,
  validateConfigObject,
} from "./config.mjs";

const HARNESS_MATRIX = new URL("../harness-matrix.json", import.meta.url);

function harnessCatalog() {
  try {
    const entries = JSON.parse(readFileSync(HARNESS_MATRIX, "utf8"));
    const byId = new Map(entries.filter((entry) => entry?.id).map((entry) => [entry.id, entry]));
    return CONCRETE_HARNESSES.map((id) => ({
      id,
      label: byId.get(id)?.label || id,
      description: byId.get(id)?.description || "",
      runtime: byId.get(id)?.runtime || "unverified",
    }));
  } catch {
    return CONCRETE_HARNESSES.map((id) => ({ id, label: id, description: "", runtime: "unverified" }));
  }
}

function doctorSummary(installation, { userHome, env }) {
  if (!installation) return null;
  try {
    const report = runDoctor({
      harness: installation.root,
      targetHarness: installation.harness,
      userHome,
      hostHome: installation.hostHome,
      hostManifest: installation.hostManifest,
      projectRoot: installation.projectRoot,
      env,
      mode: "installed",
      skipReleaseCheck: true,
    });
    const checks = Array.isArray(report.checks) ? report.checks : [];
    return {
      ok: Boolean(report.ok),
      pass: checks.filter((check) => check.status === "pass").length,
      warn: checks.filter((check) => check.status === "warn").length,
      fail: checks.filter((check) => check.status === "fail").length,
      failures: checks
        .filter((check) => check.status === "fail")
        .slice(0, 5)
        .map((check) => ({ id: check.id, detail: check.detail || "" })),
    };
  } catch (error) {
    return { ok: false, error: error.message, pass: 0, warn: 0, fail: 1, failures: [] };
  }
}

export function buildSetupState({ cwd = process.cwd(), userHome, env = process.env, projectRoot, includeDoctor = true } = {}) {
  const home = resolveConfigUserHome(userHome, env);
  const project = resolve(projectRoot || cwd);
  const loaded = loadEffectiveConfig({ cwd: project, userHome: home, env, includeGlobal: true });
  let installation = null;
  let installationError = null;
  try {
    installation = readInstallationState(home);
  } catch (error) {
    installationError = error.message;
  }
  let detected = [];
  try {
    detected = discoverCandidatesDetailed({ userHome: home, projectRoot: project, env });
  } catch {
    detected = [];
  }
  return {
    ok: true,
    config: loaded.config,
    defaults: DEFAULT_CONFIG,
    sources: loaded.sources,
    roles: AGENT_ROLES,
    harnesses: harnessCatalog(),
    detected,
    projectRoot: project,
    userHome: home,
    defaultScope: loaded.sources.project.exists ? "project" : "global",
    scopes: {
      global: { ...loaded.sources.global, config: loaded.globalConfig },
      project: loaded.sources.project,
    },
    installation: installation
      ? {
          harness: installation.harness,
          root: installation.root,
          projectRoot: installation.projectRoot || null,
          version: installation.version,
        }
      : null,
    installationError,
    doctor: includeDoctor ? doctorSummary(installation, { userHome: home, env }) : null,
  };
}

export function saveSetupConfig({ cwd = process.cwd(), userHome, env = process.env, scope = "global", patch }) {
  if (!["global", "project"].includes(scope)) {
    throw Object.assign(new Error('Config scope must be "global" or "project"'), { code: "INVALID_SCOPE" });
  }
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw Object.assign(new Error("Config patch must be a JSON object"), { code: "INVALID_PATCH" });
  }
  const check = validateConfigObject(patch, { allowPartial: true });
  if (!check.ok) {
    throw Object.assign(new Error(check.errors.join("; ")), { code: "INVALID_CONFIG" });
  }
  const home = resolveConfigUserHome(userHome, env);
  const project = resolve(cwd);
  const targetPath = scope === "project" ? getProjectConfigPath(project) : getGlobalConfigPath(home, env);
  const changed = Object.keys(patch).length > 0;
  if (changed) updateConfigFile(targetPath, patch);
  const loaded = loadEffectiveConfig({ cwd: project, userHome: home, env });
  return {
    ok: true,
    changed,
    scope,
    path: targetPath,
    config: loaded.config,
    sources: loaded.sources,
  };
}

function writeLine(output, text) {
  if (output && typeof output.write === "function") output.write(text);
}

function cleanAnswer(answer) {
  return typeof answer === "string" ? answer.trim().toLowerCase() : null;
}

async function promptChoice(session, output, question, allowed, current) {
  while (true) {
    writeLine(output, `${question} [${current}]: `);
    const answer = cleanAnswer(await session.ask(""));
    if (answer === null) return null;
    if (answer === "") return current;
    if (allowed.includes(answer)) return answer;
    writeLine(output, `Invalid value. Choose one of: ${allowed.join(", ")}\n`);
  }
}

async function promptRoleModels(session, output, config) {
  const changes = {};
  writeLine(output, "\nModel assignments (blank = keep, '-' = clear, format provider/model[:effort]):\n");
  for (const role of AGENT_ROLES) {
    const current = config.agents.roles[role.id] || "";
    while (true) {
      writeLine(output, `  ${role.label} (${role.id}) [${current || "harness default"}]: `);
      const answer = await session.ask("");
      if (answer === null) return null;
      const trimmed = answer.trim();
      const next = trimmed === "" ? current : trimmed === "-" ? "" : trimmed;
      if (!isValidModelSelector(next)) {
        writeLine(output, "Invalid selector. Use provider/model[:effort] without commas or spaces.\n");
        continue;
      }
      if (next !== current) changes[role.id] = next;
      break;
    }
  }
  return changes;
}

async function promptCustomConfig(session, output, config) {
  const language = await promptChoice(session, output, "Language (auto/ru/en)", ["auto", "ru", "en"], config.language);
  if (language === null) return null;
  const mode = await promptChoice(session, output, "Workflow mode (factory/lite/strict)", ["factory", "lite", "strict"], config.mode);
  if (mode === null) return null;
  const comments = await promptChoice(
    session,
    output,
    "Code comments policy (none/why-only/standard)",
    ["none", "why-only", "standard"],
    config.coding.commentsPolicy,
  );
  if (comments === null) return null;
  const roles = await promptRoleModels(session, output, config);
  if (roles === null) return null;
  const patch = {};
  if (language !== config.language) patch.language = language;
  if (mode !== config.mode) patch.mode = mode;
  if (comments !== config.coding.commentsPolicy) patch.coding = { commentsPolicy: comments };
  if (Object.keys(roles).length) patch.agents = { roles };
  return { patch, skipped: false, mode: "custom" };
}

export async function promptOnboardingConfig({ session, output = process.stdout, config = DEFAULT_CONFIG } = {}) {
  while (true) {
    writeLine(output, "\nFirst-run setup — workflow and agent roles:\n");
    writeLine(output, "  1) Recommended — keep current settings (Enter)\n");
    writeLine(output, "  2) Customize — language, mode, comments policy, role models\n");
    writeLine(output, "  3) Skip configuration for now\n");
    writeLine(output, "");
    const answer = cleanAnswer(
      await session.ask("Select 1-3 [1] (.. for back, 'html' for browser setup): "),
    );
    if (answer === null) return null;
    if (answer === "..") return "..";
    if (answer === "html" || answer === "browser" || answer === "ui") return { action: "browser", patch: {}, skipped: false };
    if (answer === "" || answer === "1" || answer === "recommended" || answer === "quick" || answer === "y" || answer === "yes") {
      return { patch: {}, skipped: false, mode: "recommended" };
    }
    if (answer === "2" || answer === "customize" || answer === "custom") {
      const result = await promptCustomConfig(session, output, config);
      if (result === null) return null;
      return result;
    }
    if (answer === "3" || answer === "skip" || answer === "n" || answer === "no") {
      return { patch: {}, skipped: true, mode: "skip" };
    }
    writeLine(output, "Enter 1, 2, 3, 'html', or '..'.\n");
  }
}
