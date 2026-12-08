import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { ACTIONS, EFFORTS, MODELS, SHELL, THEMES, actionSchema, runAction } from "./actions.js";
import { agent } from "./agent.js";
import { startCron } from "./cron.js";
import { HARNESS_DEFS } from "./harnesses.js";
import { PROVIDERS, hasKey } from "./providers.js";
import { SANDBOX_DIR, store } from "./store.js";

const HOST = process.env.FACTORY_HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 4310);
const ROOT = process.cwd();

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "5mb" }));

// Mutations must be same-origin JSON: blocks cross-site form posts and other sites' fetches.
app.use("/api", (req: Request, res: Response, next: NextFunction) => {
  if (req.method === "GET") return next();
  if (!req.is("application/json")) return res.status(415).json({ error: "JSON body required" });
  const origin = req.get("origin");
  if (origin && new URL(origin).host !== req.get("host")) return res.status(403).json({ error: "Cross-origin request refused" });
  next();
});

app.use(express.static(path.join(ROOT, "public")));
app.get("/vendor/marked.js", (_req, res) => res.sendFile(path.join(ROOT, "node_modules/marked/lib/marked.esm.js")));
app.use(
  "/assets",
  (_req, res, next) => {
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  },
  express.static(path.join(SANDBOX_DIR, "assets")),
);

app.get("/api/state", (_req, res) => {
  res.json({
    ...store.state,
    agent: agent.snapshot(),
    catalog: {
      models: MODELS,
      providers: Object.values(PROVIDERS).map(({ id, label, envKey, defaultModel, keyUrl, baseUrl, keyless }) => ({ id, label, envKey, defaultModel, keyUrl, keyConfigured: hasKey(id), keyless: !!keyless, ...(keyless ? { baseUrl } : {}) })),
      efforts: EFFORTS,
      themes: THEMES,
      harnesses: HARNESS_DEFS.map(({ instructions, ...h }) => h),
      tools: [...ACTIONS.values()].map((a) => ({ name: a.name, harness: a.harness, description: a.description, schema: actionSchema(a) })),
      shell: SHELL.label,
      sandbox: SANDBOX_DIR,
    },
  });
});

app.get("/api/events", (req, res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.write(": connected\n\n");
  const unsubscribe = store.subscribe((event, payload) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  });
  const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
  req.on("close", () => {
    clearInterval(ping);
    unsubscribe();
  });
});

app.post("/api/actions/:name", async (req, res) => {
  try {
    const result = await runAction(String(req.params.name), req.body?.input ?? {}, "human");
    res.json({ ok: true, result });
  } catch (err) {
    res.status(400).json({ ok: false, error: (err as Error).message });
  }
});

app.post("/api/agent/message", (req, res) => {
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text) return res.status(400).json({ error: "text is required" });
  agent.enqueue({ text, source: "human" });
  res.json({ ok: true, agent: agent.snapshot() });
});

app.post("/api/agent/stop", (_req, res) => {
  res.json({ ok: true, result: agent.stop() });
});

app.listen(PORT, HOST, () => {
  console.log(`Empty Software Factory running at http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`);
  console.log(`Sandbox: ${SANDBOX_DIR}  ·  Shell: ${SHELL.label}`);
  const { provider, model } = store.state.settings;
  const def = PROVIDERS[provider];
  console.log(`Model: ${def.label} · ${model}${hasKey(provider) ? "" : `  (warning: ${def.envKey} is not set)`}`);
  startCron();
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    store.flush();
    store.saveConversation();
    process.exit(0);
  });
}
