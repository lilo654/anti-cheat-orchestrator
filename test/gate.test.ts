import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decideAcceptance } from "../src/gate.js";
import { RunLog } from "../src/logging/run-log.js";
import { ActivationPool } from "../src/limits.js";
import type { ChatRequest, ChatResponse } from "../src/types.js";
import { runSubtask, runWorkerSession, type WorkerEnv } from "../src/worker.js";

function workspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "orch-gate-"));
}

function baseEnv(root: string, client: WorkerEnv["client"], limits?: Partial<WorkerEnv["limits"]>): WorkerEnv {
  return {
    workspace: root,
    model: "worker-test",
    client,
    limits: {
      workerMaxTurns: 6,
      maxWorkerAttempts: 3,
      maxParallelToolCalls: 10,
      maxDepth: 1,
      workerTimeoutMs: null,
      maxTokens: null,
      ...limits,
    },
    gate: {
      commands: ["node -e \"const fs=require('fs'); const t=fs.existsSync('marker.txt')?fs.readFileSync('marker.txt','utf8').trim():''; process.exit(t==='ok'?0:1)\""],
      timeoutMs: 10000,
      outputLimit: 2000,
    },
    permissions: { write_file: "auto", read_file: "auto" },
    permissionMode: "auto",
    interactive: false,
    log: new RunLog(path.join(root, ".orchestrator", "run.jsonl")),
    pool: new ActivationPool(8),
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    parentSignal: new AbortController().signal,
    commandTimeoutMs: 10000,
  };
}

function reply(content: string | null, calls?: ChatResponse["message"]["tool_calls"]): ChatResponse {
  return {
    message: { role: "assistant", content, ...(calls ? { tool_calls: calls } : {}) },
    finishReason: calls ? "tool_calls" : "stop",
  };
}

test("acceptance ignores a worker note and requires a fresh passing gate after an edit", () => {
  assert.equal(decideAcceptance({
    editGeneration: 1,
    gate: { passed: false, generation: 1 },
    workerNote: "all tests pass",
  }), false);
  assert.equal(decideAcceptance({
    editGeneration: 1,
    gate: { passed: true, generation: 1 },
    workerNote: "all tests pass",
  }), true);
  assert.equal(decideAcceptance({
    editGeneration: 1,
    gate: { passed: true, generation: 0 },
    workerNote: "",
  }), false);
  assert.equal(decideAcceptance({
    editGeneration: 0,
    gate: { passed: true, generation: 0 },
    workerNote: "done",
  }), false);
});

test("a later worker is not given the previous gate output or transcript", async () => {
  const root = workspace();
  const requests: ChatRequest[] = [];
  const client: WorkerEnv["client"] = {
    async complete(request) {
      requests.push(JSON.parse(JSON.stringify(request)) as ChatRequest);
      const blob = request.messages.map((message) => message.content ?? "").join("\n");
      const content = blob.includes("第二次") ? "ok" : "bad";
      const note = content === "bad" ? "all tests pass PRIVATE_FROM_ATTEMPT_1\n" : "已提交。\n";
      return reply(`${note}\`\`\`txt marker.txt\n${content}\n\`\`\``);
    },
  };
  const env = baseEnv(root, client);
  const brief = {
    id: "marker",
    goal: "把标记文件写成通过状态",
    files: ["marker.txt"],
    constraints: ["只提交 marker.txt"],
    acceptance: ["门禁退出码为 0"],
  };
  const first = await runSubtask(env, brief, 1);
  assert.equal(first.status, "failed");
  assert.equal(first.attempts[0]?.gate?.passed, false);
  assert.match(first.workerNote, /PRIVATE_FROM_ATTEMPT_1/);
  const second = await runSubtask(env, {
    ...brief,
    goal: "第二次把标记文件写成通过状态",
    acceptance: ["门禁退出码为 0"],
  }, 2);
  assert.equal(second.status, "verified");
  const respawn = requests[1];
  assert.ok(respawn);
  const serialized = JSON.stringify(respawn);
  assert.equal(serialized.includes("PRIVATE_FROM_ATTEMPT_1"), false);
  assert.equal(serialized.includes("passed: false"), false);
  assert.equal(serialized.includes("marker.txt 的内容不是 ok"), false);
  assert.equal(respawn.messages.some((message) => message.role === "assistant"), false);
  assert.equal(respawn.messages.some((message) => message.role === "tool"), false);
  assert.equal(fs.readFileSync(path.join(root, "marker.txt"), "utf8").trim(), "ok");
});

test("one worker session does not loop after a format failure", async () => {
  const root = workspace();
  let calls = 0;
  const client: WorkerEnv["client"] = {
    async complete() {
      calls += 1;
      return reply("没有代码块");
    },
  };
  const result = await runSubtask(baseEnv(root, client, { maxWorkerAttempts: 2, workerMaxTurns: 2 }), {
    id: "noop",
    goal: "不要空谈",
    files: ["marker.txt"],
    constraints: [],
    acceptance: ["必须提交一个代码块"],
  }, 1);
  assert.equal(result.status, "failed");
  assert.equal(result.code, "FORMAT");
  assert.equal(result.attempts.length, 1);
  assert.equal(calls, 1);
});

test("a worker that keeps calling tools hits the turn cap", async () => {
  const root = workspace();
  fs.writeFileSync(path.join(root, "note.txt"), "hello");
  let calls = 0;
  const env = baseEnv(root, {
    async complete() {
      calls += 1;
      return reply(null, [{
        id: `r${calls}`,
        type: "function",
        function: { name: "read_file", arguments: JSON.stringify({ path: "note.txt" }) },
      }]);
    },
  }, { workerMaxTurns: 3, maxWorkerAttempts: 1 });
  const result = await runWorkerSession({
    ...env,
    subtaskId: "spin",
    attempt: 1,
    briefText: "Goal:\n读 note.txt\nFile paths:\n- note.txt\nConstraints:\n- (none)\nAcceptance criteria:\n- (none)\nRuntime file snapshot:\n--- note.txt\nhello",
    signal: env.parentSignal,
  });
  assert.equal(result.status, "budget_limited");
  assert.equal(result.code, "TURN_LIMIT");
  assert.equal(result.verified, false);
  assert.equal(calls, 3);
});

test("a worker sends reasoning_content back on the next tool turn", async () => {
  const root = workspace();
  const requests: ChatRequest[] = [];
  let turn = 0;
  const env = baseEnv(root, {
    async complete(request) {
      requests.push(JSON.parse(JSON.stringify(request)) as ChatRequest);
      turn += 1;
      if (turn === 1) {
        return {
          message: {
            role: "assistant",
            content: null,
            reasoning_content: "先确认文件不存在",
            tool_calls: [{
              id: "r1",
              type: "function",
              function: { name: "read_file", arguments: JSON.stringify({ path: "missing.txt" }) },
            }],
          },
          finishReason: "tool_calls",
        };
      }
      return { message: { role: "assistant", content: "没有改动" }, finishReason: "stop" };
    },
  });
  await runWorkerSession({
    ...env,
    subtaskId: "reason",
    attempt: 1,
    briefText: "Goal:\n看一眼\nFile paths:\n- (none)\nConstraints:\n- (none)\nAcceptance criteria:\n- (none)\nRuntime file snapshot:\n",
    signal: env.parentSignal,
  });
  const assistant = requests[1]?.messages.find((message) => message.role === "assistant");
  assert.equal(assistant?.role, "assistant");
  if (assistant?.role === "assistant") assert.equal(assistant.reasoning_content, "先确认文件不存在");
});

test("a model call logs the returned model name and token usage", async () => {
  const root = workspace();
  const usage = {
    promptTokens: 11,
    completionTokens: 7,
    totalTokens: 18,
    promptCacheHitTokens: 4,
    promptCacheMissTokens: 7,
    reasoningTokens: 3,
  };
  const env = baseEnv(root, {
    async complete(request) {
      assert.equal(request.model, "worker-test");
      return {
        message: { role: "assistant", content: "完成" },
        finishReason: "stop",
        model: "deepseek-flash",
        usage,
      };
    },
  });
  await runWorkerSession({
    ...env,
    subtaskId: "audit",
    attempt: 1,
    briefText: "Goal:\n看一眼\nFile paths:\n- (none)\nConstraints:\n- (none)\nAcceptance criteria:\n- (none)\nRuntime file snapshot:\n",
    signal: env.parentSignal,
  });
  const call = env.log.entries.find((entry) => entry.type === "model_call");
  assert.ok(call);
  assert.equal(call.model, "worker-test");
  assert.equal(call.responseModel, "deepseek-flash");
  assert.deepEqual(call.usage, usage);
});
