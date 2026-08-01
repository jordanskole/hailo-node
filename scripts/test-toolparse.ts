/**
 * Tests for the outbound tool-call parser.
 *
 * Run: npm run test:toolparse
 *
 * Cases are drawn from real observed output of Qwen2.5-1.5B-Instruct and
 * Qwen2.5-Coder-1.5B-Instruct on a Hailo-10H, plus the failure modes the brace
 * matcher exists to survive (nested objects, braces inside strings, truncation).
 */

import { parseToolCalls } from "../src/toolparse";

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}`);
    if (detail !== undefined) console.log(`       got: ${JSON.stringify(detail)}`);
  }
}

// --- Strategy 1: the trained <tool_call> format -----------------------------

{
  const r = parseToolCalls(
    '<tool_call>\n{"name": "get_weather", "arguments": {"location": "Tokyo"}}\n</tool_call>',
  );
  check("tagged: one call", r.toolCalls.length === 1, r.toolCalls);
  check("tagged: name", r.toolCalls[0]?.function.name === "get_weather");
  check(
    "tagged: arguments",
    r.toolCalls[0]?.function.arguments.location === "Tokyo",
  );
  check("tagged: content stripped", r.content === "", r.content);
}

{
  const r = parseToolCalls(
    'Let me check.\n<tool_call>\n{"name":"get_weather","arguments":{"location":"Paris"}}\n</tool_call>',
  );
  check("tagged: keeps surrounding prose", r.content === "Let me check.", r.content);
  check("tagged: still finds call", r.toolCalls.length === 1);
}

{
  const r = parseToolCalls(
    '<tool_call>{"name":"a","arguments":{}}</tool_call><tool_call>{"name":"b","arguments":{}}</tool_call>',
  );
  check("tagged: multiple calls", r.toolCalls.length === 2, r.toolCalls);
}

{
  // Truncated by a token limit: opening tag, no closing tag.
  const r = parseToolCalls('<tool_call>\n{"name":"get_weather","arguments":{"location":"Oslo"}}');
  check("tagged: survives missing close tag", r.toolCalls.length === 1, r.toolCalls);
}

// --- Strategy 2: fenced block (observed from the Coder model) ---------------

{
  const r = parseToolCalls(
    '```json\n{\n  "name": "get_weather",\n  "arguments": {\n    "location": "Tokyo"\n  }\n}\n```',
  );
  check("fenced: one call", r.toolCalls.length === 1, r.toolCalls);
  check("fenced: name", r.toolCalls[0]?.function.name === "get_weather");
  check("fenced: content stripped", r.content === "", r.content);
}

// --- Strategy 3: bare JSON --------------------------------------------------

{
  const r = parseToolCalls('{"name": "get_weather", "arguments": {"location": "Tokyo"}}');
  check("bare: one call", r.toolCalls.length === 1, r.toolCalls);
}

{
  // Some models stringify the arguments object.
  const r = parseToolCalls('{"name":"f","arguments":"{\\"x\\": 1}"}');
  check("bare: stringified arguments parsed", r.toolCalls[0]?.function.arguments.x === 1, r.toolCalls);
}

{
  // OpenAI-style nesting under `function`.
  const r = parseToolCalls('{"function":{"name":"f","arguments":{"x":1}}}');
  check("bare: openai-style nesting", r.toolCalls[0]?.function.name === "f", r.toolCalls);
}

// --- Brace matching edge cases ---------------------------------------------

{
  const r = parseToolCalls(
    '<tool_call>{"name":"f","arguments":{"nested":{"deep":{"x":1}},"s":"a}b{c"}}</tool_call>',
  );
  check("braces: nested objects + braces inside strings", r.toolCalls.length === 1, r.toolCalls);
  check(
    "braces: nested value preserved",
    JSON.stringify(r.toolCalls[0]?.function.arguments.nested) === '{"deep":{"x":1}}',
    r.toolCalls[0]?.function.arguments,
  );
}

{
  const r = parseToolCalls('{"name":"f","arguments":{"s":"quote \\" and brace }"}}');
  check("braces: escaped quote inside string", r.toolCalls.length === 1, r.toolCalls);
}

// --- Non-calls must pass through untouched ---------------------------------

{
  const text = "The weather in Tokyo is sunny and 22 degrees.";
  const r = parseToolCalls(text);
  check("plain prose: no calls", r.toolCalls.length === 0);
  check("plain prose: content preserved", r.content === text);
}

{
  // JSON that is not a tool call (no name) must not be swallowed.
  const text = '{"temperature": 22, "conditions": "sunny"}';
  const r = parseToolCalls(text);
  check("non-call JSON: no calls", r.toolCalls.length === 0, r.toolCalls);
  check("non-call JSON: content preserved", r.content === text, r.content);
}

{
  const text = "Here is malformed: <tool_call>{not json}</tool_call>";
  const r = parseToolCalls(text);
  check("malformed JSON in tags: no calls", r.toolCalls.length === 0, r.toolCalls);
  check("malformed JSON in tags: content kept", r.content.includes("<tool_call>"), r.content);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
