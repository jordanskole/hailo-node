import { statSync } from "node:fs";
import { basename } from "node:path";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import {
  HailoLLM,
  type Message,
  type LLMGeneratorParams,
  type ToolCall,
  type ToolDefinition,
} from "./llm";
import { parseToolCalls } from "./toolparse";
import type { ServerConfig } from "./config";
import type { Mutex } from "./mutex";

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ToolCall[];
  name?: string;
}

interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  stream?: boolean;
  options?: Record<string, unknown>;
  /** Ollama tool definitions, passed through to the model's chat template. */
  tools?: ToolDefinition[];
}

interface GenerateRequest {
  model?: string;
  prompt: string;
  system?: string;
  stream?: boolean;
  options?: Record<string, unknown>;
}

interface ModelDetails {
  parent_model: string;
  format: string;
  family: string;
  families: string[];
  parameter_size: string;
  quantization_level: string;
}

interface ModelMetadata {
  details: ModelDetails;
  /** Size of the HEF on disk, in bytes. 0 if it could not be stat'd. */
  size: number;
  /** HEF mtime as an ISO string, so it is stable across requests. */
  modifiedAt: string;
  architecture: string;
}

/**
 * Describe the loaded model.
 *
 * The GenAI RPC does not report architecture or parameter count -- LLM_Create
 * hands back a chat template and an embeddings width, nothing else -- so the
 * only descriptive source available is the HEF filename, which Hailo names
 * consistently (`Qwen3-1.7B-Instruct.hef`, `Qwen2.5-Coder-1.5B-Instruct.hef`,
 * `DeepSeek-R1-Distill-Qwen-1.5B.hef`). Parse what that reliably encodes and
 * leave anything else empty rather than inventing it: an empty field is
 * obviously unknown, whereas a confidently wrong one is not.
 *
 * Size and mtime, by contrast, are read from the file itself and are exact.
 * `digest` stays empty because hashing a multi-GB HEF per request, or even
 * once at startup, costs more than the field is worth.
 */
function describeModel(hefPath: string): ModelMetadata {
  const file = basename(hefPath).replace(/\.hef$/i, "");

  // Leading vendor/version token: "Qwen3", "Qwen2.5", "DeepSeek".
  const familyMatch = file.match(/^([A-Za-z]+[\d.]*)/);
  const family = familyMatch ? familyMatch[1].toLowerCase() : "";

  // Parameter count as the filename states it: "1.7B", "1.5B".
  const sizeMatch = file.match(/(\d+(?:\.\d+)?)B(?:[-_.]|$)/i);
  const parameterSize = sizeMatch ? `${sizeMatch[1]}B` : "";

  let size = 0;
  let modifiedAt = new Date(0).toISOString();
  try {
    const st = statSync(hefPath);
    size = st.size;
    modifiedAt = st.mtime.toISOString();
  } catch {
    // Server would not have started without the HEF, but never fail a
    // metadata request over a stat.
  }

  return {
    details: {
      parent_model: "",
      format: "hef",
      family,
      families: family ? [family] : [],
      parameter_size: parameterSize,
      quantization_level: "",
    },
    size,
    modifiedAt,
    architecture: family,
  };
}

/**
 * Whether this server can serve the requested model name.
 *
 * Exactly one HEF is loaded at startup and there is no pull path, so any other
 * name is unservable. Answering it anyway with the loaded model is the worst
 * outcome: a client pointed at the wrong model gets plausible replies and no
 * indication anything is wrong.
 *
 * The tag is treated loosely -- `qwen3` matches `qwen3:1.7b` -- because with a
 * single model there is nothing to disambiguate, and clients vary in whether
 * they send one. An absent name means "whatever you have".
 */
function canServeModel(requested: string | undefined, configured: string): boolean {
  if (!requested) return true;
  if (requested === configured) return true;
  return requested.split(":")[0] === configured.split(":")[0];
}

function modelNotFound(requested: string): { error: string } {
  return { error: `model "${requested}" not found, try pulling it first` };
}

function mapOptions(
  options: Record<string, unknown> | undefined,
): Partial<LLMGeneratorParams> {
  if (!options) return {};
  const mapped: Partial<LLMGeneratorParams> = {};
  if (typeof options.temperature === "number")
    mapped.temperature = options.temperature;
  if (typeof options.top_p === "number") mapped.topP = options.top_p;
  if (typeof options.top_k === "number") mapped.topK = options.top_k;
  if (typeof options.num_predict === "number" && options.num_predict > 0)
    mapped.maxGeneratedTokens = options.num_predict;
  if (typeof options.seed === "number" && options.seed !== 0)
    mapped.seed = options.seed;
  if (typeof options.frequency_penalty === "number")
    mapped.frequencyPenalty = options.frequency_penalty;
  if (typeof options.repeat_penalty === "number")
    mapped.frequencyPenalty = options.repeat_penalty;
  return mapped;
}

const STOP_SEQUENCES = ["<|im_end|>", "<|im_start|>", "<|endoftext|>"];

function containsStopSequence(buffer: string): boolean {
  return STOP_SEQUENCES.some((seq) => buffer.includes(seq));
}

function trimAtStopSequence(text: string): string {
  let earliest = text.length;
  for (const seq of STOP_SEQUENCES) {
    const idx = text.indexOf(seq);
    if (idx !== -1 && idx < earliest) earliest = idx;
  }
  return text.substring(0, earliest);
}

function prependSystemPrompt(
  messages: ChatMessage[],
  config: ServerConfig,
): Message[] {
  const result: Message[] = messages.map((m) => ({
    role: m.role,
    content: m.content,
    ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
    ...(m.name ? { name: m.name } : {}),
  }));
  if (result.length > 0 && result[0].role !== "system" && config.systemPrompt) {
    result.unshift({ role: "system", content: config.systemPrompt });
  }
  return result;
}

/**
 * The Ollama HTTP API is stateless — every request carries its full message
 * array — but the Hailo LLM session is stateful and accumulates context across
 * generations. Without an explicit clear, the previous request's turns leak
 * into the next one (observed: a system prompt from one request steering a
 * later, unrelated request).
 *
 * Must be called while holding the mutex: it is an RPC on the shared connection.
 * A failure here is logged rather than fatal — a stale context degrades output
 * but should not fail the request outright.
 */
async function resetContext(llm: HailoLLM): Promise<void> {
  try {
    await llm.clearContext();
  } catch (err) {
    console.warn(
      "[hailo-node] clearContext failed:",
      err instanceof Error ? err.message : err,
    );
  }
}

export function createApp(
  llm: HailoLLM,
  mutex: Mutex,
  config: ServerConfig,
): Hono {
  const app = new Hono();
  // Stat the HEF once rather than per request; it cannot change under a
  // running server, since the path is fixed at startup.
  const modelMeta = describeModel(config.hefPath);

  // GET / — Ollama health check (clients probe this first)
  app.get("/", (c) => {
    return c.text("Ollama is running");
  });

  // HEAD / — health check variant
  app.on("HEAD", "/", (c) => {
    return c.body(null, 200);
  });

  // POST /api/chat
  app.post("/api/chat", async (c) => {
    const body = (await c.req.json()) as ChatRequest;
    const msg = body.messages;
    console.log(msg.length);
    console.log(msg[msg.length - 1]);
    if (!canServeModel(body.model, config.modelDisplayName)) {
      return c.json(modelNotFound(body.model as string), 404);
    }
    const messages = prependSystemPrompt(body.messages, config);
    const params = mapOptions(body.options);
    const tools = body.tools;
    const model = config.modelDisplayName;
    const shouldStream = body.stream !== false;

    if (shouldStream) {
      return stream(c, async (s) => {
        c.header("Content-Type", "application/x-ndjson");

        const release = await mutex.acquire();
        const startTime = Date.now();
        let tokenCount = 0;
        let aborted = false;

        s.onAbort(() => {
          aborted = true;
        });

        try {
          await resetContext(llm);
          let buffer = "";
          for await (const token of llm.generate(messages, params, tools)) {
            if (aborted) break;
            buffer += token;
            if (containsStopSequence(buffer)) break;
            tokenCount++;
            const chunk = JSON.stringify({
              model,
              created_at: new Date().toISOString(),
              message: { role: "assistant", content: token },
              done: false,
            });
            await s.write(chunk + "\n");
          }

          const totalDuration = (Date.now() - startTime) * 1_000_000;
          // Tool calls can only be recognised once the full response is known,
          // so they ride on the terminal chunk — the same place real Ollama
          // puts them. Text tokens still stream normally above.
          const parsed = tools?.length
            ? parseToolCalls(trimAtStopSequence(buffer))
            : null;

          const final = JSON.stringify({
            model,
            created_at: new Date().toISOString(),
            message: {
              role: "assistant",
              content: "",
              ...(parsed?.toolCalls.length
                ? { tool_calls: parsed.toolCalls }
                : {}),
            },
            done: true,
            total_duration: totalDuration,
            eval_count: tokenCount,
          });
          await s.write(final + "\n");
        } finally {
          release();
        }
      });
    }

    // Non-streaming
    const release = await mutex.acquire();
    const startTime = Date.now();
    let fullContent = "";
    let tokenCount = 0;

    try {
      await resetContext(llm);
      for await (const token of llm.generate(messages, params, tools)) {
        fullContent += token;
        if (containsStopSequence(fullContent)) {
          fullContent = trimAtStopSequence(fullContent);
          break;
        }
        tokenCount++;
      }
    } finally {
      release();
    }

    const totalDuration = (Date.now() - startTime) * 1_000_000;
    // Only parse when tools were offered — otherwise an ordinary reply that
    // happens to contain a JSON object would be rewritten into a tool call.
    const parsed = tools?.length
      ? parseToolCalls(fullContent)
      : { content: fullContent, toolCalls: [] };

    return c.json({
      model,
      created_at: new Date().toISOString(),
      message: {
        role: "assistant",
        content: parsed.content,
        ...(parsed.toolCalls.length ? { tool_calls: parsed.toolCalls } : {}),
      },
      done: true,
      total_duration: totalDuration,
      eval_count: tokenCount,
    });
  });

  // POST /api/generate
  app.post("/api/generate", async (c) => {
    const body = (await c.req.json()) as GenerateRequest;
    if (!canServeModel(body.model, config.modelDisplayName)) {
      return c.json(modelNotFound(body.model as string), 404);
    }
    const messages: Message[] = [];
    const systemContent = body.system ?? config.systemPrompt;
    if (systemContent) {
      messages.push({ role: "system", content: systemContent });
    }
    messages.push({ role: "user", content: body.prompt });
    const params = mapOptions(body.options);
    const model = config.modelDisplayName;
    const shouldStream = body.stream !== false;

    if (shouldStream) {
      return stream(c, async (s) => {
        c.header("Content-Type", "application/x-ndjson");

        const release = await mutex.acquire();
        const startTime = Date.now();
        let tokenCount = 0;
        let aborted = false;

        s.onAbort(() => {
          aborted = true;
        });

        try {
          await resetContext(llm);
          let buffer = "";
          for await (const token of llm.generate(messages, params)) {
            if (aborted) break;
            buffer += token;
            if (containsStopSequence(buffer)) break;
            tokenCount++;
            const chunk = JSON.stringify({
              model,
              created_at: new Date().toISOString(),
              response: token,
              done: false,
            });
            await s.write(chunk + "\n");
          }

          const totalDuration = (Date.now() - startTime) * 1_000_000;
          const final = JSON.stringify({
            model,
            created_at: new Date().toISOString(),
            response: "",
            done: true,
            total_duration: totalDuration,
            eval_count: tokenCount,
          });
          await s.write(final + "\n");
        } finally {
          release();
        }
      });
    }

    // Non-streaming
    const release = await mutex.acquire();
    const startTime = Date.now();
    let fullResponse = "";
    let tokenCount = 0;

    try {
      await resetContext(llm);
      for await (const token of llm.generate(messages, params)) {
        fullResponse += token;
        if (containsStopSequence(fullResponse)) {
          fullResponse = trimAtStopSequence(fullResponse);
          break;
        }
        tokenCount++;
      }
    } finally {
      release();
    }

    const totalDuration = (Date.now() - startTime) * 1_000_000;
    return c.json({
      model,
      created_at: new Date().toISOString(),
      response: fullResponse,
      done: true,
      total_duration: totalDuration,
      eval_count: tokenCount,
    });
  });

  // GET /api/tags
  app.get("/api/tags", (c) => {
    return c.json({
      models: [
        {
          name: config.modelDisplayName,
          model: config.modelDisplayName,
          modified_at: modelMeta.modifiedAt,
          size: modelMeta.size,
          digest: "",
          details: modelMeta.details,
        },
      ],
    });
  });

  // GET /api/version
  app.get("/api/version", (c) => {
    return c.json({ version: "0.1.0" });
  });

  // POST /api/show
  app.post("/api/show", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const requested = body.name ?? body.model;
    if (!canServeModel(requested, config.modelDisplayName)) {
      return c.json(modelNotFound(requested), 404);
    }
    return c.json({
      name: config.modelDisplayName,
      model: config.modelDisplayName,
      modelfile: "",
      parameters: "",
      template: llm.getPromptTemplate(),
      details: modelMeta.details,
      // Only the architecture is actually known. An exact parameter count used
      // to be reported here and was a guess dressed up as a measurement.
      model_info: modelMeta.architecture
        ? { "general.architecture": modelMeta.architecture }
        : {},
    });
  });

  return app;
}
