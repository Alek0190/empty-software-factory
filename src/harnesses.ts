/**
 * Harness slices: stackable capability layers. Each slice contributes an
 * instruction fragment to the system prompt and owns a set of actions (tools).
 */
import type { HarnessId } from "./types.js";

export interface HarnessDef {
  id: HarnessId;
  label: string;
  summary: string;
  instructions: string;
  locked?: boolean;
}

export const HARNESS_DEFS: HarnessDef[] = [
  {
    id: "factory",
    label: "Factory Harness",
    summary: "Base layer: system control primitives, navigation, status bar, tool registry.",
    locked: true,
    instructions:
      "Factory: use get_factory_state to introspect your settings. You can focus pages, change theme and layout, and narrow your own tool list with set_harness_enabled / set_tool_enabled when a task does not need a capability.",
  },
  {
    id: "page",
    label: "Page Harness",
    summary: "Create, nest, read, edit, move and delete markdown pages and folders.",
    instructions:
      "Pages: the left sidebar tree is shared with the human. Record plans, specs, findings and deliverables as markdown pages, nested in folders. Prefer update_page with oldText/newText or append over rewriting whole pages.",
  },
  {
    id: "coding",
    label: "Coding Harness",
    summary: "Sandboxed read / write / edit file tools and shell execution.",
    instructions:
      "Coding: all file paths are relative to the sandbox directory, which is also the shell's working directory. Read before you edit; verify changes by running the code or tests.",
  },
  {
    id: "image",
    label: "Image Generation Harness",
    summary: "Author SVG visual assets and embed them in pages.",
    instructions:
      "Images: generate_image takes SVG you write yourself. Keep SVGs self-contained (no scripts, no external references) and embed them in pages when they illustrate a deliverable.",
  },
  {
    id: "controls",
    label: "Factory Controls Harness",
    summary: "Override Core 4 configuration: model, thinking level, prompts, compaction, execution limits.",
    instructions:
      "Controls: you may change your own model, thinking level (set_thinking_level), prompts, compaction and execution limits. Raise effort to max for hard blockers and lower it again afterwards. Changes apply to your next request.",
  },
  {
    id: "cron",
    label: "Cron Prompts",
    summary: "Schedule recurring background prompts for the agent.",
    instructions:
      "Cron: you can schedule recurring prompts for yourself. Keep cron prompts specific and self-contained, since each run reads only that prompt plus the conversation so far.",
  },
];
