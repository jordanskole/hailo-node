/**
 * Outbound format translation: model text -> Ollama `message.tool_calls`.
 *
 * This is the return leg of the same per-model translation the chat template
 * handles on the way in. It is deliberately *only* format translation — it does
 * not decide whether to run a tool, execute anything, or drive a multi-turn
 * loop. Tool orchestration belongs to the client; hailo-node's job is to be a
 * faithful Ollama backend, and the Ollama wire format carries tool calls in a
 * structured `tool_calls` field rather than as raw text.
 *
 * Models differ in how they emit calls even when given the same template:
 *   - Qwen2.5-1.5B-Instruct  -> <tool_call>{...}</tool_call> (the trained format)
 *   - Qwen2.5-Coder-1.5B     -> a ```json fenced block (code-model habit)
 *   - others                 -> a bare JSON object
 * so the strategies below are tried in order of decreasing confidence.
 */

import type { ToolCall } from "./llm";

export interface ParsedResponse {
  /** Response text with any recognised tool-call syntax removed. */
  content: string;
  /** Structured calls, empty when none were recognised. */
  toolCalls: ToolCall[];
}

/** Accept the several shapes models produce and normalise to the Ollama one. */
/**
 * Strip whitespace from argument keys.
 *
 * See coerceToolCall for why. Only keys are touched -- values are data and are
 * passed through byte for byte.
 */
function trimArgumentKeys(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const trimmed = key.trim();
    // Don't let a trimmed key clobber one that was already correct.
    out[trimmed in out ? key : trimmed] = value;
  }
  return out;
}

function coerceToolCall(raw: unknown): ToolCall | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const fn = (obj.function ?? {}) as Record<string, unknown>;

  const rawName = (obj.name ?? fn.name) as unknown;
  if (typeof rawName !== "string") return null;
  // Small quantized models sometimes sample the leading-space variant of a BPE
  // token inside a JSON string, yielding `" get_weather"`. A name is a lookup
  // key, so a stray space there means the client cannot find the tool at all.
  const name = rawName.trim();
  if (name.length === 0) return null;

  let args: unknown = obj.arguments ?? obj.parameters ?? fn.arguments;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return null;
    }
  }
  if (args === undefined || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) return null;

  return {
    function: {
      name,
      arguments: trimArgumentKeys(args as Record<string, unknown>),
    },
  };
}

/**
 * Extract the balanced JSON object starting at `start`.
 * Brace counting rather than a regex, since arguments nest and may contain
 * braces inside strings.
 */
function readJsonObject(text: string, start: number): { json: string; end: number } | null {
  if (text[start] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { json: text.slice(start, i + 1), end: i + 1 };
    }
  }
  return null;
}

/** Strategy 1: the trained format, <tool_call>{...}</tool_call>. */
function parseTagged(text: string): ParsedResponse | null {
  const OPEN = "<tool_call>";
  const CLOSE = "</tool_call>";
  if (!text.includes(OPEN)) return null;

  const calls: ToolCall[] = [];
  let content = "";
  let cursor = 0;

  while (true) {
    const open = text.indexOf(OPEN, cursor);
    if (open === -1) break;

    content += text.slice(cursor, open);
    const bodyStart = open + OPEN.length;
    const close = text.indexOf(CLOSE, bodyStart);
    // Missing closing tag: fall back to brace matching, which also covers
    // responses truncated by a token limit mid-tag.
    const body =
      close !== -1
        ? text.slice(bodyStart, close)
        : (() => {
            const braceAt = text.indexOf("{", bodyStart);
            const obj = braceAt === -1 ? null : readJsonObject(text, braceAt);
            return obj ? obj.json : "";
          })();

    let parsed: ToolCall | null = null;
    try {
      parsed = coerceToolCall(JSON.parse(body.trim()));
    } catch {
      parsed = null;
    }
    if (parsed) calls.push(parsed);
    else content += text.slice(open, close === -1 ? text.length : close + CLOSE.length);

    cursor = close === -1 ? text.length : close + CLOSE.length;
  }

  content += text.slice(cursor);
  if (calls.length === 0) return null;
  return { content: content.trim(), toolCalls: calls };
}

/** Strategy 2: a fenced code block holding the call (Coder models do this). */
function parseFenced(text: string): ParsedResponse | null {
  const fence = /```(?:json|tool_call)?\s*\n?([\s\S]*?)```/g;
  const calls: ToolCall[] = [];
  let content = "";
  let cursor = 0;
  let m: RegExpExecArray | null;

  while ((m = fence.exec(text)) !== null) {
    const parsed = (() => {
      try {
        return coerceToolCall(JSON.parse(m![1].trim()));
      } catch {
        return null;
      }
    })();
    if (parsed) {
      content += text.slice(cursor, m.index);
      calls.push(parsed);
      cursor = m.index + m[0].length;
    }
  }

  if (calls.length === 0) return null;
  content += text.slice(cursor);
  return { content: content.trim(), toolCalls: calls };
}

/** Strategy 3: a bare JSON object that looks like a call. */
function parseBare(text: string): ParsedResponse | null {
  const braceAt = text.indexOf("{");
  if (braceAt === -1) return null;
  const obj = readJsonObject(text, braceAt);
  if (!obj) return null;

  let parsed: ToolCall | null = null;
  try {
    parsed = coerceToolCall(JSON.parse(obj.json));
  } catch {
    return null;
  }
  if (!parsed) return null;

  const content = (text.slice(0, braceAt) + text.slice(obj.end)).trim();
  return { content, toolCalls: [parsed] };
}

/**
 * Parse a completed response into content + structured tool calls.
 *
 * Call this ONLY when the request supplied `tools`. Without that guard an
 * ordinary chat reply that happens to contain a JSON object with `name` and
 * `arguments` keys would be silently rewritten into a tool call.
 */
export function parseToolCalls(text: string): ParsedResponse {
  return (
    parseTagged(text) ??
    parseFenced(text) ??
    parseBare(text) ?? { content: text, toolCalls: [] }
  );
}
