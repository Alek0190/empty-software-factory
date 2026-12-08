# Empty Software Factory (ESF) — Technical Architecture & Component Reference

The **Empty Software Factory (ESF)** is a pre-configured, rapidly deployable software template engineered to serve as the foundational starting point for building single-purpose autonomous AI systems. Designed under the principles of **agentic engineering**, the template prioritizes rapid deployment, high execution velocity, and immediate shipping over over-engineered multi-agent architectures.

Rather than locking developers into traditional **in-the-loop** prompting—where the human sits at the terminal as the primary execution bottleneck—the Empty Factory establishes a **near-loop supervision model**. A proactive, durable AI agent operates inside a sandboxed environment around the clock, carrying out background tasks, generating code, and maintaining state, while the human developer steps in periodically to review completed deliverables, make strategic decisions, and provide steering feedback.

This README provides a comprehensive reference to the structural components, control systems, harness layers, and user interface architecture that comprise the Empty Software Factory template prior to domain specialization.

---

## 1. System Architecture & Workspace Layout

The Empty Software Factory user interface is organized into a three-panel workspace tailored for high-density information display and real-time collaboration between human developers and durable AI agents.

### Workspace Panel Overview

* **Left Sidebar (Lists & Pages)**: Serves as the primary operational tree. Because every software product fundamentally operates on lists, the empty factory provides a hierarchical page tree capable of nesting documents and folders (such as language guides, task lists, or project specifications) that both the developer and the agent can create, inspect, and modify.
* **Center View (Focus Panel)**: The central workspace where active work targets are rendered. It features a generative UI system displaying markdown documents, compiled code artifacts, and interactive workspace components.
* **Right Sidebar (Durable Agent)**: An always-on, persistent chat and control interface housing the durable agent. Accessible at any time via hotkey or toggle, it provides direct access to the agent's reasoning stream, tool execution logs, and prompt input.

---

## 2. Global Navigation & Context Monitoring

The workspace header and footer elements provide real-time operational status and memory telemetry.

* **Global Navbar**: Located at the top of the workspace, displaying real-time agent status indicators (idle, thinking, executing tool calls) alongside quick-access controls for workspace settings and layout configurations.
* **Context Bar**: A visual telemetry gauge monitoring active token consumption and memory compaction thresholds:
  * **Auto-Compaction Threshold (200K Tokens)**: Automatically triggers background memory compaction when the conversation context reaches 200,000 tokens, summarizing past tool calls and outputs without interrupting execution.
  * **Forced Compaction Threshold (500K Tokens)**: Enforces hard memory compaction to prevent context window overflow during extended autonomous runs.
  * **Display Modes**: The context bar can be toggled between an embedded navbar mode, a dedicated full-width footer mode, or hidden entirely based on user preference.

---

## 3. The "Core 4" Agent Control System

True ownership of an AI agent requires granular control over its underlying operating parameters. The Empty Factory exposes a dedicated settings interface for configuring the **Core 4** control pillars:

| Control Pillar | Operational Responsibility | Configurable Options in Empty Factory |
| :--- | :--- | :--- |
| **Model Selection & Thinking** | Controls the underlying LLM intelligence tier and reasoning depth. | Multi-tier model dropdowns with adjustable reasoning levels (Low, Medium, High / Max Thinking) to balance speed against reasoning rigor. |
| **System & Prompt Pipeline** | Dictates agent persona, operational constraints, and task execution rules. | Integrated editor supporting System Prompts, Custom User Prompts (appended on demand), and Extension Prompts for feature additions. |
| **Tool Registry** | Defines the exact operational boundary of tools the agent can execute. | Quick-view and parameter inspector for all active tools (e.g., file reading, writing, editing, bash execution, page tree controls). |
| **Context & Compaction** | Manages context lifecycle and long-term memory sustainability. | Background compaction toggles, token usage meters, auto-compaction rules (200K), and forced memory pruning limits (500K). |

---

## 4. Agentic Access Parity & Self-Modification

A defining architectural feature of the Empty Software Factory is **Agentic Access Parity**.

### Concept Definition
Every button, menu toggle, visual theme setting, page creation control, or configuration option available to the human user in the graphical UI has an exact matching tool exposed to the agent. There are no asymmetric controls reserved exclusively for human input.

### Agent Self-Modification & Reflection
Because of access parity, the durable agent can introspect and modify its own operating parameters dynamically during execution:
* **Tool Adjustment**: The agent can execute tools to disable unused capability layers (e.g., disabling all file-system coding tools when performing pure text analysis) to streamline tool selection and eliminate unintended side effects.
* **Thinking Level Escalation**: The agent can increase its own reasoning depth to maximum when encountering complex algorithmic or architectural blockers.
* **UI Reconfiguration**: The agent can reorder page trees, unselect focus documents, update navbar element positioning, or switch themes autonomously to optimize its workspace environment.

---

## 5. Extensible Capability Harnesses

The agent inside the Empty Factory is constructed using modular, stackable capability layers known as **harness slices**. Rather than deploying a monolithic system prompt, capabilities are isolated into distinct harnesses that can be enabled, disabled, or combined:

* **Factory Harness**: Base operational harness containing system control primitives, navigation commands, and status bar bindings.
* **Page Harness**: Tools and instructions for creating, nesting, reading, editing, and deleting markdown pages and folder structures within the left sidebar.
* **Coding Harness**: Low-level engineering tools including file system access (`read`, `write`, `edit`) and shell command execution (`bash`).
* **Image Generation Harness**: Capability slice allowing the agent to generate and manipulate visual media and generative UI assets.
* **Factory Controls Harness**: Governance settings allowing the agent or user to override default coding agent configurations and enforce specific execution boundaries.

---

## 6. Background Automation: The Cron Prompts Scheduler

To facilitate true near-loop and background operation, the Empty Factory incorporates a built-in background job engine powered by **Cron Prompts**.

### Key Properties & Workflow
* **Hotkey Access**: Opened instantly from anywhere in the workspace by pressing the `R` key.
* **Job Definition**: Each scheduled automation consists of three core attributes:
  1. **Name**: Descriptive identifier for the background task.
  2. **Schedule**: Recurrence frequency (e.g., every 1 minute, every 15 minutes, hourly, daily).
  3. **Prompt**: The exact directive executed by the agent upon trigger.
* **Autonomous Execution**: Once configured, cron prompts execute continuously inside the durable sandbox environment. The agent performs task loops, generates documents, and updates the workspace around the clock—even if the developer closes the browser window or disconnects.

---

## 7. Liquid DX/UX & Workspace Customization

The Empty Factory treats user interface design as **liquid software**—an adaptable interface that can be restructured instantaneously via hotkeys or natural language directives:

* **Theme Engine**: Instantaneous switching between workspace visual styles, including Default TSF Dark, Midnight Dark, and high-contrast developer themes.
* **Hotkey System**: Full keybinding coverage across all major workflows (e.g., `R` for Cron Manager, hotkey combinations for Core 4 settings, panel toggles).
* **Dynamic Component Placement**: Real-time repositioning of status indicators, context bars, and sidebar alignments driven by user commands or agent adjustments.
* **Animation & Visual Feedback**: State-aware visual cues that signal when the durable agent is actively processing background tasks versus awaiting human review.

---

## 8. Template Specialization Workflow

To transform the generic Empty Software Factory into a specialized problem-solving engine, follow this three-step initialization lifecycle:

1. **Initialize**: Mount the empty factory template alongside your project codebase or drop it into a sandboxed environment.
2. **Configure**: Set the Core 4 parameters (choose appropriate model tiers, set system prompts, register required harness slices, and define cron schedules).
3. **Specialize**: Provide the factory with its single domain purpose (e.g., automated documentation generator, continuous refactoring suite, code review bot). The proactive agent begins operating near the loop immediately.

---

## 9. Running This Implementation

```bash
npm install
cp .env.example .env  # then put your OPENROUTER_API_KEY and/or VENICE_API_KEY in it
npm start             # http://127.0.0.1:4310
```

**Providers.** The agent can run on **OpenRouter** (default), **Venice.ai**, **Anthropic**, or local models through **Ollama**. Pick one under Core 4 → Model & Thinking (`,`). Keys come from the environment, and `npm start` / `npm run dev` load `.env` automatically:

| Provider | Key variable | Model ids |
| :--- | :--- | :--- |
| OpenRouter | `OPENROUTER_API_KEY` | e.g. `anthropic/claude-sonnet-5.5` (live, searchable list in the settings) |
| Venice.ai | `VENICE_API_KEY` | e.g. `claude-sonnet-5-5` (live, searchable list in the settings) |
| Anthropic | `ANTHROPIC_API_KEY` (or `ant auth login`) | `claude-opus-5-5`, `claude-sonnet-5-5`, … |
| Ollama (local) | none — optional `OLLAMA_BASE_URL` (default `http://127.0.0.1:11434`), `OLLAMA_NUM_CTX` (default 32768) | any installed model with tool support, e.g. `qwen3:8b` (`ollama pull qwen3:8b`) |

OpenRouter and Venice go through their OpenAI-compatible Chat Completions APIs, and only models that support tool calling are listed. Thinking level maps to the model's nearest supported reasoning effort. They have no server-side compaction, so the factory compacts on the client by asking the same model to summarize the history once the threshold is reached. Ollama is driven through its native `/api/chat` so the factory can set the context window (`num_ctx`); only installed models that report tool support are listed, and compaction triggers at the lower of your threshold and 75% of that window. The system prompt plus tool definitions alone take several thousand tokens, so keep `OLLAMA_NUM_CTX` at 16K or more. Reset the conversation after switching providers if old history causes request errors.

| Command | Purpose |
| :--- | :--- |
| `npm start` / `npm run dev` | Run the factory (dev = auto-restart on change) |
| `npm test` | Action-registry tests (pages, sandbox confinement, crons, guards) |
| `npm run typecheck` | TypeScript check |

**Environment:** `OPENROUTER_API_KEY`, `VENICE_API_KEY`, `ANTHROPIC_API_KEY`, `OLLAMA_BASE_URL`, `OLLAMA_NUM_CTX`, `PORT` (4310), `FACTORY_HOST` (127.0.0.1), `FACTORY_DATA_DIR` (`data/`), `FACTORY_SANDBOX_DIR` (`sandbox/`), `FACTORY_SHELL` (default Git Bash on Windows, else `/bin/bash`).

### Code map

| File | Role |
| :--- | :--- |
| `src/actions.ts` | **Access parity.** One registry of actions (pages, coding, image, controls, cron, factory). The UI calls them via `POST /api/actions/:name`; the agent gets the same handlers as tools. |
| `src/harnesses.ts` | Harness slice definitions and their system-prompt fragments. |
| `src/agent.ts` | Durable agent: task queue, streaming tool loop across providers, adaptive thinking + effort, server-side compaction (auto threshold, or forced limit when auto is off), refusal fallbacks, crash-safe history. |
| `src/providers.ts` | OpenRouter, Venice.ai and Ollama adapters: live model catalogs, Anthropic-to-Chat-Completions history translation, SSE streaming of one tool-calling turn, effort mapping, one-shot summaries for client-side compaction. |
| `src/cron.ts` | In-process Cron Prompts scheduler (keeps running with the browser closed). |
| `src/store.ts` | JSON persistence (`data/state.json`, `data/conversation.json`) and the SSE event bus. |
| `src/server.ts` | Express server, SSE stream, same-origin JSON guard. |
| `public/` | Three-panel UI (vanilla JS, no build step): page tree, focus panel, agent panel, Core 4 settings, Cron manager, themes, hotkeys. |

The agent's file and shell tools are confined to the sandbox directory, but the shell itself runs as your user. Run the factory inside a container or VM if it should be isolated from your machine.
