/**
 * Model providers other than Anthropic: OpenRouter, Venice.ai and a local Ollama.
 *
 * OpenRouter and Venice speak the OpenAI Chat Completions protocol; Ollama is
 * driven through its native /api/chat so the context window (num_ctx) can be
 * set, which its OpenAI-compatible endpoint cannot do. The factory keeps its
 * conversation in Anthropic's message shape, so this module translates the
 * history out, streams one turn back, and returns it as an Anthropic-shaped
 * message. The agent loop does not need to know which provider answered.
 */
import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type { Effort, ProviderId } from "./types.js";

export type OpenAIProviderId = Exclude<ProviderId, "anthropic">;

interface ProviderDef {
  id: ProviderId;
  label: string;
  envKey: string;
  baseUrl: string;
  defaultModel: string;
  keyUrl: string;
  /** Local providers need no API key. */
  keyless?: boolean;
}

const OLLAMA_URL = (process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434").replace(/\/+$/, "");
/** Context window requested from Ollama. Larger values cost more (V)RAM. */
export const OLLAMA_NUM_CTX = Math.max(4096, Number(process.env.OLLAMA_NUM_CTX) || 32_768);

export const PROVIDERS: Record<ProviderId, ProviderDef> = {
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    envKey: "ANTHROPIC_API_KEY",
    baseUrl: "https://api.anthropic.com",
    defaultModel: "claude-opus-5-5",
    keyUrl: "https://console.anthropic.com/settings/keys",
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    envKey: "OPENROUTER_API_KEY",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-5.5",
    keyUrl: "https://openrouter.ai/settings/keys",
  },
  venice: {
    id: "venice",
    label: "Venice.ai",
    envKey: "VENICE_API_KEY",
    baseUrl: "https://api.venice.ai/api/v1",
    defaultModel: "claude-sonnet-5-5",
    keyUrl: "https://venice.ai/settings/api",
  },
  ollama: {
    id: "ollama",
    label: "Ollama (local)",
    envKey: "OLLAMA_BASE_URL",
    baseUrl: OLLAMA_URL,
    defaultModel: "qwen3:8b",
    keyUrl: "https://ollama.com/search?c=tools",
    keyless: true,
  },
};

export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];

export function hasKey(provider: ProviderId): boolean {
  if (PROVIDERS[provider].keyless) return true;
  return Boolean(process.env[PROVIDERS[provider].envKey]?.trim());
}

/** An HTTP or protocol error from OpenRouter or Venice. */
export class ProviderError extends Error {
  constructor(
    readonly provider: OpenAIProviderId,
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

// ---------- model catalog ----------

export interface ModelInfo {
  id: string;
  label: string;
  contextLength: number | null;
  maxOutput: number | null;
  /** Reasoning effort values the model accepts; empty when it has no effort control. */
  efforts: string[];
}

const catalogCache = new Map<OpenAIProviderId, { at: number; models: ModelInfo[] }>();
const CATALOG_TTL_MS = 10 * 60_000;

/** Fetch the provider's tool-capable text models (cached for 10 minutes). */
export async function listModels(provider: OpenAIProviderId): Promise<ModelInfo[]> {
  const hit = catalogCache.get(provider);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.models;

  if (provider === "ollama") {
    const models = await listOllamaModels();
    catalogCache.set(provider, { at: Date.now(), models });
    return models;
  }
  const def = PROVIDERS[provider];
  const url = provider === "venice" ? `${def.baseUrl}/models?type=text` : `${def.baseUrl}/models`;
  const res = await fetch(url, { headers: authHeaders(provider, false), signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new ProviderError(provider, res.status, `Could not list ${def.label} models (HTTP ${res.status})`);
  const body = (await res.json()) as { data?: unknown[] };
  const raw = Array.isArray(body.data) ? body.data : [];
  const models = (provider === "openrouter" ? raw.map(fromOpenRouter) : raw.map(fromVenice))
    .filter((m): m is ModelInfo => m !== null)
    .sort((a, b) => a.id.localeCompare(b.id));
  catalogCache.set(provider, { at: Date.now(), models });
  return models;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function fromOpenRouter(m: any): ModelInfo | null {
  const params: string[] = Array.isArray(m?.supported_parameters) ? m.supported_parameters : [];
  if (typeof m?.id !== "string" || !params.includes("tools")) return null;
  return {
    id: m.id,
    label: typeof m.name === "string" ? m.name : m.id,
    contextLength: num(m.context_length),
    maxOutput: num(m.top_provider?.max_completion_tokens),
    efforts: params.includes("reasoning") ? ["low", "medium", "high"] : [],
  };
}

function fromVenice(m: any): ModelInfo | null {
  const spec = m?.model_spec ?? {};
  const caps = spec.capabilities ?? {};
  if (typeof m?.id !== "string" || m.type !== "text" || !caps.supportsFunctionCalling) return null;
  return {
    id: m.id,
    label: typeof spec.name === "string" ? spec.name : m.id,
    contextLength: num(spec.availableContextTokens ?? m.context_length),
    maxOutput: num(spec.maxCompletionTokens),
    efforts: caps.supportsReasoningEffort && Array.isArray(caps.reasoningEffortOptions) ? caps.reasoningEffortOptions : [],
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** Installed Ollama models that support tool calling (all of them on Ollama builds without capabilities). */
async function listOllamaModels(): Promise<ModelInfo[]> {
  const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(5_000) }).catch((err: Error) => {
    throw new ProviderError("ollama", null, `Ollama is not reachable at ${OLLAMA_URL} (${err.message}). Start it with \`ollama serve\`.`);
  });
  if (!res.ok) throw new ProviderError("ollama", res.status, `Could not list Ollama models (HTTP ${res.status})`);
  const tags = ((await res.json()) as { models?: { name?: string }[] }).models ?? [];
  const infos = await Promise.all(
    tags.map(async (t): Promise<ModelInfo | null> => {
      if (typeof t.name !== "string") return null;
      try {
        const r = await fetch(`${OLLAMA_URL}/api/show`, { method: "POST", body: JSON.stringify({ model: t.name }), signal: AbortSignal.timeout(10_000) });
        const show = (await r.json()) as { capabilities?: string[]; model_info?: Record<string, unknown> };
        const caps = show.capabilities;
        if (caps && !caps.includes("tools")) return null;
        const ctxEntry = Object.entries(show.model_info ?? {}).find(([k]) => k.endsWith(".context_length"));
        return {
          id: t.name,
          label: t.name,
          contextLength: num(ctxEntry?.[1]),
          maxOutput: null,
          efforts: caps?.includes("thinking") ? (t.name.startsWith("gpt-oss") ? ["low", "medium", "high"] : ["on"]) : [],
        };
      } catch {
        return { id: t.name, label: t.name, contextLength: null, maxOutput: null, efforts: [] };
      }
    }),
  );
  return infos.filter((m): m is ModelInfo => m !== null).sort((a, b) => a.id.localeCompare(b.id));
}

/** The context window a request will really get, when known (Ollama: the num_ctx we send). */
export async function contextLimit(provider: OpenAIProviderId, model: string): Promise<number | null> {
  const info = await modelInfo(provider, model);
  return provider === "ollama" ? ollamaContext(info) : (info?.contextLength ?? null);
}

/** Context window actually used for an Ollama model: OLLAMA_NUM_CTX, capped by what the model supports. */
export function ollamaContext(info: ModelInfo | null): number {
  return info?.contextLength ? Math.min(info.contextLength, OLLAMA_NUM_CTX) : OLLAMA_NUM_CTX;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** The model's closest supported effort at or below the requested one (never "none"). */
export function pickEffort(requested: Effort, supported: string[]): string | null {
  const usable = supported.filter((e) => EFFORT_ORDER.includes(e));
  if (!usable.length) return null;
  const want = EFFORT_ORDER.indexOf(requested);
  const below = usable.filter((e) => EFFORT_ORDER.indexOf(e) <= want);
  const pool = below.length ? below : usable;
  return pool.reduce((best, e) => (Math.abs(EFFORT_ORDER.indexOf(e) - want) < Math.abs(EFFORT_ORDER.indexOf(best) - want) ? e : best));
}

// ---------- message translation ----------

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => (c && typeof c === "object" && "text" in c && typeof c.text === "string" ? c.text : ""))
    .filter(Boolean)
    .join("\n");
}

/** Translate the factory's Anthropic-shaped history into Chat Completions messages. */
export function toChatMessages(system: string, convo: Anthropic.Beta.BetaMessageParam[]): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: system }];
  for (const msg of convo) {
    const blocks = msg.content;
    if (typeof blocks === "string") {
      out.push({ role: msg.role, content: blocks });
      continue;
    }
    if (!Array.isArray(blocks)) continue;
    if (msg.role === "assistant") {
      const text: string[] = [];
      const calls: ChatToolCall[] = [];
      for (const b of blocks) {
        if (b.type === "text") text.push(b.text);
        else if (b.type === "compaction" && typeof b.content === "string") text.push(b.content);
        else if (b.type === "tool_use") {
          calls.push({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
        }
        // thinking, redacted_thinking and fallback blocks are Anthropic-only and are dropped.
      }
      if (!text.length && !calls.length) continue;
      out.push({ role: "assistant", content: text.join("\n\n") || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    const text: string[] = [];
    for (const b of blocks) {
      if (b.type === "tool_result") {
        const body = blockText(b.content) || "(no output)";
        out.push({ role: "tool", tool_call_id: b.tool_use_id, content: b.is_error ? `Error: ${body}` : body });
      } else if (b.type === "text") text.push(b.text);
    }
    if (text.length) out.push({ role: "user", content: text.join("\n\n") });
  }
  return out;
}

// ---------- streaming one turn ----------

export interface ChatTurnRequest {
  provider: OpenAIProviderId;
  model: string;
  effort: Effort;
  showThinking: boolean;
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];
  tools: { name: string; description?: string; input_schema: unknown }[];
  signal: AbortSignal;
  onText: (delta: string) => void;
  onThinking: (delta: string) => void;
  /** Called once the provider has answered with a 200 and the stream is open. */
  onConnected: () => void;
  onToolStart: () => void;
}

export interface ChatTurnResult {
  message: Anthropic.Beta.BetaMessage;
  /** Prompt tokens the provider reported for this request, when it reported any. */
  promptTokens: number | null;
  /** Reasoning text the model streamed, for the agent feed only (never stored in history). */
  thinking: string;
}

function authHeaders(provider: OpenAIProviderId, required = true): Record<string, string> {
  const def = PROVIDERS[provider];
  const key = def.keyless ? undefined : process.env[def.envKey]?.trim();
  if (!key && required && !def.keyless) throw new ProviderError(provider, 401, `${def.envKey} is not set.`);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (provider === "openrouter") headers["X-Title"] = "Empty Software Factory";
  return headers;
}

async function modelInfo(provider: OpenAIProviderId, model: string): Promise<ModelInfo | null> {
  try {
    return (await listModels(provider)).find((m) => m.id === model) ?? null;
  } catch {
    return null; // the catalog is an optimization; the request itself still goes out
  }
}

export async function streamChatTurn(req: ChatTurnRequest): Promise<ChatTurnResult> {
  const def = PROVIDERS[req.provider];
  const info = await modelInfo(req.provider, req.model);
  if (req.provider === "ollama") return streamOllamaTurn(req, info);
  const effort = pickEffort(req.effort, info?.efforts ?? []);

  const body: Record<string, unknown> = {
    model: req.model,
    stream: true,
    stream_options: { include_usage: true },
    messages: toChatMessages(req.system, req.messages),
    tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })),
    tool_choice: "auto",
  };
  if (info?.maxOutput) body.max_tokens = Math.min(info.maxOutput, 64_000);
  if (req.provider === "openrouter") {
    if (effort) body.reasoning = { effort, exclude: !req.showThinking };
    body.usage = { include: true };
  } else {
    if (effort) body.reasoning_effort = effort;
    // Venice prepends its own persona unless told not to; the factory supplies the system prompt.
    body.venice_parameters = { include_venice_system_prompt: false, strip_thinking_response: !req.showThinking };
  }

  const res = await fetch(`${def.baseUrl}/chat/completions`, {
    method: "POST",
    headers: authHeaders(req.provider),
    body: JSON.stringify(body),
    signal: req.signal,
  });
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => "");
    throw new ProviderError(req.provider, res.status, `${def.label} HTTP ${res.status}: ${errorDetail(detail) || res.statusText}`);
  }
  req.onConnected();

  let text = "";
  let thinking = "";
  let finish: string | null = null;
  let promptTokens: number | null = null;
  let outputTokens = 0;
  const calls = new Map<number, { id: string; name: string; args: string }>();

  const handle = (chunk: StreamChunk) => {
    if (chunk.error) throw new ProviderError(req.provider, null, `${def.label} stream error: ${chunk.error.message ?? JSON.stringify(chunk.error)}`);
    if (chunk.usage) {
      promptTokens = chunk.usage.prompt_tokens ?? promptTokens;
      outputTokens = chunk.usage.completion_tokens ?? outputTokens;
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finish = choice.finish_reason;
    const d = choice.delta ?? {};
    const reasoning = d.reasoning ?? d.reasoning_content;
    if (typeof reasoning === "string" && reasoning) {
      thinking += reasoning;
      if (req.showThinking) req.onThinking(reasoning);
    }
    if (typeof d.content === "string" && d.content) {
      text += d.content;
      req.onText(d.content);
    }
    for (const tc of d.tool_calls ?? []) {
      const idx = tc.index ?? calls.size;
      let call = calls.get(idx);
      if (!call) {
        call = { id: tc.id ?? "", name: "", args: "" };
        calls.set(idx, call);
        req.onToolStart();
      }
      if (tc.id) call.id = tc.id;
      if (tc.function?.name) call.name += tc.function.name;
      if (tc.function?.arguments) call.args += tc.function.arguments;
    }
  };

  for await (const data of sseData(res.body)) {
    if (data === "[DONE]") break;
    let chunk: StreamChunk;
    try {
      chunk = JSON.parse(data) as StreamChunk;
    } catch {
      continue; // keep-alive or a vendor comment that is not JSON
    }
    handle(chunk);
  }

  const message = buildMessage(req.model, text, [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c), finish === "length" ? "max_tokens" : finish === "content_filter" ? "refusal" : null, promptTokens, outputTokens);
  return { message, promptTokens, thinking: req.showThinking ? thinking.trim() : "" };
}


type RawCall = { id: string; name: string; args: string };

/** Assemble an Anthropic-shaped assistant message from streamed text and tool calls. */
function buildMessage(model: string, text: string, rawCalls: RawCall[], forcedStop: "max_tokens" | "refusal" | null, promptTokens: number | null, outputTokens: number) {
  const content: Anthropic.Beta.BetaContentBlock[] = [];
  // Reasoning text is reported separately: an unsigned thinking block in the history
  // would be rejected if the conversation is later sent to Anthropic.
  if (text) content.push({ type: "text", text, citations: null } as Anthropic.Beta.BetaContentBlock);
  for (const call of rawCalls) {
    if (!call.name) continue;
    let input: unknown;
    try {
      input = call.args.trim() ? JSON.parse(call.args) : {};
    } catch {
      // Surface as a broken stream so the agent loop re-issues the turn.
      throw new SyntaxError(`Tool call ${call.name} had unparseable arguments`);
    }
    const id = /^[a-zA-Z0-9_-]+$/.test(call.id) ? call.id : `call_${randomUUID().replaceAll("-", "")}`;
    content.push({ type: "tool_use", id, name: call.name, input } as Anthropic.Beta.BetaContentBlock);
  }

  const hasTools = content.some((b) => b.type === "tool_use");
  const stop_reason = forcedStop ?? (hasTools ? "tool_use" : "end_turn");

  const message = {
    id: `msg_${randomUUID()}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: promptTokens ?? 0, output_tokens: outputTokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as Anthropic.Beta.BetaMessage;
  return message;
}

// ---------- Ollama (native /api/chat) ----------

type OllamaMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: { function: { name: string; arguments: unknown } }[] }
  | { role: "tool"; content: string; tool_name?: string };

/** Chat Completions messages to Ollama's native shape (object arguments, tool results by name). */
export function toOllamaMessages(messages: ChatMessage[]): OllamaMessage[] {
  const names = new Map<string, string>();
  return messages.map((m): OllamaMessage => {
    if (m.role === "assistant") {
      for (const c of m.tool_calls ?? []) names.set(c.id, c.function.name);
      const calls = m.tool_calls?.map((c) => ({ function: { name: c.function.name, arguments: safeJson(c.function.arguments) } }));
      return { role: "assistant", content: m.content ?? "", ...(calls?.length ? { tool_calls: calls } : {}) };
    }
    if (m.role === "tool") return { role: "tool", content: m.content, tool_name: names.get(m.tool_call_id) };
    return m;
  });
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

interface OllamaChunk {
  error?: string;
  message?: { content?: string; thinking?: string; tool_calls?: { function?: { name?: string; arguments?: unknown } }[] };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

function ollamaBody(model: string, messages: OllamaMessage[], info: ModelInfo | null, extra: Record<string, unknown>) {
  return { model, messages, options: { num_ctx: ollamaContext(info) }, ...extra };
}

async function ollamaFetch(body: unknown, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal }).catch((err: Error) => {
    if (err.name === "AbortError") throw err;
    throw new ProviderError("ollama", null, `Ollama is not reachable at ${OLLAMA_URL} (${err.message}). Start it with \`ollama serve\`.`);
  });
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => "");
    const hint = res.status === 404 ? ` Pull it with \`ollama pull ${(body as { model: string }).model}\`.` : "";
    throw new ProviderError("ollama", res.status, `Ollama HTTP ${res.status}: ${errorDetail(detail) || res.statusText}.${hint}`);
  }
  return res;
}

async function streamOllamaTurn(req: ChatTurnRequest, info: ModelInfo | null): Promise<ChatTurnResult> {
  const extra: Record<string, unknown> = {
    stream: true,
    tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })),
  };
  // gpt-oss takes a level; other thinking models take a boolean. Non-thinking models get nothing.
  if (info?.efforts.includes("on")) extra.think = true;
  else if (info?.efforts.length) extra.think = pickEffort(req.effort, info.efforts) ?? true;
  const res = await ollamaFetch(ollamaBody(req.model, toOllamaMessages(toChatMessages(req.system, req.messages)), info, extra), req.signal);
  req.onConnected();

  let text = "";
  let thinking = "";
  let doneReason: string | null = null;
  let promptTokens: number | null = null;
  let outputTokens = 0;
  const calls: RawCall[] = [];

  for await (const line of ndjsonLines(res.body!)) {
    let chunk: OllamaChunk;
    try {
      chunk = JSON.parse(line) as OllamaChunk;
    } catch {
      continue;
    }
    if (chunk.error) throw new ProviderError("ollama", null, `Ollama error: ${chunk.error}`);
    const m = chunk.message ?? {};
    if (m.thinking) {
      thinking += m.thinking;
      if (req.showThinking) req.onThinking(m.thinking);
    }
    if (m.content) {
      text += m.content;
      req.onText(m.content);
    }
    for (const tc of m.tool_calls ?? []) {
      if (!tc.function?.name) continue;
      if (!calls.length) req.onToolStart();
      // Ollama sends each tool call whole, with its arguments already parsed.
      const args = tc.function.arguments;
      calls.push({ id: "", name: tc.function.name, args: typeof args === "string" ? args : JSON.stringify(args ?? {}) });
    }
    if (chunk.done) {
      doneReason = chunk.done_reason ?? null;
      promptTokens = chunk.prompt_eval_count ?? null;
      outputTokens = chunk.eval_count ?? 0;
      break;
    }
  }

  const message = buildMessage(req.model, text, calls, doneReason === "length" ? "max_tokens" : null, promptTokens, outputTokens);
  return { message, promptTokens, thinking: req.showThinking ? thinking.trim() : "" };
}

async function* ndjsonLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const bytes of body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(bytes, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) yield line;
    }
  }
  if (buf.trim()) yield buf.trim();
}

/** One-shot, non-streaming completion used for client-side compaction summaries. */
export async function completeOnce(provider: OpenAIProviderId, model: string, system: string, user: string, signal?: AbortSignal): Promise<string> {
  if (provider === "ollama") {
    const info = await modelInfo(provider, model);
    const msgs: OllamaMessage[] = [
      { role: "system", content: system },
      { role: "user", content: user },
    ];
    const res = await ollamaFetch(ollamaBody(model, msgs, info, { stream: false, think: false }), signal);
    const out = ((await res.json()) as { message?: { content?: string } }).message?.content?.trim();
    if (!out) throw new ProviderError("ollama", null, "Ollama returned an empty summary");
    return out;
  }
  const def = PROVIDERS[provider];
  const body: Record<string, unknown> = {
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  };
  if (provider === "venice") body.venice_parameters = { include_venice_system_prompt: false, strip_thinking_response: true };
  const res = await fetch(`${def.baseUrl}/chat/completions`, { method: "POST", headers: authHeaders(provider), body: JSON.stringify(body), signal });
  const raw = await res.text();
  if (!res.ok) throw new ProviderError(provider, res.status, `${def.label} HTTP ${res.status}: ${errorDetail(raw) || res.statusText}`);
  const json = JSON.parse(raw) as { choices?: { message?: { content?: string | null } }[] };
  const out = json.choices?.[0]?.message?.content?.trim();
  if (!out) throw new ProviderError(provider, null, `${def.label} returned an empty summary`);
  return out;
}

interface StreamChunk {
  error?: { message?: string };
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  choices?: {
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
    };
  }[];
}

function errorDetail(raw: string): string {
  try {
    const j = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
    if (typeof j.error === "string") return j.error;
    return j.error?.message ?? j.message ?? raw.slice(0, 500);
  } catch {
    return raw.slice(0, 500);
  }
}

/** Yield the `data:` payloads of a server-sent-events body. */
async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = "";
  let data: string[] = [];
  for await (const bytes of body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(bytes, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line === "") {
        if (data.length) yield data.join("\n");
        data = [];
      } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      // ":" comment lines (OpenRouter keep-alives) and other fields are ignored.
    }
  }
  if (data.length) yield data.join("\n");
}
