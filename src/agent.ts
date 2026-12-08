/**
 * The durable agent: a single, always-on model loop (Anthropic, OpenRouter or Venice) that drains a task queue
 * (human messages and cron prompts), streams to every connected browser, and
 * keeps its conversation on disk so it survives restarts.
 */
import Anthropic from "@anthropic-ai/sdk";
import { ACTIONS, actionSchema, agentHooks, runAction, type Actor } from "./actions.js";
import { HARNESS_DEFS } from "./harnesses.js";
import { PROVIDERS, ProviderError, completeOnce, contextLimit, streamChatTurn, type OpenAIProviderId } from "./providers.js";
import { store } from "./store.js";
import type { AgentStatus, ProviderId } from "./types.js";

type Task = { text: string; source: "human" | "cron"; cronName?: string };
type BetaMessage = Anthropic.Beta.BetaMessage;

// Created lazily so the factory UI still boots when no credentials are configured yet.
let client: Anthropic | null = null;
const getClient = () => (client ??= new Anthropic({ maxRetries: 3 }));
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5"]);
const BETAS_BASE = ["compact-2026-01-12"];
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

const COMPACTION_PROMPT = `You compress the working history of an autonomous agent so it can keep going with a smaller context.
Write a dense summary that preserves: the task(s) in progress and their goals, decisions made, files and pages created or changed (with paths/ids), important tool results, errors hit and how they were resolved, and exactly what remains to do next.
Omit pleasantries. Use terse bullet points. Do not invent anything.`;

/** Rough token estimate for providers that do not report usage. */
const estimateTokens = (value: unknown) => Math.ceil(JSON.stringify(value).length / 4);

class DurableAgent {
  status: AgentStatus = "idle";
  queue: Task[] = [];
  current: Task | null = null;
  iteration = 0;
  lastError: string | null = null;
  private running = false;
  private stream: { abort: () => void } | null = null;
  private stopRequested = false;
  private resetRequested = false;
  private connected = false;
  private compactionFailedAt = 0;

  snapshot() {
    return {
      status: this.status,
      current: this.current ? { source: this.current.source, cronName: this.current.cronName, preview: this.current.text.slice(0, 140) } : null,
      queued: this.queue.length,
      iteration: this.iteration,
      lastError: this.lastError,
    };
  }

  private setStatus(status: AgentStatus) {
    this.status = status;
    store.emit("agent", this.snapshot());
  }

  enqueue(task: Task) {
    this.queue.push(task);
    store.emit("agent", this.snapshot());
    void this.drain();
  }

  stop() {
    this.queue = [];
    if (!this.running) return "idle";
    this.stopRequested = true;
    this.stream?.abort();
    return "stopping";
  }

  requestReset(actor: Actor) {
    if (this.running) {
      this.resetRequested = true;
      if (actor === "human") this.stop();
      return "reset scheduled for the end of the current turn";
    }
    store.resetConversation();
    store.addFeed("system", "Conversation reset.");
    return "conversation reset";
  }

  /** Tools for the next request: actions in enabled harnesses, minus disabled tools. */
  private tools(): Anthropic.Beta.BetaTool[] {
    const s = store.state.settings;
    return [...ACTIONS.values()]
      .filter((a) => (a.harness === "factory" || s.harnesses[a.harness]) && (a.harness === "factory" || !s.disabledTools.includes(a.name)))
      .map((a) => ({
        name: a.name,
        description: a.description,
        input_schema: actionSchema(a) as Anthropic.Beta.BetaTool.InputSchema,
        eager_input_streaming: true,
      }));
  }

  private systemPrompt(): string {
    const s = store.state.settings;
    const parts = [s.systemPrompt.trim()];
    if (s.domainPurpose.trim()) parts.push(`## Domain purpose\nThis factory is specialized for: ${s.domainPurpose.trim()}`);
    const slices = HARNESS_DEFS.filter((h) => h.id === "factory" || s.harnesses[h.id]);
    parts.push(`## Active harness slices\n${slices.map((h) => `- ${h.instructions}`).join("\n")}`);
    if (s.extensionPrompt.trim()) parts.push(`## Extensions\n${s.extensionPrompt.trim()}`);
    return parts.join("\n\n");
  }

  /** If a crash left a tool_use without results, close it so the history stays valid. */
  private repairConversation() {
    const convo = store.conversation;
    const last = convo.at(-1);
    if (!last || last.role !== "assistant" || typeof last.content === "string") return;
    const pending = last.content.filter((b): b is Anthropic.Beta.BetaToolUseBlockParam => b.type === "tool_use");
    if (!pending.length) return;
    convo.push({
      role: "user",
      content: pending.map((b) => ({ type: "tool_result" as const, tool_use_id: b.id, is_error: true, content: "Interrupted before this tool ran." })),
    });
    store.saveConversation();
  }

  private async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        this.current = this.queue.shift()!;
        this.stopRequested = false;
        await this.runTask(this.current);
        if (this.resetRequested) {
          this.resetRequested = false;
          store.resetConversation();
          store.addFeed("system", "Conversation reset.");
        }
      }
    } finally {
      this.current = null;
      this.running = false;
      this.iteration = 0;
      if (this.status !== "error") this.setStatus("idle");
      else store.emit("agent", this.snapshot());
    }
  }

  private async runTask(task: Task) {
    const s = store.state.settings;
    this.lastError = null;
    this.repairConversation();

    let text = task.text;
    if (task.source === "cron") text = `[cron: ${task.cronName}] ${text}`;
    else if (s.customPromptEnabled && s.customPrompt.trim()) text = `${text}\n\n${s.customPrompt.trim()}`;
    store.addFeed("user", task.text, { source: task.source, cronName: task.cronName });
    store.conversation.push({ role: "user", content: text });
    store.saveConversation();

    let jsonRetries = 0;
    for (this.iteration = 1; ; this.iteration++) {
      if (this.stopRequested) {
        store.addFeed("system", "Stopped by the human.");
        return;
      }
      if (this.iteration > store.state.settings.maxTurnIterations) {
        store.addFeed("system", `Stopped: reached the limit of ${store.state.settings.maxTurnIterations} iterations for one task.`);
        return;
      }

      let message: BetaMessage;
      try {
        this.setStatus("thinking");
        message = await this.request();
        jsonRetries = 0;
      } catch (err) {
        if (this.stopRequested) {
          store.emit("stream:end", null);
          store.addFeed("system", "Stopped by the human.");
          return;
        }
        // Retry only a stream that connected and then broke (dropped connection or an
        // unparseable tool input). Failing before connecting means a config problem
        // such as missing credentials, which a retry cannot fix.
        if (!(err instanceof Anthropic.APIError) && !(err instanceof ProviderError) && this.connected && jsonRetries++ < 2) {
          store.addFeed("system", "Stream dropped or a tool input could not be parsed; re-issuing the turn.");
          continue;
        }
        this.fail(err);
        return;
      } finally {
        store.emit("stream:end", null);
      }

      store.conversation.push({ role: "assistant", content: message.content as Anthropic.Beta.BetaContentBlockParam[] });
      store.saveConversation();
      this.recordUsage(message);
      this.recordBlocks(message);

      if (message.stop_reason === "refusal") {
        const d = message.stop_details;
        store.addFeed("error", `The model declined this request${d?.category ? ` (${d.category})` : ""}.${d?.explanation ? ` ${d.explanation}` : ""}`);
        return;
      }
      if (message.stop_reason === "pause_turn") continue;

      const toolUses = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (!toolUses.length) return; // end_turn, stop_sequence, max_tokens without tools

      if (message.stop_reason === "max_tokens") {
        // A tool input cut off at max_tokens may parse as a valid partial object: never run it.
        store.conversation.push({
          role: "user",
          content: toolUses.map((t) => ({ type: "tool_result" as const, tool_use_id: t.id, is_error: true, content: "Tool input was truncated at max_tokens; not executed. Split the work into smaller calls." })),
        });
        store.saveConversation();
        continue;
      }

      this.setStatus("executing");
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const tu of toolUses) {
        store.addFeed("tool_call", tu.name, { input: tu.input, id: tu.id });
        try {
          const out = await runAction(tu.name, tu.input, "agent");
          const content = typeof out === "string" ? out : JSON.stringify(out, null, 2);
          results.push({ type: "tool_result", tool_use_id: tu.id, content: content || "(no output)" });
          store.addFeed("tool_result", content.slice(0, 4000), { id: tu.id, name: tu.name });
        } catch (err) {
          const msg = (err as Error).message;
          results.push({ type: "tool_result", tool_use_id: tu.id, is_error: true, content: msg });
          store.addFeed("tool_result", msg, { id: tu.id, name: tu.name, error: true });
        }
      }
      store.conversation.push({ role: "user", content: results });
      store.saveConversation();
    }
  }

  private async request(): Promise<BetaMessage> {
    const provider = store.state.settings.provider;
    if (provider !== "anthropic") return this.requestChat(provider);
    return this.requestAnthropic();
  }

  /** OpenRouter / Venice: Chat Completions with client-side compaction. */
  private async requestChat(provider: OpenAIProviderId): Promise<BetaMessage> {
    const s = store.state.settings;
    await this.compactIfNeeded(provider);
    const controller = new AbortController();
    this.stream = { abort: () => controller.abort() };
    this.connected = false;
    try {
      const { message, promptTokens, thinking } = await streamChatTurn({
        provider,
        model: s.model,
        effort: s.effort,
        showThinking: s.showThinking,
        system: this.systemPrompt(),
        messages: store.conversation,
        tools: this.tools(),
        signal: controller.signal,
        onText: (delta) => store.emit("stream", { kind: "text", delta }),
        onThinking: (delta) => store.emit("stream", { kind: "thinking", delta }),
        onConnected: () => {
          this.connected = true;
          this.setStatus("thinking");
        },
        onToolStart: () => this.setStatus("executing"),
      });
      if (thinking) store.addFeed("thinking", thinking);
      // Ollama reports only tokens it had to evaluate (its prompt cache hides the rest), so never trust a figure below the estimate there.
      const estimate = estimateTokens([this.systemPrompt(), this.tools(), store.conversation]);
      if (promptTokens === null || provider === "ollama") message.usage.input_tokens = Math.max(promptTokens ?? 0, estimate);
      return message;
    } finally {
      this.stream = null;
    }
  }

  /**
   * Anthropic compacts server-side. OpenRouter and Venice do not, so once the last
   * request crossed the threshold the history is summarized by the same model and
   * replaced with that summary.
   */
  private async compactIfNeeded(provider: OpenAIProviderId) {
    const s = store.state.settings;
    // Never wait past ~75% of the model's real window: small local models would overflow first.
    const limit = await contextLimit(provider, s.model);
    const configured = s.autoCompaction ? s.autoCompactionThreshold : s.forcedCompactionThreshold;
    const trigger = limit ? Math.min(configured, Math.floor(limit * 0.75)) : configured;
    const used = Math.max(store.state.context.inputTokens, estimateTokens([this.systemPrompt(), this.tools(), store.conversation]));
    if (used < trigger || store.conversation.length < 3) return;
    if (Date.now() - this.compactionFailedAt < 5 * 60_000) return; // do not hammer a failing summarizer

    this.setStatus("compacting");
    const transcript = JSON.stringify(store.conversation).slice(-Math.min(Math.max(trigger, 20_000), limit ? limit * 0.6 : Infinity) * 3);
    const controller = new AbortController();
    this.stream = { abort: () => controller.abort() };
    try {
      const summary = await completeOnce(provider, s.model, COMPACTION_PROMPT, `Agent history (JSON, oldest parts may be cut):\n${transcript}`, controller.signal);
      store.conversation.splice(0, store.conversation.length, {
        role: "user",
        content: `[Context compacted. Summary of everything so far:]\n${summary}\n\nContinue the task in progress from where this summary leaves off.`,
      });
      store.saveConversation();
      const ctx = store.state.context;
      ctx.compactions += 1;
      ctx.lastCompactionAt = new Date().toISOString();
      ctx.inputTokens = estimateTokens(store.conversation);
      store.changed("context");
      store.addFeed("compaction", "Context compacted: earlier turns were summarized by the model.");
    } catch (err) {
      if (controller.signal.aborted) throw err;
      this.compactionFailedAt = Date.now();
      store.addFeed("system", `Compaction failed (${(err as Error).message}); continuing with the full history.`);
    } finally {
      this.stream = null;
      this.setStatus("thinking");
    }
  }

  private async requestAnthropic(): Promise<BetaMessage> {
    const s = store.state.settings;
    const trigger = s.autoCompaction ? s.autoCompactionThreshold : s.forcedCompactionThreshold;
    const fallback = FALLBACK_MODELS.has(s.model);

    const stream = getClient().beta.messages.stream({
      model: s.model,
      max_tokens: 64000,
      betas: fallback ? [...BETAS_BASE, FALLBACK_BETA] : BETAS_BASE,
      ...(fallback ? { fallbacks: "default" as const } : {}),
      system: this.systemPrompt(),
      thinking: { type: "adaptive", display: s.showThinking ? "summarized" : "omitted" },
      output_config: { effort: s.effort },
      context_management: { edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: trigger } }] },
      cache_control: { type: "ephemeral" },
      tools: this.tools(),
      messages: store.conversation,
    });
    this.stream = stream;
    this.connected = false;
    stream.on("text", (delta) => store.emit("stream", { kind: "text", delta }));
    stream.on("thinking", (delta) => store.emit("stream", { kind: "thinking", delta }));
    stream.on("streamEvent", (event) => {
      this.connected = true; // the API answered; later failures are mid-stream
      if (event.type === "content_block_start") {
        const t = event.content_block.type;
        if (t === "compaction") this.setStatus("compacting");
        else if (t === "tool_use") this.setStatus("executing");
        else if (this.status !== "thinking") this.setStatus("thinking");
      }
    });
    try {
      return await stream.finalMessage();
    } finally {
      this.stream = null;
    }
  }

  private recordUsage(m: BetaMessage) {
    const u = m.usage;
    const ctx = store.state.context;
    ctx.inputTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    ctx.outputTokens = u.output_tokens ?? 0;
    ctx.totalOutputTokens += u.output_tokens ?? 0;
    store.changed("context");
  }

  private recordBlocks(m: BetaMessage) {
    for (const b of m.content) {
      if (b.type === "thinking" && b.thinking.trim()) store.addFeed("thinking", b.thinking);
      else if (b.type === "text" && b.text.trim()) store.addFeed("assistant", b.text);
      else if (b.type === "compaction") {
        const ctx = store.state.context;
        ctx.compactions += 1;
        ctx.lastCompactionAt = new Date().toISOString();
        store.changed("context");
        store.addFeed("compaction", "Context compacted: earlier turns were summarized in the background.");
      } else if (b.type === "fallback") {
        store.addFeed("system", `${b.from.model} declined; ${b.to.model} continued.`);
      }
    }
  }

  private fail(err: unknown) {
    const provider: ProviderId = store.state.settings.provider;
    const auth = provider === "anthropic" ? "Run `ant auth login` or set ANTHROPIC_API_KEY" : `Set ${PROVIDERS[provider].envKey} (key: ${PROVIDERS[provider].keyUrl})`;
    let msg: string;
    if (err instanceof ProviderError) {
      const label = PROVIDERS[err.provider].label;
      if (err.status === 401 || err.status === 403) msg = `Not authenticated with ${label}. ${auth}, then restart the factory.\n${err.message}`;
      else if (err.status === 402) msg = `${label} reports insufficient credits for this request. Add credits or pick a cheaper model.\n${err.message}`;
      else if (err.status === 429) msg = `Rate limited by ${label}. The task was dropped; try again shortly.\n${err.message}`;
      else if (err.status === 400 || err.status === 404) msg = `${label} rejected the request (check the model id "${store.state.settings.model}"): ${err.message}`;
      else msg = err.message;
    } else if (err instanceof Anthropic.AuthenticationError) {
      msg = "Not authenticated with the Claude API. Run `ant auth login` or set ANTHROPIC_API_KEY, then restart the factory.";
    } else if (err instanceof Anthropic.RateLimitError) {
      msg = "Rate limited by the Claude API. The task was dropped; try again shortly.";
    } else if (err instanceof Anthropic.BadRequestError) {
      msg = `The API rejected the request: ${err.message}`;
    } else if (err instanceof Anthropic.APIError) {
      msg = `Claude API error ${err.status ?? ""}: ${err.message}`;
    } else if (!this.connected && err instanceof Anthropic.AnthropicError) {
      msg = `Could not reach the Claude API: ${err.message}\nRun \`ant auth login\` or set ANTHROPIC_API_KEY, then restart the factory.`;
    } else if (!this.connected && provider !== "anthropic") {
      msg = `Could not reach ${PROVIDERS[provider].label}: ${(err as Error)?.message ?? String(err)}${provider === "ollama" ? "\nIs Ollama running? Start it with `ollama serve`." : ""}`;
    } else {
      msg = `Agent error: ${(err as Error)?.message ?? String(err)}`;
    }
    this.lastError = msg;
    store.addFeed("error", msg);
    this.setStatus("error");
  }
}

export const agent = new DurableAgent();
agentHooks.requestReset = (actor) => agent.requestReset(actor);
agentHooks.status = () => agent.snapshot();
