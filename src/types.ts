export type ProviderId = "anthropic" | "openrouter" | "venice" | "ollama";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type HarnessId = "factory" | "page" | "coding" | "image" | "controls" | "cron";
export type ThemeId = "tsf-dark" | "midnight" | "high-contrast" | "light";
export type ContextBarMode = "navbar" | "footer" | "hidden";
export type AgentStatus = "idle" | "thinking" | "executing" | "compacting" | "error";

export interface Page {
  id: string;
  title: string;
  kind: "page" | "folder";
  parentId: string | null;
  order: number;
  content: string; // markdown (pages) or empty (folders)
  createdAt: string;
  updatedAt: string;
  updatedBy: "human" | "agent";
}

export interface CronJob {
  id: string;
  name: string;
  everyMinutes: number;
  prompt: string;
  enabled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  runCount: number;
}

export interface Settings {
  // Core 4 — model & thinking
  provider: ProviderId;
  model: string; // a model id in the selected provider's catalog
  effort: Effort;
  showThinking: boolean;
  // Core 4 — prompt pipeline
  systemPrompt: string;
  customPrompt: string; // appended to every human message on demand
  customPromptEnabled: boolean;
  extensionPrompt: string; // appended to the system prompt (feature additions)
  domainPurpose: string; // set during specialization
  // Core 4 — tool registry
  harnesses: Record<HarnessId, boolean>;
  disabledTools: string[];
  // Core 4 — context & compaction
  autoCompaction: boolean;
  autoCompactionThreshold: number;
  forcedCompactionThreshold: number;
  // Execution boundaries (Factory Controls harness)
  bashTimeoutSeconds: number;
  maxTurnIterations: number;
  // Liquid UX
  theme: ThemeId;
  contextBarMode: ContextBarMode;
  leftSidebarOpen: boolean;
  rightSidebarOpen: boolean;
  sidebarSide: "left" | "right"; // which side the page tree lives on
  statusPosition: "left" | "center" | "right"; // status indicator placement in navbar
  focusPageId: string | null;
}

export interface ContextStats {
  inputTokens: number; // tokens the model saw on the last request (incl. cache)
  outputTokens: number;
  totalOutputTokens: number;
  compactions: number;
  lastCompactionAt: string | null;
}

export interface FeedEntry {
  id: string;
  at: string;
  kind: "user" | "assistant" | "thinking" | "tool_call" | "tool_result" | "system" | "error" | "compaction";
  text: string;
  meta?: Record<string, unknown>;
}

export interface FactoryState {
  version: 1;
  settings: Settings;
  pages: Page[];
  crons: CronJob[];
  context: ContextStats;
  feed: FeedEntry[];
}
