import { createHash } from "node:crypto";

const SAFE_NAME = /^[A-Za-z0-9_.:-]{1,80}$/;
const TOKEN_ESTIMATE = Object.freeze({
  method: "ceil(utf8Bytes/4)",
  bytesPerToken: 4,
  approximate: true,
  note: "Heuristic estimate only; not provider tokenizer output",
});
const LAYER_NAMES = Object.freeze([
  "system",
  "toolSchemas",
  "mcp",
  "skillCatalogue",
  "project",
  "runtimeReminders",
]);

const TAG_LAYERS = Object.freeze({
  skillCatalogue: ["skills", "skill-catalogue", "available-skills"],
  project: ["project-context", "repo-rules", "context-files"],
  mcp: ["mcp", "mcp-tools", "mcp-instructions", "mcp-tool-commands", "mcp-server-instructions"],
  runtimeReminders: ["critical", "system-reminder", "runtime-reminder", "runtime-reminders", "reminder", "reminders"],
});
const LAYER_PRIORITY = Object.freeze({
  runtimeReminders: 5,
  skillCatalogue: 4,
  mcp: 3,
  project: 2,
  system: 1,
});

const utf8Bytes = (value) => Buffer.byteLength(value, "utf8");
const estimateTokens = (bytes) => Math.ceil(bytes / 4);
const nonNegative = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const safeName = (value) => typeof value === "string" && SAFE_NAME.test(value) &&
  !/(?:^|__)(?:sk-|gh[pousr]_|AKIA|AIza|xox[baprs]-|eyJ)/i.test(value) ? value : null;

function splitLines(text) {
  const lines = [];
  let start = 0;
  while (start <= text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    lines.push({ start, end, text: text.slice(start, end).replace(/\r$/, "") });
    if (newline === -1) break;
    start = newline + 1;
  }
  return lines;
}

function addTagRanges(text, names, category, ranges) {
  for (const name of names) {
    const pattern = new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?<\\/${name}>`, "gi");
    for (const match of text.matchAll(pattern)) {
      ranges.push({ start: match.index, end: match.index + match[0].length, category });
    }
  }
}

const HEADINGS = [
  [/^MCP\b/i, "mcp"],
  [/^(?:Project Context|Repository Rules|Project Rules)\b/i, "project"],
  [/^Skills\b/i, "skillCatalogue"],
  [/^(?:Runtime reminders?|Reminders?)\b/i, "runtimeReminders"],
];

function systemRanges(text) {
  const ranges = [];
  for (const [category, names] of Object.entries(TAG_LAYERS)) addTagRanges(text, names, category, ranges);
  const stack = [];
  for (const match of text.matchAll(/^(#{1,6})[ \t]+(.+)$/gm)) {
    const level = match[1].length;
    while (stack.length && stack.at(-1).level >= level) stack.pop().end = match.index;
    const heading = HEADINGS.find(([pattern]) => pattern.test(match[2]));
    if (!heading) continue;
    const range = { level, category: heading[1], start: match.index, end: text.length };
    stack.push(range);
    ranges.push(range);
  }
  for (const match of text.matchAll(/^⁂\s*Runtime\b.*$/gm)) {
    ranges.push({ start: match.index, end: match.index + match[0].length, category: "runtimeReminders" });
  }
  return ranges.filter((range) => range.end > range.start);
}

function segmentSystem(text) {
  const edges = [];
  for (const { start, end, category } of systemRanges(text)) {
    edges.push({ offset: start, category, delta: 1 }, { offset: end, category, delta: -1 });
  }
  edges.push({ offset: text.length, category: "system", delta: 0 });
  edges.sort((a, b) => a.offset - b.offset);
  const active = { system: 1 };
  let start = 0;
  const bytes = Object.fromEntries(LAYER_NAMES.map((name) => [name, 0]));
  const segments = [];
  for (const { offset: end, category: layer, delta } of edges) {
    let category = "system";
    for (const name in active) {
      if (active[name] && LAYER_PRIORITY[name] > LAYER_PRIORITY[category]) category = name;
    }
    active[layer] = (active[layer] ?? 0) + delta;
    if (end === start) continue;
    bytes[category] += utf8Bytes(text.slice(start, end));
    const previous = segments[segments.length - 1];
    if (previous && previous.end === start && previous.category === category) previous.end = end;
    else segments.push({ start, end, category });
    start = end;
  }
  return { bytes, segments };
}

function segmentTools(text) {
  const headers = [...text.matchAll(/^# Tool:[ \t]*([^\r\n]*?)[ \t]*\r?$/gm)];
  const schemas = [];
  let mcpBytes = 0;
  for (let i = 0; i < headers.length; i += 1) {
    const match = headers[i];
    const start = match.index;
    const end = i + 1 < headers.length ? headers[i + 1].index : text.length;
    const name = safeName(match[1]);
    const layer = name && /^mcp(?:__|[:.])/i.test(name) ? "mcp" : "toolSchemas";
    const bytes = utf8Bytes(text.slice(start, end));
    if (layer === "mcp") mcpBytes += bytes;
    schemas.push({ name, layer, bytes, start, end });
  }
  return { headers: headers.length, schemas, mcpBytes, totalBytes: utf8Bytes(text) };
}

function fingerprint(system, tools) {
  const hash = createHash("sha256");
  hash.update("nullform-overhead-fingerprint-v1");
  hash.update("\0");
  hash.update(String(utf8Bytes(system)));
  hash.update("\0");
  hash.update(system);
  hash.update("\0");
  hash.update(String(utf8Bytes(tools)));
  hash.update("\0");
  hash.update(tools);
  return hash.digest("hex");
}

function layerAt(segments, offset) {
  let low = 0;
  let high = segments.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const segment = segments[middle];
    if (offset < segment.start) high = middle - 1;
    else if (offset >= segment.end) low = middle + 1;
    else return segment.category;
  }
  return "system";
}

function normalizeInstruction(line) {
  return line
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/^>\s*/, "")
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[“”]/g, "\"")
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .replace(/[.!;:,]+$/, "")
    .trim();
}

function scannableLine(trimmed) {
  if (!trimmed || /^#{1,6}\s/.test(trimmed)) return false;
  if (/^<\/?[A-Za-z][^>]*>$/.test(trimmed)) return false;
  if (/^[{[\]},"]/.test(trimmed)) return false;
  if (/^\|/.test(trimmed)) return false;
  if (/^[-=*_]{3,}$/.test(trimmed)) return false;
  return true;
}

function scanCandidates(systemText, segments, toolInfo) {
  const candidates = [];
  const scan = (text, resolveLocation) => {
    let fence = false;
    let lineNumber = 0;
    for (const line of splitLines(text)) {
      lineNumber += 1;
      const trimmed = line.text.trim();
      if (/^(?:```|~~~)/.test(trimmed)) {
        fence = !fence;
        continue;
      }
      if (fence || !scannableLine(trimmed)) continue;
      const normalized = normalizeInstruction(trimmed);
      if (normalized.length < 8 || normalized.split(" ").length < 2) continue;
      candidates.push({ normalized, location: resolveLocation(line.start, lineNumber) });
    }
  };
  scan(systemText, (offset, line) => ({ source: "system", layer: layerAt(segments, offset), line }));
  let index = 0;
  scan(toolInfo.text, (offset, line) => {
    while (index < toolInfo.schemas.length && offset >= toolInfo.schemas[index].end) index++;
    const schema = toolInfo.schemas[index];
    const location = { source: "tools", layer: schema?.layer ?? "toolSchemas", line };
    if (schema?.name) location.tool = schema.name;
    return location;
  });
  return candidates;
}

function duplicateDiagnostics(candidates) {
  const groups = new Map();
  for (const candidate of candidates) {
    if (candidate.normalized.length < 12 || candidate.normalized.split(" ").length < 3) continue;
    const group = groups.get(candidate.normalized) ?? [];
    group.push(candidate.location);
    groups.set(candidate.normalized, group);
  }
  return [...groups.values()]
    .filter((locations) => locations.length > 1)
    .map((locations) => ({ kind: "exact-normalized-line", occurrences: locations.length, locations }));
}

const NEGATIVE_PREFIX = /^(?:you\s+)?(?:never|do not|don't|must not|must never|should not|shouldn't|shall not|will not|avoid|refrain from|prohibit|prohibited from|forbidden to)\s+(?:to\s+)?(.+)$/;
const POSITIVE_PREFIX = /^(?:you\s+)?(?:always|must|should|shall|required to|need to|make sure to|ensure that you|ensure)\s+(?:to\s+)?(.+)$/;

function directiveOf(normalized) {
  const negative = NEGATIVE_PREFIX.exec(normalized);
  if (negative) return { polarity: "negative", action: negative[1].trim() };
  if (/^(?:you\s+)?(?:never|do not|don't|must not|must never|should not|shouldn't|shall not|will not|avoid|refrain from|prohibit|prohibited from|forbidden to)\b/.test(normalized)) return null;
  const positive = POSITIVE_PREFIX.exec(normalized);
  if (positive) return { polarity: "positive", action: positive[1].trim() };
  return { polarity: "positive", action: normalized };
}

function contradictionDiagnostics(candidates) {
  const positive = new Map();
  const negative = new Map();
  for (const candidate of candidates) {
    if (candidate.normalized.length < 8) continue;
    const directive = directiveOf(candidate.normalized);
    if (!directive || directive.action.length < 4) continue;
    const target = directive.polarity === "negative" ? negative : positive;
    const group = target.get(directive.action) ?? [];
    group.push(candidate.location);
    target.set(directive.action, group);
  }
  const conflicts = [];
  for (const [action, negativeLocations] of negative) {
    const positiveLocations = positive.get(action);
    if (!positiveLocations) continue;
    conflicts.push({
      kind: "opposite-polarity-same-directive",
      negative: negativeLocations,
      positive: positiveLocations,
    });
  }
  return conflicts;
}

function buildUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const pick = (key) => nonNegative(usage[key]) ? usage[key] : null;
  const input = pick("input");
  const output = pick("output");
  const cacheRead = pick("cacheRead");
  const cacheWrite = pick("cacheWrite");
  const costTotal = nonNegative(usage.cost?.total) ? usage.cost.total : null;
  const tokens = [input, output, cacheRead, cacheWrite].filter((value) => value !== null);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: tokens.length ? tokens.reduce((sum, value) => sum + value, 0) : null,
    cost: { total: costTotal },
  };
}

export function inspectOverhead({ system, tools, usage, usedTools } = {}) {
  const systemText = typeof system === "string" ? system : "";
  const toolsText = typeof tools === "string" ? tools : "";
  const systemTotal = utf8Bytes(systemText);
  const toolsTotal = utf8Bytes(toolsText);
  const systemInfo = segmentSystem(systemText);
  const toolInfo = { ...segmentTools(toolsText), text: toolsText };
  const layerBytes = {
    system: systemInfo.bytes.system,
    toolSchemas: toolInfo.totalBytes - toolInfo.mcpBytes,
    mcp: systemInfo.bytes.mcp + toolInfo.mcpBytes,
    skillCatalogue: systemInfo.bytes.skillCatalogue,
    project: systemInfo.bytes.project,
    runtimeReminders: systemInfo.bytes.runtimeReminders,
  };
  const layers = Object.fromEntries(
    LAYER_NAMES.map((name) => [name, { bytes: layerBytes[name], estimatedTokens: estimateTokens(layerBytes[name]) }]),
  );
  const totalBytes = systemTotal + toolsTotal;
  const totals = {
    system: { bytes: systemTotal, estimatedTokens: estimateTokens(systemTotal) },
    toolSchemas: { bytes: toolsTotal, estimatedTokens: estimateTokens(toolsTotal) },
    total: { bytes: totalBytes, estimatedTokens: estimateTokens(totalBytes) },
  };

  const candidates = scanCandidates(systemText, systemInfo.segments, toolInfo);
  const duplicateInstructions = duplicateDiagnostics(candidates);
  const possibleContradictoryInstructions = contradictionDiagnostics(candidates);

  const schemas = toolInfo.schemas.map((schema) => ({
    name: schema.name,
    layer: schema.layer,
    bytes: schema.bytes,
    estimatedTokens: estimateTokens(schema.bytes),
  }));

  const observed = Array.isArray(usedTools);
  const usedSet = observed
    ? new Set(usedTools.filter((value) => typeof value === "string" && SAFE_NAME.test(value)))
    : null;
  const schemaNames = [...new Set(schemas.map((schema) => schema.name).filter(Boolean))];
  const toolsReport = {
    count: toolInfo.headers,
    observation: observed ? "observed" : "not-provided",
    schemas,
  };
  const diagnostics = {
    duplicateInstructions,
    possibleContradictoryInstructions,
  };
  if (observed) {
    toolsReport.used = schemaNames.filter((name) => usedSet.has(name));
    toolsReport.unused = schemaNames.filter((name) => !usedSet.has(name));
    diagnostics.unusedTools = toolsReport.unused;
  }

  return {
    schemaVersion: 1,
    layers,
    totals,
    tokenEstimate: TOKEN_ESTIMATE,
    fingerprint: fingerprint(systemText, toolsText),
    tools: toolsReport,
    diagnostics,
    usage: buildUsage(usage),
  };
}

function serializedBytes(value) {
  if (value === undefined) return 0;
  try {
    const text = JSON.stringify(value);
    return typeof text === "string" ? utf8Bytes(text) : 0;
  } catch {
    return 0;
  }
}

function contentBytes(value) {
  if (typeof value === "string") return utf8Bytes(value);
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + contentBytes(item), 0);
  if (!value || typeof value !== "object") return 0;
  if (typeof value.text === "string") return utf8Bytes(value.text);
  if (value.content !== undefined) return contentBytes(value.content);
  if (typeof value.arguments === "string") return utf8Bytes(value.arguments);
  if (value.type === "function_call_output" || value.type === "tool_result") {
    return typeof value.output === "string" ? utf8Bytes(value.output) : serializedBytes(value.output ?? value);
  }
  if (value.type === "tool_use" || value.type === "tool_call" || value.type === "function_call") {
    return serializedBytes(value.input ?? value);
  }
  return 0;
}

function messageBytes(message) {
  let bytes = contentBytes(message?.content);
  if (Array.isArray(message?.tool_calls)) {
    for (const call of message.tool_calls) {
      if (typeof call?.function?.arguments === "string") bytes += utf8Bytes(call.function.arguments);
    }
  }
  if (typeof message?.function_call?.arguments === "string") bytes += utf8Bytes(message.function_call.arguments);
  return bytes;
}

function toolsBytes(tools) {
  return Array.isArray(tools) ? tools.reduce((sum, tool) => sum + serializedBytes(tool), 0) : 0;
}

function summarize(shape, bytes, counts) {
  const total = bytes.system + bytes.messages + bytes.tools;
  const values = { system: bytes.system, messages: bytes.messages, tools: bytes.tools, total };
  return {
    shape,
    bytes: values,
    estimatedTokens: {
      system: estimateTokens(values.system),
      messages: estimateTokens(values.messages),
      tools: estimateTokens(values.tools),
      total: estimateTokens(values.total),
    },
    tokenEstimate: TOKEN_ESTIMATE,
    counts,
  };
}

function inspectChat(payload) {
  const systemMessages = payload.messages.filter((message) => message.role === "system" || message.role === "developer");
  const otherMessages = payload.messages.filter((message) => message.role !== "system" && message.role !== "developer");
  const system = systemMessages.reduce((sum, message) => sum + messageBytes(message), 0);
  const messages = otherMessages.reduce((sum, message) => sum + messageBytes(message), 0);
  return summarize("openai-chat", { system, messages, tools: toolsBytes(payload.tools) }, {
    messages: otherMessages.length,
    systemMessages: systemMessages.length,
    tools: Array.isArray(payload.tools) ? payload.tools.length : 0,
  });
}

function inspectAnthropic(payload) {
  const systemBlocks = typeof payload.system === "string" ? 1 : Array.isArray(payload.system) ? payload.system.length : 0;
  const system = contentBytes(payload.system);
  const messages = payload.messages.reduce((sum, message) => sum + contentBytes(message?.content), 0);
  return summarize("anthropic-messages", { system, messages, tools: toolsBytes(payload.tools) }, {
    messages: payload.messages.length,
    systemBlocks,
    tools: Array.isArray(payload.tools) ? payload.tools.length : 0,
  });
}

function inspectResponses(payload) {
  const instructions = contentBytes(payload.instructions);
  let system = instructions;
  let messages = 0;
  let itemCount = 0;
  let systemItems = 0;
  if (typeof payload.input === "string") {
    messages += utf8Bytes(payload.input);
  } else if (Array.isArray(payload.input)) {
    for (const item of payload.input) {
      itemCount += 1;
      const bytes = item && typeof item === "object"
        ? contentBytes(item.content !== undefined ? item.content : item)
        : contentBytes(item);
      if (item && typeof item === "object" && (item.role === "system" || item.role === "developer")) {
        system += bytes;
        systemItems += 1;
      } else {
        messages += bytes;
      }
    }
  } else if (payload.input !== undefined) {
    return null;
  }
  return summarize("openai-responses", { system, messages, tools: toolsBytes(payload.tools) }, {
    messages: itemCount - systemItems + (typeof payload.input === "string" ? 1 : 0),
    systemMessages: systemItems,
    inputItems: itemCount + (typeof payload.input === "string" ? 1 : 0),
    instructions: instructions > 0 ? 1 : 0,
    tools: Array.isArray(payload.tools) ? payload.tools.length : 0,
  });
}

export function inspectPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (payload.instructions !== undefined || payload.input !== undefined) {
    const validInstructions = payload.instructions === undefined || typeof payload.instructions === "string" || Array.isArray(payload.instructions);
    const validInput = payload.input === undefined || typeof payload.input === "string" || Array.isArray(payload.input);
    if (validInstructions && validInput) return inspectResponses(payload);
  }
  if (!Array.isArray(payload.messages)) return null;
  if (payload.messages.some((message) => !message || typeof message !== "object" || typeof message.role !== "string")) return null;
  const hasTopSystem = typeof payload.system === "string" || Array.isArray(payload.system);
  const openAiMarkers = payload.messages.some((message) => message.role === "system" || message.role === "developer")
    || (Array.isArray(payload.tools) && payload.tools.some((tool) => tool?.type === "function" || tool?.function));
  const anthropicMarkers = Array.isArray(payload.tools)
    && payload.tools.some((tool) => tool && typeof tool === "object" && "input_schema" in tool);
  if ((hasTopSystem || anthropicMarkers) && !openAiMarkers) return inspectAnthropic(payload);
  const knownRoles = new Set(["system", "developer", "user", "assistant", "tool", "function"]);
  if (payload.messages.every((message) => knownRoles.has(message.role))) return inspectChat(payload);
  return null;
}
