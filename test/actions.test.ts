import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "esf-test-"));
process.env.FACTORY_DATA_DIR = path.join(tmp, "data");
process.env.FACTORY_SANDBOX_DIR = path.join(tmp, "sandbox");

let A: typeof import("../src/actions.js");
let store: typeof import("../src/store.js")["store"];

before(async () => {
  A = await import("../src/actions.js");
  store = (await import("../src/store.js")).store;
});

test("seeds a welcome page and default Core 4 settings", () => {
  assert.ok(store.state.pages.length >= 1);
  assert.equal(store.state.settings.provider, "openrouter");
  assert.equal(store.state.settings.model, "anthropic/claude-sonnet-5.5");
  assert.equal(store.state.settings.autoCompactionThreshold, 200_000);
  assert.equal(store.state.settings.forcedCompactionThreshold, 500_000);
});

test("every action exposes a JSON schema object for the tool registry", () => {
  for (const def of A.ACTIONS.values()) {
    const schema = A.actionSchema(def);
    assert.equal(schema.type, "object", def.name);
    assert.ok(def.description.length > 10, def.name);
  }
});

test("page lifecycle: create folder, nest page, edit, move, delete cascade", async () => {
  const folder = (await A.runAction("create_page", { title: "Specs2", kind: "folder" }, "human")) as { id: string };
  const page = (await A.runAction("create_page", { title: "Plan", parentId: folder.id, content: "hello world" }, "agent")) as { id: string };
  await A.runAction("update_page", { pageId: page.id, oldText: "world", newText: "factory" }, "agent");
  await A.runAction("update_page", { pageId: page.id, append: "more" }, "agent");
  const read = (await A.runAction("read_page", { pageId: page.id }, "agent")) as { content: string };
  assert.equal(read.content, "hello factory\n\nmore");
  assert.equal(store.state.pages.find((p) => p.id === page.id)?.updatedBy, "agent");

  await assert.rejects(A.runAction("move_page", { pageId: folder.id, parentId: page.id }, "human"), /not a folder/);
  await assert.rejects(A.runAction("create_page", { title: "x", parentId: page.id }, "human"), /not a folder/);
  await A.runAction("move_page", { pageId: page.id, parentId: null, index: 0 }, "human");
  assert.equal(store.state.pages.find((p) => p.id === page.id)?.parentId, null);

  await A.runAction("move_page", { pageId: page.id, parentId: folder.id }, "human");
  const res = (await A.runAction("delete_page", { pageId: folder.id }, "human")) as { deleted: number };
  assert.equal(res.deleted, 2);
  assert.ok(!store.state.pages.some((p) => p.id === page.id));
});

test("update_page find/replace requires exactly one match", async () => {
  const page = (await A.runAction("create_page", { title: "Dup", content: "a a" }, "human")) as { id: string };
  await assert.rejects(A.runAction("update_page", { pageId: page.id, oldText: "a", newText: "b" }, "agent"), /exactly once/);
});

test("folders cannot be moved into their own descendants", async () => {
  const outer = (await A.runAction("create_page", { title: "Outer", kind: "folder" }, "human")) as { id: string };
  const inner = (await A.runAction("create_page", { title: "Inner", kind: "folder", parentId: outer.id }, "human")) as { id: string };
  await assert.rejects(A.runAction("move_page", { pageId: outer.id, parentId: inner.id }, "human"), /into itself/);
});

test("coding tools stay inside the sandbox", async () => {
  await A.runAction("write_file", { path: "src/a.txt", content: "one two" }, "agent");
  await A.runAction("edit_file", { path: "src/a.txt", oldText: "two", newText: "three" }, "agent");
  assert.equal(await A.runAction("read_file", { path: "src/a.txt" }, "agent"), "one three");
  await assert.rejects(A.runAction("read_file", { path: "../secret.txt" }, "agent"), /escapes the sandbox/);
  await assert.rejects(A.runAction("write_file", { path: path.join(tmp, "outside.txt"), content: "x" }, "agent"), /escapes the sandbox/);
  assert.ok(!fs.existsSync(path.join(tmp, "outside.txt")));
});

test("bash runs in the sandbox and reports exit code", async () => {
  const out = (await A.runAction("bash", { command: "echo hi-from-shell" }, "agent")) as string;
  assert.match(out, /hi-from-shell/);
  assert.match(out, /exit code 0/);
});

test("factory harness cannot be disabled; others can", async () => {
  await assert.rejects(A.runAction("set_harness_enabled", { harness: "factory", enabled: false }, "agent"), /cannot be disabled/);
  await assert.rejects(A.runAction("set_tool_enabled", { tool: "get_factory_state", enabled: false }, "agent"), /cannot be disabled/);
  await A.runAction("set_harness_enabled", { harness: "coding", enabled: false }, "agent");
  assert.equal(store.state.settings.harnesses.coding, false);
  await A.runAction("set_tool_enabled", { tool: "bash", enabled: false }, "agent");
  assert.ok(store.state.settings.disabledTools.includes("bash"));
  await A.runAction("set_tool_enabled", { tool: "bash", enabled: true }, "human");
  await A.runAction("set_harness_enabled", { harness: "coding", enabled: true }, "human");
});

test("compaction guard: auto threshold may not exceed the forced limit", async () => {
  await assert.rejects(A.runAction("set_compaction", { autoCompactionThreshold: 600_000 }, "human"), /must not exceed/);
  await A.runAction("set_compaction", { autoCompaction: false }, "agent");
  assert.equal(store.state.settings.autoCompaction, false);
  await A.runAction("set_compaction", { autoCompaction: true }, "agent");
});

test("invalid input is rejected with a readable message", async () => {
  await assert.rejects(A.runAction("set_thinking_level", { effort: "ludicrous" }, "agent"), /Invalid input for set_thinking_level/);
  await assert.rejects(A.runAction("nope", {}, "agent"), /Unknown action/);
});

test("cron lifecycle", async () => {
  const job = (await A.runAction("create_cron", { name: "Audit", everyMinutes: 15, prompt: "check deps" }, "human")) as { id: string; nextRunAt: string };
  assert.ok(Date.parse(job.nextRunAt) > Date.now());
  await A.runAction("update_cron", { cronId: job.id, enabled: false }, "agent");
  assert.equal(store.state.crons.find((c) => c.id === job.id)?.nextRunAt, null);
  await A.runAction("delete_cron", { cronId: job.id }, "agent");
  assert.equal(store.state.crons.length, 0);
});

test("generate_image rejects scripted SVG and embeds clean SVG", async () => {
  const page = (await A.runAction("create_page", { title: "Art" }, "human")) as { id: string };
  await assert.rejects(A.runAction("generate_image", { name: "bad", svg: '<svg onload="alert(1)"></svg>' }, "agent"), /scripts/);
  const res = (await A.runAction("generate_image", { name: "logo", svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>', embedInPageId: page.id }, "agent")) as { url: string };
  assert.match(res.url, /^\/assets\/logo\.svg/);
  assert.match(store.state.pages.find((p) => p.id === page.id)!.content, /!\[logo\]\(\/assets\/logo\.svg/);
});
