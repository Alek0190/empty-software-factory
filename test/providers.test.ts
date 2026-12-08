import { test } from "node:test";
import assert from "node:assert/strict";
import { pickEffort, toChatMessages } from "../src/providers.js";

test("translates Anthropic-shaped history into Chat Completions messages", () => {
  const out = toChatMessages("SYS", [
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hmm", signature: "x" },
        { type: "text", text: "Reading it." },
        { type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.txt" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_1", content: "file body" },
        { type: "text", text: "and also this" },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_2", is_error: true, content: [{ type: "text", text: "boom" }] }] },
  ]);
  assert.deepEqual(out, [
    { role: "system", content: "SYS" },
    { role: "user", content: "hello" },
    { role: "assistant", content: "Reading it.", tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: "file body" },
    { role: "user", content: "and also this" },
    { role: "tool", tool_call_id: "call_2", content: "Error: boom" },
  ]);
});

test("maps factory effort onto what the model supports", () => {
  assert.equal(pickEffort("max", ["low", "medium", "high"]), "high");
  assert.equal(pickEffort("medium", ["none", "low", "high", "max"]), "low");
  assert.equal(pickEffort("low", ["medium", "high"]), "medium");
  assert.equal(pickEffort("xhigh", ["low", "medium", "high", "xhigh", "max"]), "xhigh");
  assert.equal(pickEffort("high", []), null);
  assert.equal(pickEffort("high", ["none"]), null);
});

test("converts chat messages to Ollama's native shape", async () => {
  const { toOllamaMessages } = await import("../src/providers.js");
  const out = toOllamaMessages([
    { role: "system", content: "S" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "create_page", arguments: '{"title":"T"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "ok" },
  ]);
  assert.deepEqual(out, [
    { role: "system", content: "S" },
    { role: "assistant", content: "", tool_calls: [{ function: { name: "create_page", arguments: { title: "T" } } }] },
    { role: "tool", content: "ok", tool_name: "create_page" },
  ]);
});
