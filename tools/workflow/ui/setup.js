(() => {
  "use strict";

  const TOKEN = document.querySelector('meta[name="nullform-token"]')?.content || "";
  const STEPS = ["harness", "workflow", "roles", "standards", "review"];
  const THEME_KEY = "nullform-setup-theme";
  const MODEL_SELECTOR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._/-]*(?::[a-z][a-z0-9-]{0,31})?$/;

  const ui = {
    state: null,
    snapshot: null,
    draft: null,
    step: "harness",
    scope: null,
    selectedHarness: null,
    busy: false,
    saved: false,
    theme: "auto",
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const clone = (value) => JSON.parse(JSON.stringify(value));

  function getPath(object, path) {
    return path.split(".").reduce((current, key) => (current == null ? undefined : current[key]), object);
  }

  function setPath(object, path, value) {
    const parts = path.split(".");
    let current = object;
    for (let index = 0; index < parts.length - 1; index += 1) {
      if (current[parts[index]] == null || typeof current[parts[index]] !== "object") current[parts[index]] = {};
      current = current[parts[index]];
    }
    current[parts[parts.length - 1]] = value;
  }

  function isValidSelector(value) {
    if (typeof value !== "string" || value.length > 200) return false;
    return value === "" || MODEL_SELECTOR.test(value);
  }

  function setBanner(kind, text) {
    const banner = $("#banner");
    banner.className = `banner ${kind}`;
    banner.textContent = text;
    banner.hidden = false;
    window.scrollTo({ top: 0 });
  }

  function clearBanner() {
    const banner = $("#banner");
    banner.hidden = true;
    banner.textContent = "";
  }

  async function api(path, options = {}) {
    const headers = { "x-nullform-token": TOKEN, Accept: "application/json" };
    if (options.body) headers["content-type"] = "application/json";
    const response = await fetch(path, { ...options, headers: { ...headers, ...(options.headers || {}) } });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok || payload?.ok === false) {
      throw new Error(payload?.detail || payload?.error || `Request failed (${response.status})`);
    }
    return payload;
  }

  function flatten(value, prefix = "", output = []) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      if (prefix) output.push([prefix, value]);
      return output;
    }
    for (const [key, entry] of Object.entries(value)) {
      if (prefix === "" && (key === "$schema" || key === "schemaVersion")) continue;
      flatten(entry, prefix ? `${prefix}.${key}` : key, output);
    }
    return output;
  }

  function computeChanges() {
    if (!ui.snapshot || !ui.draft) return [];
    const before = new Map(flatten(ui.snapshot));
    const after = flatten(ui.draft);
    const changes = [];
    for (const [path, value] of after) {
      const previous = before.get(path);
      if (JSON.stringify(previous) !== JSON.stringify(value)) changes.push({ path, from: previous, to: value });
    }
    return changes;
  }

  function buildPatch(changes) {
    const patch = {};
    for (const { path, to } of changes) setPath(patch, path, to);
    return patch;
  }

  function formatValue(value) {
    if (value === undefined) return "(unset)";
    if (Array.isArray(value)) return value.length ? value.join(", ") : "(empty list)";
    if (typeof value === "string") return value === "" ? "(empty)" : value;
    return String(value);
  }

  function renderDiff() {
    const changes = computeChanges();
    const list = $("#diff-list");
    const count = $("#diff-count");
    if (!list || !count) return changes;
    count.textContent = String(changes.length);
    list.replaceChildren();
    if (!changes.length) {
      const empty = document.createElement("div");
      empty.className = "diff-empty";
      empty.textContent = "No pending changes. Edit any step and return here.";
      list.append(empty);
      return changes;
    }
    for (const change of changes) {
      const row = document.createElement("div");
      row.className = "diff-row";
      const key = document.createElement("code");
      key.className = "diff-key";
      key.textContent = change.path;
      const val = document.createElement("div");
      val.className = "diff-val";
      const old = document.createElement("span");
      old.className = "diff-old";
      old.textContent = formatValue(change.from);
      const arrow = document.createElement("span");
      arrow.className = "diff-arrow";
      arrow.textContent = "→";
      const next = document.createElement("span");
      next.textContent = formatValue(change.to);
      val.append(old, arrow, next);
      row.append(key, val);
      list.append(row);
    }
    return changes;
  }

  function setPill(text, state) {
    const pill = $("#save-state");
    pill.textContent = text;
    pill.dataset.state = state;
  }

  function refreshDirty() {
    if (ui.busy) {
      setPill("Working…", "dirty");
      return;
    }
    if (!ui.draft || !ui.snapshot) {
      setPill(ui.state ? "No changes" : "Loading…", "idle");
      return;
    }
    const changes = computeChanges();
    if (changes.length) setPill(`${changes.length} change${changes.length === 1 ? "" : "s"}`, "dirty");
    else if (ui.saved) setPill("Saved", "saved");
    else setPill("No changes", "idle");
    if (ui.step === "review") renderDiff();
    updateSafetyWarning();
  }

  function setBusy(button, busy, label) {
    if (!button) return;
    if (busy) {
      button.dataset.idleLabel = button.textContent;
      button.textContent = label;
      button.disabled = true;
    } else {
      button.textContent = button.dataset.idleLabel || button.textContent;
      button.disabled = false;
    }
  }

  function updateSafetyWarning() {
    const box = $("#safety-warning");
    if (!box || !ui.draft) return;
    const draft = ui.draft;
    const weakened = [];
    if (!draft.safety.confirmDestructiveGit) weakened.push("confirmDestructiveGit");
    if (!draft.safety.redactSecrets) weakened.push("redactSecrets");
    if (!draft.safety.forbidUnsolicitedPaidCalls) weakened.push("forbidUnsolicitedPaidCalls");
    if (!draft.safety.forbidSilentTestWeakening) weakened.push("forbidSilentTestWeakening");
    if (!draft.execution.requireActualChange) weakened.push("requireActualChange");
    if (!draft.learning.requireExplicitHumanApproval) weakened.push("requireExplicitHumanApproval");
    if (!draft.intake.warnOnImpossible) weakened.push("warnOnImpossible");
    if (weakened.length) {
      box.hidden = false;
      box.textContent = `Weakens default guardrails: ${weakened.join(", ")}. Save only if this is deliberate.`;
    } else {
      box.hidden = true;
      box.textContent = "";
    }
  }

  function harnessLabel(id) {
    return ui.state?.harnesses?.find((entry) => entry.id === id)?.label || id;
  }

  function selectedHarness() {
    return $("#harness-select")?.value || ui.selectedHarness || "claude";
  }

  function renderHarness() {
    if (!ui.state) return;
    const select = $("#harness-select");
    const current = ui.selectedHarness || ui.state.installation?.harness || ui.state.suggestedHarness || ui.state.detected?.[0]?.harness || ui.state.harnesses?.[0]?.id || "claude";
    if (!select.options.length) {
      for (const harness of ui.state.harnesses) {
        const option = document.createElement("option");
        option.value = harness.id;
        option.textContent = harness.label;
        select.append(option);
      }
    }
    select.value = current;
    ui.selectedHarness = current;
    const projectInput = $("#project-root");
    if (document.activeElement !== projectInput && !projectInput.value) projectInput.value = ui.state.installProjectRoot;
    projectInput.placeholder = ui.state.projectRoot || "";
    const detected = new Map((ui.state.detected || []).map((item) => [item.harness, item]));
    const detectedList = $("#detected-list");
    detectedList.replaceChildren();
    if (!ui.state.detected?.length) {
      const empty = document.createElement("span");
      empty.className = "muted";
      empty.textContent = "None detected — choose a harness explicitly above.";
      detectedList.append(empty);
    }
    for (const harness of ui.state.harnesses) {
      if (!detected.has(harness.id)) continue;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `detect-chip${harness.id === current ? " is-selected" : ""}`;
      chip.title = (detected.get(harness.id).reasons || []).join("; ");
      chip.textContent = harness.label;
      const reason = document.createElement("small");
      reason.textContent = (detected.get(harness.id).reasons || []).join("; ");
      chip.append(reason);
      chip.addEventListener("click", () => {
        select.value = harness.id;
        ui.selectedHarness = harness.id;
        renderHarness();
      });
      detectedList.append(chip);
    }
    const card = $("#install-status");
    const title = $("#install-title");
    const detail = $("#install-detail");
    const installButton = $("#install-btn");
    card.className = "status-card";
    const installation = ui.state.installation;
    if (installation) {
      const doctor = ui.state.doctor;
      const bad = Boolean(doctor && !doctor.ok);
      card.classList.add(bad ? "is-warn" : "is-ok");
      title.textContent = `Installed: ${harnessLabel(installation.harness)} (${installation.version || "version unknown"})`;
      const summary = doctor
        ? `doctor: ${doctor.pass} pass, ${doctor.warn} warn, ${doctor.fail} fail`
        : "doctor report unavailable";
      const failures = doctor?.failures?.length ? ` · ${doctor.failures.map((item) => item.id).join(", ")}` : "";
      detail.textContent = `${installation.root} · ${summary}${failures}`;
      installButton.textContent = installation.harness === current ? "Reinstall selected harness" : "Install selected harness";
    } else if (ui.state.installationError) {
      card.classList.add("is-error");
      title.textContent = "Installation state is unreadable";
      detail.textContent = ui.state.installationError;
      installButton.textContent = "Install selected harness";
    } else {
      card.classList.add("is-warn");
      title.textContent = "No harness installation found";
      detail.textContent = "Choose a harness above, install it, then restart the harness client.";
      installButton.textContent = "Install selected harness";
    }
    renderDiff();
  }

  function renderRoles() {
    if (!ui.draft) return;
    const list = $("#role-list");
    const template = $("#role-template");
    list.replaceChildren();
    for (const role of ui.state.roles) {
      const node = template.content.cloneNode(true);
      $(".role-name", node).textContent = role.label;
      $(".role-id", node).textContent = role.id;
      $(".role-desc", node).textContent = role.description;
      const input = $(".role-input input", node);
      const invalid = $(".invalid", node);
      input.value = ui.draft.agents.roles[role.id] || "";
      input.dataset.role = role.id;
      input.setAttribute("aria-label", `${role.label} model`);
      input.addEventListener("input", () => {
        const value = input.value.trim();
        const ok = isValidSelector(value);
        input.setAttribute("aria-invalid", ok ? "false" : "true");
        invalid.hidden = ok;
        setPath(ui.draft, `agents.roles.${role.id}`, value);
        refreshDirty();
      });
      list.append(node);
    }
  }

  function syncControlsFromDraft() {
    if (!ui.draft) return;
    for (const element of $$("[data-config]")) {
      const path = element.dataset.config;
      const value = getPath(ui.draft, path);
      if (element.type === "radio") element.checked = element.value === String(value);
      else if (element.type === "checkbox") element.checked = Boolean(value);
      else element.value = value == null ? "" : String(value);
    }
    for (const element of $$("[data-array-config]")) {
      const current = getPath(ui.draft, element.dataset.arrayConfig);
      element.checked = Array.isArray(current) && current.includes(element.value);
    }
    const scope = ui.scope || ui.state?.defaultScope || "global";
    ui.scope = scope;
    for (const radio of $$('input[name="config-scope"]')) radio.checked = radio.value === scope;
    const globalPath = $("#global-path");
    const projectPath = $("#project-path");
    if (globalPath) globalPath.textContent = ui.state?.scopes?.global?.path || "~/.nullform/config.json";
    if (projectPath) projectPath.textContent = ui.state?.scopes?.project?.path || ".nullform.json";
    updateSafetyWarning();
  }

  function renderAll() {
    renderHarness();
    renderRoles();
    syncControlsFromDraft();
    renderDiff();
  }

  function markSteps() {
    for (const button of $$(".step")) {
      const active = button.dataset.step === ui.step;
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
    }
    for (const panel of $$(".panel")) panel.classList.toggle("is-active", panel.dataset.panel === ui.step);
  }

  function showStep(step) {
    if (!STEPS.includes(step)) return;
    ui.step = step;
    markSteps();
    if (step === "review") renderDiff();
    if (step === "roles") renderRoles();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function bindStaticEvents() {
    for (const button of $$(".step")) button.addEventListener("click", () => showStep(button.dataset.step));
    for (const button of $$("[data-next]")) button.addEventListener("click", () => showStep(button.dataset.next));
    for (const button of $$("[data-prev]")) button.addEventListener("click", () => showStep(button.dataset.prev));
    $("#theme-toggle").addEventListener("click", () => {
      const order = ["auto", "light", "dark"];
      applyTheme(order[(order.indexOf(ui.theme) + 1) % order.length]);
    });
    $("#harness-select").addEventListener("change", (event) => {
      ui.selectedHarness = event.target.value;
      renderHarness();
    });
    $("#install-btn").addEventListener("click", installSelected);
    $("#install-refresh").addEventListener("click", async () => {
      clearBanner();
      await reloadState("Installation status refreshed.", true);
    });
    $("#apply-bulk").addEventListener("click", applyBulkModel);
    $("#clear-roles").addEventListener("click", () => {
      for (const role of ui.state.roles) setPath(ui.draft, `agents.roles.${role.id}`, "");
      renderRoles();
      refreshDirty();
    });
    $("#save-btn").addEventListener("click", saveConfig);
    $("#reload-btn").addEventListener("click", async () => {
      clearBanner();
      if (computeChanges().length && !window.confirm("Discard your unsaved changes?")) return;
      await reloadState("Reloaded configuration from disk.");
    });
    for (const radio of $$('input[name="config-scope"]')) {
      radio.addEventListener("change", () => {
        if (!radio.checked || !ui.state) return;
        ui.scope = radio.value;
        applyState(ui.state, true);
        setBanner("info", ui.scope === "global"
          ? "Editing personal settings. Project overrides still take priority."
          : "Editing project settings. Unset values inherit personal settings.");
      });
    }
  }

  function bindConfigControls() {
    for (const element of $$("[data-config]")) {
      const path = element.dataset.config;
      const handle = () => {
        if (!ui.draft) return;
        if (element.type === "radio") {
          if (element.checked) setPath(ui.draft, path, element.value);
        } else if (element.type === "checkbox") {
          setPath(ui.draft, path, element.checked);
        } else if (element.type === "number") {
          if (element.value === "") return;
          const parsed = Number(element.value);
          if (!Number.isFinite(parsed)) return;
          setPath(ui.draft, path, parsed);
        } else {
          setPath(ui.draft, path, element.value);
        }
        refreshDirty();
      };
      if (element.type === "checkbox" || element.type === "radio" || element.tagName === "SELECT") {
        element.addEventListener("change", handle);
      } else {
        element.addEventListener("input", handle);
      }
    }
    for (const element of $$("[data-array-config]")) {
      element.addEventListener("change", () => {
        if (!ui.draft) return;
        const path = element.dataset.arrayConfig;
        const current = getPath(ui.draft, path);
        const next = Array.isArray(current) ? [...current] : [];
        const index = next.indexOf(element.value);
        if (element.checked && index === -1) next.push(element.value);
        if (!element.checked && index !== -1) next.splice(index, 1);
        setPath(ui.draft, path, next);
        refreshDirty();
      });
    }
  }

  function applyBulkModel() {
    const input = $("#bulk-model");
    const value = input.value.trim();
    if (!value || !isValidSelector(value)) {
      setBanner("error", "Enter a valid selector such as provider/model or provider/model:high.");
      input.focus();
      return;
    }
    for (const role of ui.state.roles) setPath(ui.draft, `agents.roles.${role.id}`, value);
    renderRoles();
    clearBanner();
    refreshDirty();
  }

  async function runBusyAction(button, label, action) {
    ui.busy = true;
    $(".shell").inert = true;
    setBusy(button, true, label);
    setPill(label, "dirty");
    try {
      await action();
    } catch (error) {
      setBanner("error", error.message);
    } finally {
      ui.busy = false;
      $(".shell").inert = false;
      setBusy(button, false);
      refreshDirty();
    }
  }

  async function installSelected() {
    if (ui.busy) return;
    const button = $("#install-btn");
    const harness = selectedHarness();
    const projectRoot = $("#project-root").value.trim() || undefined;
    clearBanner();
    await runBusyAction(button, "Installing…", async () => {
      const result = await api("/api/install", {
        method: "POST",
        body: JSON.stringify({ harness, projectRoot }),
      });
      applyState(result, true);
      const doctor = result.doctor;
      const doctorText = doctor ? ` Doctor: ${doctor.pass} pass, ${doctor.warn} warn, ${doctor.fail} fail.` : " Doctor unavailable.";
      setBanner(doctor?.ok && !doctor.warn ? "ok" : "warn", `Installed ${harnessLabel(harness)}. Restart the harness client to load the updated instructions.${doctorText}`);
    });
  }

  async function saveConfig() {
    if (ui.busy) return;
    const changes = computeChanges();
    if (!changes.length) {
      setBanner("info", "There are no changes to save.");
      return;
    }
    const invalidRole = ui.state.roles.find((role) => !isValidSelector(ui.draft.agents.roles[role.id] || ""));
    if (invalidRole) {
      setBanner("error", `Invalid model selector for ${invalidRole.label}. Use provider/model[:effort].`);
      showStep("roles");
      return;
    }
    const button = $("#save-btn");
    const scope = ui.scope || "global";
    await runBusyAction(button, "Saving…", async () => {
      const result = await api("/api/config", {
        method: "POST",
        body: JSON.stringify({ scope, projectRoot: ui.state.projectRoot, patch: buildPatch(changes) }),
      });
      await loadState();
      ui.saved = true;
      clearBanner();
      setBanner("ok", `Saved ${changes.length} change${changes.length === 1 ? "" : "s"} to ${result.path}.`);
    });
  }

  function applyState(data, preserveDraft = false) {
    const pending = preserveDraft ? computeChanges() : [];
    ui.state = data;
    ui.scope ||= data.defaultScope;
    ui.snapshot = ui.scope === "global" ? data.scopes.global.config : data.config;
    ui.draft = clone(ui.snapshot);
    for (const { path, to } of pending) setPath(ui.draft, path, to);
    ui.saved = false;
    ui.selectedHarness ||= data.suggestedHarness || data.installation?.harness || data.detected?.[0]?.harness || data.harnesses[0].id;
    renderAll();
    refreshDirty();
  }

  async function loadState() {
    applyState(await api("/api/state"));
  }

  async function reloadState(message, preserveDraft = false) {
    if (ui.busy) return;
    await runBusyAction(preserveDraft ? $("#install-refresh") : $("#reload-btn"), "Loading…", async () => {
      applyState(await api("/api/state"), preserveDraft);
      setBanner("info", message);
    });
  }

  function resolveTheme(preference) {
    if (preference === "auto") return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    return preference;
  }

  function applyTheme(preference) {
    ui.theme = ["auto", "light", "dark"].includes(preference) ? preference : "auto";
    document.documentElement.dataset.theme = resolveTheme(ui.theme);
    const button = $("#theme-toggle");
    if (button) button.textContent = `Theme: ${ui.theme[0].toUpperCase()}${ui.theme.slice(1)}`;
    try {
      localStorage.setItem(THEME_KEY, ui.theme);
    } catch {
      return;
    }
  }

  async function init() {
    let savedTheme = "auto";
    try {
      savedTheme = localStorage.getItem(THEME_KEY) || "auto";
    } catch {
      savedTheme = "auto";
    }
    applyTheme(savedTheme);
    window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
      if (ui.theme === "auto") applyTheme("auto");
    });
    bindStaticEvents();
    bindConfigControls();
    setPill("Loading…", "idle");
    try {
      await loadState();
    } catch (error) {
      setPill("Unavailable", "error");
      setBanner("error", `Could not load setup state: ${error.message}`);
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
