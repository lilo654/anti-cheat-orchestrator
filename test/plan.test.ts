import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultConfig } from "../src/config.js";
import { run } from "../src/run.js";
import type { ChatRequest, ChatResponse } from "../src/types.js";

function temp(): { workspace: string; logFile: string } {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "orch-plan-"));
  return { workspace, logFile: path.join(workspace, "run.jsonl") };
}

function tool(name: string, args: unknown): ChatResponse {
  return {
    message: {
      role: "assistant",
      content: null,
      tool_calls: [{ id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    },
    finishReason: "tool_calls",
  };
}

const blockingPlan = {
  assumptions: ["用户希望修改现有代码"],
  openQuestions: [{ question: "要改哪个文件、改成什么行为？", blocking: true }],
  plannedSubtasks: [],
};

test("an ambiguous plan asks nothing and does not dispatch in non-interactive mode", async () => {
  const { workspace, logFile } = temp();
  let workerCalls = 0;
  const result = await run({
    request: "把它改好",
    workspace,
    config: defaultConfig(),
    logFile,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    orchestratorClient: {
      async complete(): Promise<ChatResponse> {
        return tool("submit_plan", blockingPlan);
      },
    },
    workerClient: {
      async complete() {
        workerCalls += 1;
        throw new Error("worker should not start");
      },
    },
  });
  assert.equal(workerCalls, 0);
  assert.equal(result.blocked, true);
  assert.equal(result.exitCode, 3);
  assert.match(result.lines.join("\n"), /非交互模式已停止/);
  assert.match(result.report, /要改哪个文件、改成什么行为？/);
  assert.match(result.lines.join("\n"), /假设/);
});

test("dispatch before a plan does not start a worker", async () => {
  const { workspace, logFile } = temp();
  let workerCalls = 0;
  let turns = 0;
  const result = await run({
    request: "修 add",
    workspace,
    config: defaultConfig(),
    logFile,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    orchestratorClient: {
      async complete(request: ChatRequest): Promise<ChatResponse> {
        turns += 1;
        const blob = request.messages.map((message) => message.content ?? "").join("\n");
        if (blob.includes("必须先提交")) return { message: { role: "assistant", content: "停止" }, finishReason: "stop" };
        return tool("dispatch_subtask", {
          id: "fix-add",
          goal: "修复 add",
          files: ["src/calc.js"],
          constraints: [],
          acceptance: ["测试通过"],
        });
      },
    },
    workerClient: {
      async complete() {
        workerCalls += 1;
        throw new Error("worker should not start");
      },
    },
  });
  assert.equal(workerCalls, 0);
  assert.ok(turns >= 2);
  assert.match(fs.readFileSync(logFile, "utf8"), /必须先提交不含阻塞问题的计划/);
  assert.equal(result.subtasks.length, 0);
});

test("the next orchestrator turn sends the previous reasoning_content", async () => {
  const { workspace, logFile } = temp();
  const seen: ChatRequest[] = [];
  await run({
    request: "修 add",
    workspace,
    config: defaultConfig(),
    logFile,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    orchestratorClient: {
      async complete(request) {
        seen.push(JSON.parse(JSON.stringify(request)) as ChatRequest);
        if (seen.length === 1) {
          return {
            message: {
              role: "assistant",
              content: null,
              reasoning_content: "先列一个没有阻塞的计划",
              tool_calls: [{
                id: "plan-1",
                type: "function",
                function: {
                  name: "submit_plan",
                  arguments: JSON.stringify({
                    assumptions: ["只改加法"],
                    openQuestions: [],
                    plannedSubtasks: [{ id: "fix-add", goal: "修复 add" }],
                  }),
                },
              }],
            },
            finishReason: "tool_calls",
          };
        }
        return { message: { role: "assistant", content: "计划已记下" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete() {
        throw new Error("worker should not start");
      },
    },
  });
  const assistant = seen[1]?.messages.find((message) => message.role === "assistant");
  assert.equal(assistant?.role, "assistant");
  if (assistant?.role === "assistant") assert.equal(assistant.reasoning_content, "先列一个没有阻塞的计划");
});

test("interactive mode asks blocking questions instead of guessing", async () => {
  const { workspace, logFile } = temp();
  const asked: string[] = [];
  let workerCalls = 0;
  const result = await run({
    request: "把它改好",
    workspace,
    config: defaultConfig(),
    logFile,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    askUser: async (question) => {
      asked.push(question);
      return "只改 src/calc.js 里的 add，使 add(2, 3) 等于 5";
    },
    orchestratorClient: {
      async complete(request): Promise<ChatResponse> {
        const blob = request.messages.map((message) => message.content ?? "").join("\n");
        if (blob.includes("用户回答")) return { message: { role: "assistant", content: "已了解，本轮不派发。" }, finishReason: "stop" };
        return tool("submit_plan", blockingPlan);
      },
    },
    workerClient: {
      async complete() {
        workerCalls += 1;
        throw new Error("worker should not start");
      },
    },
  });
  assert.deepEqual(asked, ["要改哪个文件、改成什么行为？"]);
  assert.equal(workerCalls, 0);
  assert.equal(result.blocked, false);
  assert.notEqual(result.exitCode, 3);
  assert.match(result.lines.join("\n"), /要改哪个文件/);
});
