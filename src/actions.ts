/**
 * Agentic Access Parity.
 *
 * Every control in the UI is an action in this registry. The browser calls
 * actions through POST /api/actions/:name and the durable agent calls the very
 * same handlers as tools. There is no second code path for humans.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { store, SANDBOX_DIR, DEFAULT_SYSTEM_PROMPT } from "./store.js";
import { PROVIDERS, PROVIDER_IDS, hasKey, listModels } from "./providers.js";
import type { HarnessId, Page, Settings } from "./types.js";

export type Actor = "human" | "agent";

export interface ActionDef<S extends z.ZodType = z.ZodType> {
  name: string;
  harness: HarnessId;
  description: string;
  schema: S;
  run: (input: z.infer<S>, actor: Actor) => Promise<unknown> | unknown;
}

export const MODELS = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", tier: "Opus" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2", tier: "Fable" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", tier: "Sonnet" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", tier: "Haiku" },
] as const;

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const THEMES = ["tsf-dark", "midnight", "high-contrast", "light"] as const;
export const HARNESSES = ["factory", "page", "coding", "image", "controls", "cron"] as const;

/** Hooks the agent module registers, so actions can reach it without a circular import. */
export const agentHooks = {
  requestReset: (_actor: Actor): string => "agent not ready",
  status: (): unknown => null,
};

function define<S extends z.ZodType>(def: ActionDef<S>): ActionDef<S> {
  return def;
}

const none = z.object({});

// ---------- helpers ----------

function findPage(id: string): Page {
  const page = store.state.pages.find((p) => p.id === id);
  if (!page) throw new Error(`No page with id ${id}`);
  return page;
}

function descendants(id: string): Set<string> {
  const out = new Set<string>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of store.state.pages) {
      if (p.parentId && out.has(p.parentId) && !out.has(p.id)) {
        out.add(p.id);
        grew = true;
      }
    }
  }
  return out;
}

function pageTree(parentId: string | null = null, depth = 0): string {
  return store.state.pages
    .filter((p) => p.parentId === parentId)
    .sort((a, b) => a.order - b.order)
    .map((p) => {
      const line = `${"  ".repeat(depth)}- ${p.kind === "folder" ? "[folder] " : ""}${p.title} (id: ${p.id})`;
      return p.kind === "folder" ? [line, pageTree(p.id, depth + 1)].filter(Boolean).join("\n") : line;
    })
    .join("\n");
}

function nextOrder(parentId: string | null) {
  const siblings = store.state.pages.filter((p) => p.parentId === parentId);
  return siblings.length ? Math.max(...siblings.map((p) => p.order)) + 1 : 0;
}

function checkParent(parentId: string | null | undefined) {
  if (!parentId) return null;
  const parent = findPage(parentId);
  if (parent.kind !== "folder") throw new Error(`Parent ${parentId} is a page, not a folder`);
  return parentId;
}

/** Resolve a model-supplied path inside the sandbox; reject anything that escapes it. */
export function sandboxPath(p: string): string {
  const target = path.resolve(SANDBOX_DIR, p);
  const rel = path.relative(SANDBOX_DIR, target);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`Path escapes the sandbox: ${p}`);
  }
  // Follow symlinks for the deepest existing ancestor and re-check.
  let probe = target;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const real = fs.realpathSync(probe);
  const realRoot = fs.realpathSync(SANDBOX_DIR);
  const realRel = path.relative(realRoot, real);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) throw new Error(`Path escapes the sandbox via a link: ${p}`);
  return target;
}

function pickShell(): { cmd: string; args: (c: string) => string[]; label: string } {
  if (process.env.FACTORY_SHELL) {
    const s = process.env.FACTORY_SHELL;
    return { cmd: s, args: (c) => (/powershell|pwsh/i.test(s) ? ["-NoProfile", "-Command", c] : ["-c", c]), label: s };
  }
  if (process.platform === "win32") {
    const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
    if (fs.existsSync(gitBash)) return { cmd: gitBash, args: (c) => ["-c", c], label: "Git Bash" };
    return { cmd: "powershell.exe", args: (c) => ["-NoProfile", "-Command", c], label: "PowerShell" };
  }
  return { cmd: "/bin/bash", args: (c) => ["-c", c], label: "bash" };
}
export const SHELL = pickShell();

const MAX_OUTPUT = 30_000;
function clip(s: string) {
  return s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n…[truncated ${s.length - MAX_OUTPUT} chars]` : s;
}

function runShell(command: string, timeoutSec: number): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(SHELL.cmd, SHELL.args(command), { cwd: SANDBOX_DIR, env: process.env, windowsHide: true });
    let out = "";
    const onData = (d: Buffer) => {
      out += d.toString();
      if (out.length > MAX_OUTPUT * 2) out = out.slice(-MAX_OUTPUT * 2);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(() => {
      child.kill();
      out += `\n[killed after ${timeoutSec}s timeout]`;
    }, timeoutSec * 1000);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve(`[shell failed to start: ${err.message}]`);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(clip(`${out}\n[exit code ${code}]`.trim()));
    });
  });
}

function listDir(dir: string, depth: number, prefix = ""): string[] {
  if (depth < 0) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.name !== "node_modules" && e.name !== ".git");
  const out: string[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    out.push(`${prefix}${e.name}${e.isDirectory() ? "/" : ""}`);
    if (e.isDirectory()) out.push(...listDir(path.join(dir, e.name), depth - 1, prefix + "  "));
    if (out.length > 2000) break;
  }
  return out;
}

function patchSettings(patch: Partial<Settings>) {
  Object.assign(store.state.settings, patch);
  store.changed("settings");
  return store.state.settings;
}

function nextRun(everyMinutes: number, from = Date.now()) {
  return new Date(from + everyMinutes * 60_000).toISOString();
}

// ---------- registry ----------

const actionList = [
  // ===== Factory harness: system primitives, navigation, status bar =====
  define({
    name: "get_factory_state",
    harness: "factory",
    description:
      "Return the factory's current settings (model, effort, prompts, enabled harnesses, disabled tools, compaction limits, theme, layout), agent status, context usage and the page tree. Call this to introspect your own operating parameters.",
    schema: none,
    run: () => ({
      settings: store.state.settings,
      context: store.state.context,
      agent: agentHooks.status(),
      shell: SHELL.label,
      pageTree: pageTree() || "(no pages)",
      crons: store.state.crons.map(({ id, name, everyMinutes, enabled }) => ({ id, name, everyMinutes, enabled })),
    }),
  }),
  define({
    name: "focus_page",
    harness: "factory",
    description: "Show a page in the center focus panel, or clear the focus panel by passing null.",
    schema: z.object({ pageId: z.string().nullable() }),
    run: ({ pageId }) => {
      if (pageId) findPage(pageId);
      patchSettings({ focusPageId: pageId });
      return { focusPageId: pageId };
    },
  }),
  define({
    name: "set_theme",
    harness: "factory",
    description: "Switch the workspace visual theme.",
    schema: z.object({ theme: z.enum(THEMES) }),
    run: ({ theme }) => patchSettings({ theme }) && { theme },
  }),
  define({
    name: "set_layout",
    harness: "factory",
    description:
      "Reconfigure the workspace layout. Any field left out is unchanged. contextBarMode: navbar | footer | hidden. sidebarSide: which side the page tree sits on. statusPosition: where the agent status indicator sits in the navbar.",
    schema: z.object({
      leftSidebarOpen: z.boolean().optional(),
      rightSidebarOpen: z.boolean().optional(),
      contextBarMode: z.enum(["navbar", "footer", "hidden"]).optional(),
      sidebarSide: z.enum(["left", "right"]).optional(),
      statusPosition: z.enum(["left", "center", "right"]).optional(),
    }),
    run: (patch) => {
      const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      patchSettings(clean);
      return clean;
    },
  }),
  define({
    name: "set_harness_enabled",
    harness: "factory",
    description:
      "Enable or disable a whole harness slice (page, coding, image, controls, cron). Disabling unused slices narrows your tool list. The factory harness itself cannot be disabled. Takes effect on your next model request.",
    schema: z.object({ harness: z.enum(HARNESSES), enabled: z.boolean() }),
    run: ({ harness, enabled }) => {
      if (harness === "factory" && !enabled) throw new Error("The factory harness is the base layer and cannot be disabled");
      store.state.settings.harnesses[harness] = enabled;
      store.changed("settings");
      return { harnesses: store.state.settings.harnesses };
    },
  }),
  define({
    name: "set_tool_enabled",
    harness: "factory",
    description: "Enable or disable a single tool by name. Factory harness tools cannot be disabled. Takes effect on your next model request.",
    schema: z.object({ tool: z.string(), enabled: z.boolean() }),
    run: ({ tool, enabled }) => {
      const def = ACTIONS.get(tool);
      if (!def) throw new Error(`Unknown tool ${tool}`);
      if (def.harness === "factory" && !enabled) throw new Error("Factory harness tools cannot be disabled");
      const set = new Set(store.state.settings.disabledTools);
      if (enabled) set.delete(tool);
      else set.add(tool);
      store.state.settings.disabledTools = [...set];
      store.changed("settings");
      return { disabledTools: store.state.settings.disabledTools };
    },
  }),
  define({
    name: "reset_conversation",
    harness: "factory",
    description:
      "Clear the agent conversation and start fresh (pages, settings and crons are kept). If the agent is mid-task the reset happens when the current turn ends.",
    schema: none,
    run: (_input, actor) => ({ result: agentHooks.requestReset(actor) }),
  }),

  // ===== Factory Controls harness: Core 4 overrides & execution boundaries =====
  define({
    name: "set_model",
    harness: "controls",
    description: `Switch the model provider and/or model for subsequent requests. Providers: ${PROVIDER_IDS.join(", ")}. Anthropic models: ${MODELS.map((m) => m.id).join(", ")}. For openrouter and venice, call list_models to see valid ids. Changing provider without a model selects that provider's default model. Reset the conversation after switching providers if requests start failing on old history.`,
    schema: z.object({
      provider: z.enum(PROVIDER_IDS as [string, ...string[]]).optional(),
      model: z.string().min(1).max(200).optional(),
    }),
    run: async ({ provider, model }) => {
      const p = (provider ?? store.state.settings.provider) as (typeof PROVIDER_IDS)[number];
      const switching = !model?.trim() && provider !== undefined && provider !== store.state.settings.provider;
      let m = model?.trim() || (switching ? PROVIDERS[p].defaultModel : store.state.settings.model);
      if (p === "anthropic") {
        if (!MODELS.some((x) => x.id === m)) throw new Error(`Unknown Anthropic model ${m}. Options: ${MODELS.map((x) => x.id).join(", ")}`);
      } else {
        // Validate against the live catalog when it is reachable; offline, trust the caller.
        const catalog = await listModels(p).catch(() => null);
        // Switching providers without naming a model: fall back to one that exists (e.g. any installed Ollama model).
        if (switching && catalog?.length && !catalog.some((x) => x.id === m)) m = catalog[0].id;
        if (switching && p === "ollama" && catalog && !catalog.length) {
          throw new Error("Ollama has no installed models with tool support. Pull one first, e.g. `ollama pull qwen3:8b`.");
        }
        if (catalog && !catalog.some((x) => x.id === m)) {
          throw new Error(`${PROVIDERS[p].label} has no tool-capable model "${m}". Call list_models to see the options.`);
        }
      }
      patchSettings({ provider: p, model: m });
      return { provider: p, model: m, apiKeyConfigured: hasKey(p) };
    },
  }),
  define({
    name: "list_models",
    harness: "controls",
    description:
      "List the tool-capable models of a provider (openrouter, venice, or the locally installed ollama models; anthropic returns the built-in list), with context length, max output and supported reasoning efforts. Optional query filters by substring.",
    schema: z.object({ provider: z.enum(PROVIDER_IDS as [string, ...string[]]).optional(), query: z.string().optional() }),
    run: async ({ provider, query }) => {
      const p = (provider ?? store.state.settings.provider) as (typeof PROVIDER_IDS)[number];
      const all =
        p === "anthropic"
          ? MODELS.map((m) => ({ id: m.id, label: m.label, contextLength: null, maxOutput: null, efforts: [...EFFORTS] as string[] }))
          : await listModels(p);
      const q = query?.trim().toLowerCase();
      const models = q ? all.filter((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q)) : all;
      return { provider: p, apiKeyConfigured: hasKey(p), count: models.length, models };
    },
  }),
  define({
    name: "set_thinking_level",
    harness: "controls",
    description:
      "Set reasoning effort for subsequent requests: low, medium, high, xhigh or max. Escalate to max when you hit a hard algorithmic or architectural blocker; drop back afterwards to save time and tokens.",
    schema: z.object({ effort: z.enum(EFFORTS), showThinking: z.boolean().optional() }),
    run: ({ effort, showThinking }) => {
      patchSettings(showThinking === undefined ? { effort } : { effort, showThinking });
      return { effort, showThinking: store.state.settings.showThinking };
    },
  }),
  define({
    name: "set_prompts",
    harness: "controls",
    description:
      "Edit the prompt pipeline. systemPrompt replaces the base persona (pass \"default\" to restore it). extensionPrompt is appended to the system prompt for feature additions. customPrompt is appended to each human message while customPromptEnabled is true. domainPurpose is the factory's single specialization. Fields left out are unchanged.",
    schema: z.object({
      systemPrompt: z.string().optional(),
      extensionPrompt: z.string().optional(),
      customPrompt: z.string().optional(),
      customPromptEnabled: z.boolean().optional(),
      domainPurpose: z.string().optional(),
    }),
    run: (patch) => {
      const clean: Partial<Settings> = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      if (clean.systemPrompt === "default") clean.systemPrompt = DEFAULT_SYSTEM_PROMPT;
      patchSettings(clean);
      return { updated: Object.keys(clean) };
    },
  }),
  define({
    name: "set_compaction",
    harness: "controls",
    description:
      "Configure context compaction. autoCompaction toggles background compaction at autoCompactionThreshold tokens (default 200000). forcedCompactionThreshold (default 500000) is the hard limit that always applies, even with auto compaction off.",
    schema: z.object({
      autoCompaction: z.boolean().optional(),
      autoCompactionThreshold: z.number().int().min(50_000).max(900_000).optional(),
      forcedCompactionThreshold: z.number().int().min(50_000).max(900_000).optional(),
    }),
    run: (patch) => {
      const s = store.state.settings;
      const next = { ...s, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
      if (next.autoCompactionThreshold > next.forcedCompactionThreshold) {
        throw new Error("autoCompactionThreshold must not exceed forcedCompactionThreshold");
      }
      patchSettings({
        autoCompaction: next.autoCompaction,
        autoCompactionThreshold: next.autoCompactionThreshold,
        forcedCompactionThreshold: next.forcedCompactionThreshold,
      });
      return { autoCompaction: next.autoCompaction, auto: next.autoCompactionThreshold, forced: next.forcedCompactionThreshold };
    },
  }),
  define({
    name: "set_execution_limits",
    harness: "controls",
    description:
      "Enforce execution boundaries: bashTimeoutSeconds caps each shell command (5-1800), maxTurnIterations caps model round-trips per task (1-500).",
    schema: z.object({
      bashTimeoutSeconds: z.number().int().min(5).max(1800).optional(),
      maxTurnIterations: z.number().int().min(1).max(500).optional(),
    }),
    run: (patch) => {
      const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      patchSettings(clean);
      return clean;
    },
  }),

  // ===== Page harness: the left-sidebar tree =====
  define({
    name: "list_pages",
    harness: "page",
    description: "List the page tree (pages and folders with their ids).",
    schema: none,
    run: () => pageTree() || "(no pages)",
  }),
  define({
    name: "read_page",
    harness: "page",
    description: "Read a page's markdown content.",
    schema: z.object({ pageId: z.string() }),
    run: ({ pageId }) => {
      const p = findPage(pageId);
      return { id: p.id, title: p.title, kind: p.kind, parentId: p.parentId, updatedAt: p.updatedAt, content: p.content };
    },
  }),
  define({
    name: "create_page",
    harness: "page",
    description: "Create a markdown page or a folder in the page tree. parentId must be a folder id or omitted for the root.",
    schema: z.object({
      title: z.string().min(1),
      kind: z.enum(["page", "folder"]).default("page"),
      parentId: z.string().nullable().optional(),
      content: z.string().optional(),
      focus: z.boolean().optional().describe("Also show it in the focus panel"),
    }),
    run: ({ title, kind, parentId, content, focus }, actor) => {
      const parent = checkParent(parentId);
      const now = new Date().toISOString();
      const page: Page = {
        id: randomUUID(),
        title,
        kind,
        parentId: parent,
        order: nextOrder(parent),
        content: kind === "page" ? (content ?? "") : "",
        createdAt: now,
        updatedAt: now,
        updatedBy: actor,
      };
      store.state.pages.push(page);
      store.changed("pages");
      if (focus && kind === "page") patchSettings({ focusPageId: page.id });
      return { id: page.id, title, kind };
    },
  }),
  define({
    name: "update_page",
    harness: "page",
    description:
      "Edit a page. Either replace the whole content, append to it, or do an exact find/replace (oldText must occur exactly once). Can also rename.",
    schema: z.object({
      pageId: z.string(),
      title: z.string().min(1).optional(),
      content: z.string().optional(),
      append: z.string().optional(),
      oldText: z.string().optional(),
      newText: z.string().optional(),
    }),
    run: ({ pageId, title, content, append, oldText, newText }, actor) => {
      const p = findPage(pageId);
      if (title) p.title = title;
      if (content !== undefined) p.content = content;
      if (append !== undefined) p.content = p.content ? `${p.content.replace(/\s*$/, "")}\n\n${append}` : append;
      if (oldText !== undefined) {
        const count = p.content.split(oldText).length - 1;
        if (count !== 1) throw new Error(`oldText must occur exactly once (found ${count})`);
        p.content = p.content.replace(oldText, () => newText ?? "");
      }
      p.updatedAt = new Date().toISOString();
      p.updatedBy = actor;
      store.changed("pages");
      return { id: p.id, title: p.title, length: p.content.length };
    },
  }),
  define({
    name: "move_page",
    harness: "page",
    description: "Move a page or folder to a new parent folder (null for root) and/or position (0-based index among siblings).",
    schema: z.object({ pageId: z.string(), parentId: z.string().nullable().optional(), index: z.number().int().min(0).optional() }),
    run: ({ pageId, parentId, index }) => {
      const p = findPage(pageId);
      if (parentId !== undefined) {
        const parent = checkParent(parentId);
        if (parent && descendants(p.id).has(parent)) throw new Error("Cannot move a folder into itself");
        p.parentId = parent;
      }
      const siblings = store.state.pages.filter((s) => s.parentId === p.parentId && s.id !== p.id).sort((a, b) => a.order - b.order);
      siblings.splice(Math.min(index ?? siblings.length, siblings.length), 0, p);
      siblings.forEach((s, i) => (s.order = i));
      store.changed("pages");
      return { id: p.id, parentId: p.parentId, index: p.order };
    },
  }),
  define({
    name: "delete_page",
    harness: "page",
    description: "Delete a page, or a folder together with everything inside it.",
    schema: z.object({ pageId: z.string() }),
    run: ({ pageId }) => {
      findPage(pageId);
      const doomed = descendants(pageId);
      store.state.pages = store.state.pages.filter((p) => !doomed.has(p.id));
      store.changed("pages");
      if (store.state.settings.focusPageId && doomed.has(store.state.settings.focusPageId)) patchSettings({ focusPageId: null });
      return { deleted: doomed.size };
    },
  }),

  // ===== Coding harness: sandboxed file system & shell =====
  define({
    name: "list_files",
    harness: "coding",
    description: "List files under a sandbox directory (default: sandbox root).",
    schema: z.object({ path: z.string().default("."), depth: z.number().int().min(0).max(8).default(2) }),
    run: ({ path: p, depth }) => {
      const dir = sandboxPath(p);
      return listDir(dir, depth).join("\n") || "(empty)";
    },
  }),
  define({
    name: "read_file",
    harness: "coding",
    description: "Read a text file in the sandbox. Optional 1-based line range.",
    schema: z.object({ path: z.string(), startLine: z.number().int().min(1).optional(), endLine: z.number().int().min(1).optional() }),
    run: ({ path: p, startLine, endLine }) => {
      const text = fs.readFileSync(sandboxPath(p), "utf8");
      if (!startLine && !endLine) return clip(text);
      const lines = text.split("\n");
      const from = (startLine ?? 1) - 1;
      return clip(lines.slice(from, endLine ?? lines.length).map((l, i) => `${from + i + 1}\t${l}`).join("\n"));
    },
  }),
  define({
    name: "write_file",
    harness: "coding",
    description: "Create or overwrite a file in the sandbox (parent directories are created).",
    schema: z.object({ path: z.string(), content: z.string() }),
    run: ({ path: p, content }) => {
      const target = sandboxPath(p);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
      return { written: path.relative(SANDBOX_DIR, target), bytes: Buffer.byteLength(content) };
    },
  }),
  define({
    name: "edit_file",
    harness: "coding",
    description: "Replace an exact string in a sandbox file. oldText must occur exactly once unless replaceAll is true.",
    schema: z.object({ path: z.string(), oldText: z.string().min(1), newText: z.string(), replaceAll: z.boolean().optional() }),
    run: ({ path: p, oldText, newText, replaceAll }) => {
      const target = sandboxPath(p);
      const text = fs.readFileSync(target, "utf8");
      const count = text.split(oldText).length - 1;
      if (count === 0) throw new Error("oldText not found");
      if (count > 1 && !replaceAll) throw new Error(`oldText occurs ${count} times; add context or set replaceAll`);
      fs.writeFileSync(target, replaceAll ? text.split(oldText).join(newText) : text.replace(oldText, () => newText));
      return { edited: path.relative(SANDBOX_DIR, target), replacements: replaceAll ? count : 1 };
    },
  }),
  define({
    name: "bash",
    harness: "coding",
    description: `Run a shell command with the sandbox directory as working directory (${SHELL.label}). Output is truncated to 30000 characters; commands are killed after the configured timeout.`,
    schema: z.object({ command: z.string().min(1) }),
    run: ({ command }) => runShell(command, store.state.settings.bashTimeoutSeconds),
  }),

  // ===== Image Generation harness =====
  define({
    name: "generate_image",
    harness: "image",
    description:
      "Create a visual asset by authoring SVG markup. It is saved to sandbox/assets/<name>.svg and served at /assets/<name>.svg; optionally embed it at the end of a page. Use it for diagrams, icons, mockups and generative UI art.",
    schema: z.object({
      name: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,63}$/i, "letters, digits, - and _ only"),
      svg: z.string().min(1),
      embedInPageId: z.string().optional(),
      alt: z.string().optional(),
    }),
    run: ({ name, svg, embedInPageId, alt }, actor) => {
      const trimmed = svg.trim();
      if (!/^(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(trimmed)) throw new Error("svg must be a single <svg> document");
      if (/<script|\son\w+\s*=|javascript:/i.test(trimmed)) throw new Error("svg must not contain scripts or event handlers");
      const target = sandboxPath(path.join("assets", `${name}.svg`));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, trimmed);
      const url = `/assets/${name}.svg?v=${Date.now()}`;
      if (embedInPageId) {
        const p = findPage(embedInPageId);
        p.content = `${p.content.replace(/\s*$/, "")}\n\n![${alt ?? name}](${url})\n`;
        p.updatedAt = new Date().toISOString();
        p.updatedBy = actor;
        store.changed("pages");
      }
      return { url, file: `assets/${name}.svg` };
    },
  }),
  define({
    name: "list_images",
    harness: "image",
    description: "List generated image assets.",
    schema: none,
    run: () => {
      const dir = path.join(SANDBOX_DIR, "assets");
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir).filter((f) => f.endsWith(".svg")).map((f) => `/assets/${f}`);
    },
  }),

  // ===== Cron Prompts =====
  define({
    name: "list_crons",
    harness: "cron",
    description: "List scheduled cron prompts.",
    schema: none,
    run: () => store.state.crons,
  }),
  define({
    name: "create_cron",
    harness: "cron",
    description: "Schedule a background prompt that the agent runs every N minutes (1 = every minute, 60 = hourly, 1440 = daily).",
    schema: z.object({
      name: z.string().min(1),
      everyMinutes: z.number().int().min(1).max(10_080),
      prompt: z.string().min(1),
      enabled: z.boolean().default(true),
    }),
    run: ({ name, everyMinutes, prompt, enabled }) => {
      const job = { id: randomUUID(), name, everyMinutes, prompt, enabled, lastRunAt: null, nextRunAt: enabled ? nextRun(everyMinutes) : null, runCount: 0 };
      store.state.crons.push(job);
      store.changed("crons");
      return job;
    },
  }),
  define({
    name: "update_cron",
    harness: "cron",
    description: "Change a cron prompt's name, schedule, prompt text or enabled flag.",
    schema: z.object({
      cronId: z.string(),
      name: z.string().min(1).optional(),
      everyMinutes: z.number().int().min(1).max(10_080).optional(),
      prompt: z.string().min(1).optional(),
      enabled: z.boolean().optional(),
    }),
    run: ({ cronId, ...patch }) => {
      const job = store.state.crons.find((c) => c.id === cronId);
      if (!job) throw new Error(`No cron with id ${cronId}`);
      Object.assign(job, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
      job.nextRunAt = job.enabled ? nextRun(job.everyMinutes) : null;
      store.changed("crons");
      return job;
    },
  }),
  define({
    name: "delete_cron",
    harness: "cron",
    description: "Delete a cron prompt.",
    schema: z.object({ cronId: z.string() }),
    run: ({ cronId }) => {
      const before = store.state.crons.length;
      store.state.crons = store.state.crons.filter((c) => c.id !== cronId);
      if (store.state.crons.length === before) throw new Error(`No cron with id ${cronId}`);
      store.changed("crons");
      return { deleted: cronId };
    },
  }),
  define({
    name: "run_cron_now",
    harness: "cron",
    description: "Queue a cron prompt to run immediately (it also keeps its normal schedule).",
    schema: z.object({ cronId: z.string() }),
    run: ({ cronId }) => {
      const job = store.state.crons.find((c) => c.id === cronId);
      if (!job) throw new Error(`No cron with id ${cronId}`);
      job.nextRunAt = new Date().toISOString();
      store.changed("crons");
      return { queued: job.name };
    },
  }),
];

export const ACTIONS = new Map<string, ActionDef>(actionList.map((a) => [a.name, a as unknown as ActionDef]));

export async function runAction(name: string, rawInput: unknown, actor: Actor): Promise<unknown> {
  const def = ACTIONS.get(name);
  if (!def) throw new Error(`Unknown action ${name}`);
  const parsed = def.schema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw new Error(`Invalid input for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
  }
  return def.run(parsed.data, actor);
}

/** JSON schema of every action, for the tool registry inspector and the agent's tool list. */
export function actionSchema(def: ActionDef) {
  const schema = z.toJSONSchema(def.schema, { io: "input" }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}
