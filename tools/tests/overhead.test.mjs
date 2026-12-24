import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { inspectOverhead, inspectPayload } from "../workflow/overhead.mjs";

const bytes = (text) => Buffer.byteLength(text, "utf8");
const tokens = (count) => Math.ceil(count / 4);

function sampleSystem() {
  return [
    "Base system instructions.",
    "⁂ Runtime",
    "<skills>",
    "- alpha: skill alpha description",
    "- beta: skill beta description",
    "</skills>",
    "<project-context>",
    "<file path=\"AGENTS.md\">project rule text</file>",
    "</project-context>",
    "<critical>",
    "Must verify before replying.",
    "</critical>",
    "## MCP Tool Commands",
    "- mcp__demo__ping (MCP tool \"ping\") - Ping a server.",
    "## MCP Server Instructions",
    "### demo",
    "Use demo carefully.",
  ].join("\n");
}

function sampleTools() {
  return [
    "# Tool: read",
    "",
    "Read files.",
    "Do not run tests just to confirm.",
    "",
    "{\"type\":\"object\"}",
    "",
    "# Tool: bash",
    "",
    "Run commands.",
    "Never delete unrelated code.",
    "",
    "# Tool: mcp__demo__ping",
    "",
    "Ping the demo server.",
    "ALWAYS delete unrelated code.",
  ].join("\n");
}

test("inspectOverhead partitions system and tool bytes without losing bytes", () => {
  const system = sampleSystem();
  const tools = sampleTools();
  const report = inspectOverhead({ system, tools });
  const sumLayers = Object.values(report.layers).reduce((sum, layer) => sum + layer.bytes, 0);
  assert.equal(sumLayers, bytes(system) + bytes(tools));
  assert.equal(report.totals.system.bytes, bytes(system));
  assert.equal(report.totals.toolSchemas.bytes, bytes(tools));
  assert.equal(report.totals.total.bytes, bytes(system) + bytes(tools));
  assert.ok(report.layers.skillCatalogue.bytes > 0);
  assert.ok(report.layers.project.bytes > 0);
  assert.ok(report.layers.runtimeReminders.bytes > 0);
  assert.ok(report.layers.mcp.bytes > 0);
  assert.ok(report.layers.toolSchemas.bytes > 0);
  for (const layer of Object.values(report.layers)) {
    assert.equal(layer.estimatedTokens, tokens(layer.bytes));
    assert.ok(Number.isSafeInteger(layer.bytes));
  }
  assert.equal(report.tokenEstimate.approximate, true);
  assert.equal(report.tokenEstimate.bytesPerToken, 4);
  assert.match(report.tokenEstimate.method, /bytes\/4/i);
});

test("inspectOverhead classifies MCP tool schemas separately from ordinary tools", () => {
  const system = "Plain system";
  const tools = [
    "# Tool: read",
    "Read text.",
    "# Tool: mcp__server__search",
    "Search text.",
  ].join("\n");
  const report = inspectOverhead({ system, tools });
  assert.equal(report.tools.count, 2);
  assert.equal(report.layers.toolSchemas.bytes, bytes(tools.slice(0, tools.indexOf("# Tool: mcp__"))));
  assert.equal(report.layers.mcp.bytes, bytes(tools.slice(tools.indexOf("# Tool: mcp__"))));
  assert.deepEqual(report.tools.schemas.map((schema) => [schema.name, schema.layer]), [
    ["read", "toolSchemas"],
    ["mcp__server__search", "mcp"],
  ]);
});

test("tool headers cannot expose a credential as the tool name", () => {
  const report = inspectOverhead({ tools: "# Tool: sk-private-token\\n\\nSome description" });
  assert.doesNotMatch(JSON.stringify(report), /sk-private-token/);
});

test("inspectOverhead counts UTF-8 bytes and handles missing inputs", () => {
  const system = "<skills>\n- пример навыка\n</skills>\nосновной текст";
  const report = inspectOverhead({ system });
  assert.equal(report.totals.system.bytes, bytes(system));
  assert.equal(report.totals.total.bytes, bytes(system));
  const empty = inspectOverhead();
  assert.equal(empty.totals.total.bytes, 0);
  assert.equal(empty.fingerprint.length, 64);
  assert.equal(empty.usage, null);
  assert.equal(empty.tools.observation, "not-provided");
  assert.equal(Object.hasOwn(empty.tools, "unused"), false);
  assert.equal(Object.hasOwn(empty.diagnostics, "unusedTools"), false);
});

test("inspectOverhead fingerprint is deterministic and content-sensitive", () => {
  const first = inspectOverhead({ system: "alpha", tools: "# Tool: read\nread" });
  const second = inspectOverhead({ system: "alpha", tools: "# Tool: read\nread" });
  const changed = inspectOverhead({ system: "alpha!", tools: "# Tool: read\nread" });
  assert.equal(first.fingerprint, second.fingerprint);
  assert.notEqual(first.fingerprint, changed.fingerprint);
  assert.equal(inspectOverhead({ system: "alpha", tools: "# Tool: read\nread", usage: { input: 10 } }).fingerprint, first.fingerprint);
});

test("inspectOverhead diagnostics find duplicates and opposite directives without leaking text", () => {
  const secret = "sk-live-never-print-this-secret-line";
  const system = [
    "- NEVER add code comments.",
    "Do not run tests just to confirm.",
    "Do not run tests just to confirm",
    secret,
  ].join("\n");
  const tools = [
    "# Tool: edit",
    "",
    "ALWAYS add code comments.",
    "Do not run tests just to confirm.",
  ].join("\n");
  const report = inspectOverhead({ system, tools });
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, new RegExp(secret));
  assert.doesNotMatch(serialized, new RegExp(createHash("sha256").update(secret).digest("hex")));
  assert.equal(report.diagnostics.duplicateInstructions.length, 1);
  assert.equal(report.diagnostics.duplicateInstructions[0].occurrences, 3);
  assert.equal(report.diagnostics.possibleContradictoryInstructions.length, 1);
  const conflict = report.diagnostics.possibleContradictoryInstructions[0];
  assert.equal(conflict.kind, "opposite-polarity-same-directive");
  assert.equal(conflict.negative[0].source, "system");
  assert.equal(conflict.positive[0].source, "tools");
  assert.doesNotMatch(serialized, /add code comments|run tests just/);
});

test("inspectOverhead ignores code fences and schema-like lines in diagnostics", () => {
  const system = [
    "```",
    "Do not mention this duplicated fenced line.",
    "Do not mention this duplicated fenced line.",
    "```",
    "{ \"description\": \"Never use tabs here.\" }",
    "{ \"description\": \"Always use tabs here.\" }",
  ].join("\n");
  const report = inspectOverhead({ system });
  assert.deepEqual(report.diagnostics.duplicateInstructions, []);
  assert.deepEqual(report.diagnostics.possibleContradictoryInstructions, []);
});

test("inspectOverhead reports unused tools only when observed", () => {
  const tools = "# Tool: read\nRead.\n# Tool: bash\nRun.\n# Tool: grep\nSearch.";
  const unobserved = inspectOverhead({ system: "", tools });
  assert.equal(unobserved.tools.observation, "not-provided");
  assert.equal(Object.hasOwn(unobserved.tools, "unused"), false);
  assert.equal(Object.hasOwn(unobserved.diagnostics, "unusedTools"), false);
  const observed = inspectOverhead({ system: "", tools, usedTools: ["read"] });
  assert.equal(observed.tools.observation, "observed");
  assert.deepEqual(observed.tools.used, ["read"]);
  assert.deepEqual(observed.tools.unused, ["bash", "grep"]);
  assert.deepEqual(observed.diagnostics.unusedTools, ["bash", "grep"]);
  const noneUsed = inspectOverhead({ system: "", tools, usedTools: [] });
  assert.deepEqual(noneUsed.tools.unused, ["read", "bash", "grep"]);
  const allUsed = inspectOverhead({ system: "", tools, usedTools: ["read", "bash", "grep"] });
  assert.deepEqual(allUsed.tools.unused, []);
});

test("inspectOverhead sanitizes untrusted tool names and usedTools", () => {
  const tools = "# Tool: secret token sk-abc123\nhidden\n# Tool: read\nRead.\n# Tool: bad name <script>";
  const report = inspectOverhead({ system: "", tools, usedTools: ["read", "bad\nname", 42] });
  assert.deepEqual(report.tools.schemas.map((schema) => schema.name), [null, "read", null]);
  assert.deepEqual(report.tools.unused, []);
  assert.doesNotMatch(JSON.stringify(report), /sk-abc123|script/);
});

test("inspectOverhead usage keeps only safe numeric fields", () => {
  const report = inspectOverhead({
    system: "x",
    tools: "",
    usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 2, cost: { total: 0.25 }, secret: "nope" },
  });
  assert.deepEqual(report.usage, {
    input: 100,
    output: 20,
    cacheRead: 5,
    cacheWrite: 2,
    totalTokens: 127,
    cost: { total: 0.25 },
  });
  const dirty = inspectOverhead({
    system: "x",
    usage: { input: -1, output: Number.NaN, cacheRead: Infinity, cacheWrite: "9", cost: { total: -0.5 } },
  });
  assert.deepEqual(dirty.usage, {
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    totalTokens: null,
    cost: { total: null },
  });
  assert.doesNotMatch(JSON.stringify(dirty), /NaN|Infinity/);
});

test("inspectPayload summarizes OpenAI chat requests numerically", () => {
  const payload = {
    model: "gpt-test",
    messages: [
      { role: "system", content: "System rule" },
      { role: "developer", content: [{ type: "text", text: "Dev rule" }] },
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi", tool_calls: [{ function: { arguments: "{\"x\":1}" } }] },
      { role: "tool", content: "ok" },
    ],
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
  };
  const snapshot = JSON.stringify(payload);
  const summary = inspectPayload(payload);
  assert.equal(JSON.stringify(payload), snapshot);
  assert.equal(summary.shape, "openai-chat");
  assert.equal(summary.bytes.system, bytes("System rule") + bytes("Dev rule"));
  assert.equal(summary.bytes.messages, bytes("Hello") + bytes("Hi") + bytes("{\"x\":1}") + bytes("ok"));
  assert.equal(summary.bytes.tools, bytes(JSON.stringify(payload.tools[0])));
  assert.equal(summary.bytes.total, summary.bytes.system + summary.bytes.messages + summary.bytes.tools);
  assert.equal(summary.estimatedTokens.total, tokens(summary.bytes.total));
  assert.equal(summary.counts.messages, 3);
  assert.equal(summary.counts.systemMessages, 2);
  assert.equal(summary.counts.tools, 1);
  assert.doesNotMatch(JSON.stringify(summary), /System rule|Hello/);
});

test("inspectPayload summarizes OpenAI Responses instructions and input", () => {
  const payload = {
    instructions: "Follow rules",
    input: [
      { role: "system", content: "Extra rule" },
      { role: "user", content: [{ type: "input_text", text: "Question" }] },
      { type: "function_call_output", output: "tool output" },
    ],
    tools: [{ type: "function", name: "read", parameters: {} }],
  };
  const summary = inspectPayload(payload);
  assert.equal(summary.shape, "openai-responses");
  assert.equal(summary.bytes.system, bytes("Follow rules") + bytes("Extra rule"));
  assert.equal(summary.bytes.messages, bytes("Question") + bytes("tool output"));
  assert.equal(summary.counts.inputItems, 3);
  assert.equal(summary.counts.systemMessages, 1);
  assert.equal(summary.counts.tools, 1);
  const stringInput = inspectPayload({ instructions: "Only", input: "Text input" });
  assert.equal(stringInput.bytes.system, bytes("Only"));
  assert.equal(stringInput.bytes.messages, bytes("Text input"));
});

test("inspectPayload summarizes Anthropic system, messages and tools", () => {
  const payload = {
    system: [{ type: "text", text: "Anthropic system" }],
    messages: [
      { role: "user", content: "Ask" },
      { role: "assistant", content: [{ type: "text", text: "Answer" }, { type: "tool_use", input: { q: "x" } }] },
    ],
    tools: [{ name: "search", input_schema: { type: "object" } }],
  };
  const summary = inspectPayload(payload);
  assert.equal(summary.shape, "anthropic-messages");
  assert.equal(summary.bytes.system, bytes("Anthropic system"));
  assert.equal(summary.bytes.messages, bytes("Ask") + bytes("Answer") + bytes(JSON.stringify({ q: "x" })));
  assert.equal(summary.bytes.tools, bytes(JSON.stringify(payload.tools[0])));
  assert.equal(summary.counts.messages, 2);
  assert.equal(summary.counts.systemBlocks, 1);
  assert.equal(summary.counts.tools, 1);
  const stringSystem = inspectPayload({ system: "Sys", messages: [{ role: "user", content: "Hi" }] });
  assert.equal(stringSystem.shape, "anthropic-messages");
  assert.equal(stringSystem.bytes.system, bytes("Sys"));
  const noSystem = inspectPayload({
    messages: [{ role: "user", content: "Hi" }],
    tools: [{ name: "search", input_schema: { type: "object" } }],
  });
  assert.equal(noSystem.shape, "anthropic-messages");
  assert.equal(noSystem.bytes.system, 0);
  assert.equal(noSystem.bytes.messages, bytes("Hi"));
});

test("inspectPayload skips unknown and malformed shapes", () => {
  assert.equal(inspectPayload(null), null);
  assert.equal(inspectPayload("raw prompt"), null);
  assert.equal(inspectPayload([]), null);
  assert.equal(inspectPayload({ model: "x", foo: [] }), null);
  assert.equal(inspectPayload({ messages: [{ bad: true }] }), null);
  assert.equal(inspectPayload({ input: { unexpected: true } }), null);
  assert.equal(inspectPayload({ messages: [{ role: "wizard", content: "x" }] }), null);
});
