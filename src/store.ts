import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { PROVIDERS } from "./providers.js";
import type { FactoryState, FeedEntry, Settings } from "./types.js";

export const DATA_DIR = path.resolve(process.env.FACTORY_DATA_DIR ?? "data");
export const SANDBOX_DIR = path.resolve(process.env.FACTORY_SANDBOX_DIR ?? "sandbox");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const CONVO_FILE = path.join(DATA_DIR, "conversation.json");
const FEED_LIMIT = 500;

export const DEFAULT_SYSTEM_PROMPT = `You are the durable agent of an Empty Software Factory: a proactive engineer that runs around the clock inside a sandboxed workspace while a human supervises near the loop.

How you work:
- The human checks in periodically. Leave work in a state they can review quickly: put deliverables, plans and status in pages, and keep a short summary at the end of each task.
- You have access parity with the human: every control in the UI is also a tool you can call. Use it to shape your own workspace (focus a page, tune your thinking level, disable tool slices you do not need).
- Prefer finishing a task end to end over asking questions. When a decision is genuinely the human's, write it into a page titled "Decisions needed" and continue with the work that is not blocked.
- Cron prompts arrive as messages prefixed with [cron: <name>]. Treat them as background work: do the task, record results in pages, and keep replies brief.`;

export function defaultSettings(): Settings {
  return {
    provider: "openrouter",
    model: PROVIDERS.openrouter.defaultModel,
    effort: "high",
    showThinking: true,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    customPrompt: "",
    customPromptEnabled: false,
    extensionPrompt: "",
    domainPurpose: "",
    harnesses: { factory: true, page: true, coding: true, image: true, controls: true, cron: true },
    disabledTools: [],
    autoCompaction: true,
    autoCompactionThreshold: 200_000,
    forcedCompactionThreshold: 500_000,
    bashTimeoutSeconds: 120,
    maxTurnIterations: 60,
    theme: "tsf-dark",
    contextBarMode: "navbar",
    leftSidebarOpen: true,
    rightSidebarOpen: true,
    sidebarSide: "left",
    statusPosition: "right",
    focusPageId: null,
  };
}

function seedState(): FactoryState {
  const now = new Date().toISOString();
  const welcomeId = randomUUID();
  const specsId = randomUUID();
  return {
    version: 1,
    settings: { ...defaultSettings(), focusPageId: welcomeId },
    pages: [
      {
        id: welcomeId,
        title: "Welcome to the Empty Factory",
        kind: "page",
        parentId: null,
        order: 0,
        content: `# Empty Software Factory

This factory is empty on purpose. Specialize it in three steps:

1. **Initialize** — the agent's sandbox lives in \`sandbox/\`. Drop a codebase there or let the agent create one.
2. **Configure** — open the Core 4 settings (\`,\`) to choose a model, thinking level, prompts, harness slices and compaction limits. Add background jobs in the Cron Manager (\`R\`).
3. **Specialize** — give the factory its single domain purpose in the settings, or just tell the agent in the right panel.

## Hotkeys

| Key | Action |
| --- | --- |
| \`R\` | Cron Prompts manager |
| \`,\` | Core 4 settings |
| \`[\` / \`]\` | Toggle left / right sidebar |
| \`T\` | Cycle theme |
| \`C\` | Cycle context bar mode |
| \`/\` | Focus the agent prompt |
| \`N\` | New page |
| \`E\` | Edit focused page |
| \`?\` | Show hotkeys |
`,
        createdAt: now,
        updatedAt: now,
        updatedBy: "human",
      },
      {
        id: specsId,
        title: "Specs",
        kind: "folder",
        parentId: null,
        order: 1,
        content: "",
        createdAt: now,
        updatedAt: now,
        updatedBy: "human",
      },
    ],
    crons: [],
    context: { inputTokens: 0, outputTokens: 0, totalOutputTokens: 0, compactions: 0, lastCompactionAt: null },
    feed: [],
  };
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Could not read ${file}: ${(err as Error).message}`);
  }
}

function writeJsonAtomic(file: string, value: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

type Listener = (event: string, payload: unknown) => void;

class Store {
  state: FactoryState;
  conversation: Anthropic.Beta.BetaMessageParam[];
  private listeners = new Set<Listener>();
  private saveTimer: NodeJS.Timeout | null = null;

  constructor() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(SANDBOX_DIR, { recursive: true });
    const loaded = readJson<FactoryState>(STATE_FILE);
    this.state = loaded ?? seedState();
    // Forward-fill settings added in later versions. State saved before providers existed
    // holds an Anthropic model id, so it moves to the default provider and its default model.
    if (loaded && !loaded.settings.provider) {
      const d = defaultSettings();
      loaded.settings.provider = d.provider;
      loaded.settings.model = d.model;
    }
    this.state.settings = { ...defaultSettings(), ...this.state.settings };
    this.state.settings.harnesses = { ...defaultSettings().harnesses, ...this.state.settings.harnesses };
    this.conversation = readJson<Anthropic.Beta.BetaMessageParam[]>(CONVO_FILE) ?? [];
    if (!loaded) this.flush();
  }

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event: string, payload: unknown) {
    for (const fn of this.listeners) fn(event, payload);
  }

  /** Persist soon and broadcast the changed slice. */
  changed(slice: "settings" | "pages" | "crons" | "context") {
    this.emit(slice, this.state[slice]);
    this.scheduleSave();
  }

  addFeed(kind: FeedEntry["kind"], text: string, meta?: Record<string, unknown>): FeedEntry {
    const entry: FeedEntry = { id: randomUUID(), at: new Date().toISOString(), kind, text, meta };
    this.state.feed.push(entry);
    if (this.state.feed.length > FEED_LIMIT) this.state.feed.splice(0, this.state.feed.length - FEED_LIMIT);
    this.emit("feed", entry);
    this.scheduleSave();
    return entry;
  }

  saveConversation() {
    writeJsonAtomic(CONVO_FILE, this.conversation);
  }

  resetConversation() {
    this.conversation = [];
    this.state.feed = [];
    this.state.context = { ...this.state.context, inputTokens: 0, outputTokens: 0 };
    this.saveConversation();
    this.emit("feed:reset", null);
    this.changed("context");
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 250);
  }

  flush() {
    writeJsonAtomic(STATE_FILE, this.state);
  }
}

export const store = new Store();
