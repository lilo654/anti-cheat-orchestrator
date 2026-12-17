import assert from "node:assert/strict";
import test from "node:test";
import { assembleContext } from "../src/context/assemble.js";
import { WORKER_TOOLS } from "../src/prompts.js";
import type { ChatMessage } from "../src/types.js";

const history: ChatMessage[] = [{ role: "user", content: "earlier" }];
const current: ChatMessage[] = [{ role: "user", content: "now please" }];

test("context parts stay in cache order and time does not change the prefix", () => {
  const first = assembleContext({
    systemPrompt: "SYSTEM",
    tools: WORKER_TOOLS,
    workspacePath: "/work/project",
    history,
    currentTurn: current,
    now: "2026-01-01T00:00:00.000Z",
  });
  const second = assembleContext({
    systemPrompt: "SYSTEM",
    tools: [...WORKER_TOOLS].reverse(),
    workspacePath: "/work/project/",
    history,
    currentTurn: current,
    now: "2026-06-01T12:00:00.000Z",
  });
  assert.deepEqual(first.parts.map((part) => part.kind), [
    "system_prompt",
    "tool_definitions",
    "workspace",
    "history",
    "current_turn",
    "current_time",
  ]);
  assert.equal(first.prefixBytes, second.prefixBytes);
  assert.notEqual(first.now, second.now);
  assert.equal(first.parts[2]?.kind === "workspace" && first.parts[2].path, "/work/project");
  assert.equal(first.messages.at(-1)?.content, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(first.messages.slice(0, -1).map((message) => message.content), second.messages.slice(0, -1).map((message) => message.content));
  const workspace = first.messages[2];
  assert.equal(workspace?.role, "system");
  assert.equal(workspace?.content, "/work/project");
  assert.equal(first.messages[1]?.content, first.parts[1]?.kind === "tool_definitions" ? first.parts[1].canonicalJson : "");
  assert.deepEqual(first.tools.map((tool) => tool.function.name), [...first.tools.map((tool) => tool.function.name)].sort());
});

test("worker history can be empty without dropping the orchestrator slot", () => {
  const assembled = assembleContext({
    systemPrompt: "WORKER",
    tools: WORKER_TOOLS,
    workspacePath: "/work/project",
    history: [],
    currentTurn: [{ role: "user", content: "brief only" }],
    now: "2026-01-01T00:00:00.000Z",
  });
  const history = assembled.parts.find((part) => part.kind === "history");
  assert.ok(history && history.kind === "history");
  assert.deepEqual(history.messages, []);
  assert.equal(assembled.messages.filter((message) => message.role === "user").length, 1);
  assert.equal(assembled.messages.find((message) => message.role === "user")?.content, "brief only");
});
