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
          modified_at: new Date().toISOString(),
          size: 0,
          digest: "",
          details: {
            parent_model: "",
            format: "hef",
            family: "qwen2",
            families: ["qwen2"],
            parameter_size: "1.5B",
            quantization_level: "",
          },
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
    const name = body.name ?? body.model ?? config.modelDisplayName;
    return c.json({
      name,
      model: name,
      modelfile: "",
      parameters: "",
      template: llm.getPromptTemplate(),
      details: {
        parent_model: "",
        format: "hef",
        family: "qwen2",
        families: ["qwen2"],
        parameter_size: "1.5B",
        quantization_level: "",
      },
      model_info: {
        "general.architecture": "qwen2",
        "general.parameter_count": 1_500_000_000,
      },
    });
  });

  return app;
}
