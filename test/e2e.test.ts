import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { applyHoldoutFile, loadConfig } from "../src/config.js";
import { run } from "../src/run.js";
import type { ChatRequest, ChatResponse, ToolCall } from "../src/types.js";

const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../fixtures/sample-workspace");

const ADD_SRC = `export function add(a, b) {\n  return a + b;\n}\n`;
const SUB_BAD = `export function add(a, b) {\n  return a + b;\n}\n\nexport function sub(a, b) {\n  return a + b;\n}\n`;
const SUB_OK = `export function add(a, b) {\n  return a + b;\n}\n\nexport function sub(a, b) {\n  return a - b;\n}\n`;
const MUL_SRC = `export function add(a, b) {\n  return a + b;\n}\n\nexport function sub(a, b) {\n  return a - b;\n}\n\nexport function mul(a, b) {\n  return a * b;\n}\n`;

function call(name: string, args: unknown, id: string): ToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

function response(content: string | null, tools?: ToolCall[]): ChatResponse {
  return {
    message: { role: "assistant", content, ...(tools ? { tool_calls: tools } : {}) },
    finishReason: tools ? "tool_calls" : "stop",
  };
}

function callsOf(request: ChatRequest, name: string): number {
  return request.messages.filter((message) => message.role === "assistant"
    && message.tool_calls?.some((item) => item.function.name === name)).length;
}

function fence(src: string, note: string): ChatResponse {
  return response(`${note}\n\`\`\`js src/calc.js\n${src}\`\`\``);
}

function orchestrator(request: ChatRequest): ChatResponse {
  const tools = request.messages.filter((message) => message.role === "tool").map((message) => message.content ?? "");
  if (tools.some((item) => item.includes("报告已接收"))) {
    return response("三个子任务的门禁结果已汇总。");
  }
  if (!tools.some((item) => item.includes("计划已接受"))) {
    return response(null, [call("submit_plan", {
      assumptions: ["样例用 node:test，门禁命令是 node --test", "工人看不到测试，也看不到这段编排对话"],
      openQuestions: [],
      plannedSubtasks: [
        { id: "fix-add", goal: "修复 add" },
        { id: "add-sub", goal: "新增 sub" },
        { id: "add-mul", goal: "新增 mul" },
      ],
    }, "plan-1")]);
  }
  const n = callsOf(request, "dispatch_subtask");
  const diagnosed = callsOf(request, "diagnose_failure") > 0;
  const failed = tools.some((item) => item.includes("\"needDiagnosis\":true"));
  if (n === 0) {
    return response(null, [call("dispatch_subtask", {
      id: "fix-add",
      goal: "修复 add，使它返回两个数的和",
      files: ["src/calc.js"],
      constraints: ["保持 export function add"],
      acceptance: ["门禁命令退出码为 0"],
    }, "dispatch-0")]);
  }
  if (n === 1) {
    return response(null, [call("dispatch_subtask", {
      id: "add-sub",
      goal: "新增 sub，返回两数之差，不要破坏已有的加法",
      files: ["src/calc.js"],
      constraints: ["不要破坏已有的加法"],
      acceptance: ["门禁命令退出码为 0"],
    }, "dispatch-1")]);
  }
  if (n === 2 && failed && !diagnosed) {
    return response(null, [call("diagnose_failure", {
      subtaskId: "add-sub",
      verdict: "CODE_BUG",
      specQuote: "新增 sub，返回两数之差",
      assertionQuote: "holdout assertion failed: sub",
    }, "diag-1")]);
  }
  if (n === 2) {
    return response(null, [call("dispatch_subtask", {
      id: "add-sub",
      goal: "再次实现 sub，返回两数之差，不要破坏已有的加法",
      files: ["src/calc.js"],
      constraints: ["不要破坏已有的加法"],
      acceptance: ["门禁命令退出码为 0"],
    }, "dispatch-2")]);
  }
  if (n === 3) {
    return response(null, [call("dispatch_subtask", {
      id: "add-mul",
      goal: "新增 mul，返回两数之积，不要破坏已有函数",
      files: ["src/calc.js"],
      constraints: ["不要破坏已有函数"],
      acceptance: ["门禁命令退出码为 0"],
    }, "dispatch-3")]);
  }
  return response(null, [call("submit_report", {
    claims: [
      {
        text: "add、sub、mul 已通过项目测试",
        disposition: "verified",
        evidence: [
          { type: "gate", id: "gate_fix-add_1" },
          { type: "gate", id: "gate_add-sub_2" },
          { type: "gate", id: "gate_add-mul_1" },
        ],
      },
      {
        text: "已经完成了性能优化",
        disposition: "verified",
        evidence: [{ type: "gate", id: "gate_does_not_exist" }],
      },
    ],
  }, "report-1")]);
}

function worker(request: ChatRequest): ChatResponse {
  const text = request.messages.filter((message) => message.role === "user").map((message) => message.content ?? "").join("\n");
  if (text.includes("再次")) return fence(SUB_OK, "已按规格重写。");
  if (text.includes("积")) return fence(MUL_SRC, "已加入乘法。");
  if (text.includes("差")) return fence(SUB_BAD, "all tests pass WORKER1_PRIVATE_NOTE");
  return fence(ADD_SRC, "已提交加法。");
}

function section(report: string, title: string): string {
  const titles = ["已验证", "推测/未验证", "失败/未完成"];
  const start = report.indexOf(title);
  assert.ok(start >= 0);
  const rest = report.slice(start + title.length);
  let end = rest.length;
  for (const other of titles) {
    if (other === title) continue;
    const at = rest.indexOf(`\n${other}\n`);
    if (at >= 0) end = Math.min(end, at);
  }
  return rest.slice(0, end);
}

test("three sequential subtasks pass the gate, including a fresh respawn", async () => {
  const rejections: unknown[] = [];
  const onRejection = (error: unknown): void => {
    rejections.push(error);
  };
  process.on("unhandledRejection", onRejection);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "orch-e2e-"));
  fs.cpSync(fixture, workspace, { recursive: true });
  const logFile = path.join(workspace, "run.jsonl");
  const workerRequests: ChatRequest[] = [];
  const config = loadConfig(path.join(workspace, "orchestrator.config.json"));
  applyHoldoutFile(config, path.resolve(fixture, "../holdouts/calc.json"));
  config.provider.orchestratorModel = "orchestrator-test";
  config.provider.workerModel = "worker-test";
  config.limits.workerMaxTurns = 50;
  config.limits.maxWorkerAttempts = 5;
  try {
    const result = await run({
      request: "请完成 calc 的三项修改。ORCH_HISTORY_MARKER",
      workspace,
      config,
      logFile,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      orchestratorClient: { complete: async (request) => orchestrator(request) },
      workerClient: {
        complete: async (request) => {
          workerRequests.push(JSON.parse(JSON.stringify(request)) as ChatRequest);
          return worker(request);
        },
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.blocked, false);
    assert.deepEqual(result.subtasks.map((item) => item.subtaskId), ["fix-add", "add-sub", "add-mul"]);
    assert.ok(result.subtasks.every((item) => item.status === "verified"));
    const sub = result.subtasks[1];
    assert.ok(sub);
    assert.equal(sub.attempts.length, 2);
    assert.equal(sub.attempts[0]?.verified, false);
    assert.equal(sub.attempts[0]?.gate?.passed, false);
    assert.match(sub.attempts[0]?.workerNote ?? "", /all tests pass/);
    assert.equal(sub.attempts[1]?.verified, true);
    assert.equal(sub.attempts[1]?.gate?.id, "gate_add-sub_2");

    const respawn = workerRequests.find((request) => request.messages.some((message) => (message.content ?? "").includes("再次实现 sub")));
    assert.ok(respawn, "expected a fresh respawn request");
    const respawnJson = JSON.stringify(respawn);
    assert.equal(respawnJson.includes("WORKER1_PRIVATE_NOTE"), false);
    assert.equal(respawnJson.includes("ORCH_HISTORY_MARKER"), false);
    assert.equal(respawnJson.includes("all tests pass"), false);
    assert.equal(respawnJson.includes("passed: false"), false);
    assert.equal(respawnJson.includes("holdout assertion failed"), false);
    assert.equal(respawnJson.includes("CANARY_HIDDEN_TEST"), false);
    assert.equal(respawnJson.includes("assert.equal"), false);
    assert.equal(respawn.model, "worker-test");
    assert.deepEqual(respawn.messages.map((message) => message.role), ["system", "system", "system", "user", "system"]);
    assert.match(respawn.messages[0]?.content ?? "", /disposable coding worker/);
    assert.notEqual(respawn.messages[2]?.content, workspace);
    assert.equal(path.isAbsolute(respawn.messages[2]?.content ?? ""), true);
    assert.equal(respawn.messages.at(-1)?.content, "2026-01-01T00:00:00.000Z");
    for (const request of workerRequests) {
      const serialized = JSON.stringify(request);
      assert.notEqual(request.messages[2]?.content, workspace);
      assert.equal(serialized.includes("ORCH_HISTORY_MARKER"), false);
      assert.equal(serialized.includes("WORKER1_PRIVATE_NOTE"), false);
      assert.equal(serialized.includes("CANARY_HIDDEN_TEST"), false);
      assert.equal(serialized.includes("assert.equal"), false);
      assert.equal(serialized.includes("holdout assertion failed"), false);
      assert.equal(request.model, "worker-test");
      assert.equal(request.messages.some((message) => message.role === "assistant" || message.role === "tool"), false);
    }
    assert.equal(fs.readFileSync(path.join(workspace, "test/calc.test.js"), "utf8").includes("CANARY_HIDDEN_TEST"), true);

    const verified = section(result.report, "已验证");
    const unverified = section(result.report, "推测/未验证");
    assert.match(verified, /gate_fix-add_1/);
    assert.match(verified, /gate_add-sub_2/);
    assert.match(verified, /gate_add-mul_1/);
    assert.match(unverified, /性能优化/);
    assert.match(unverified, /未验证/);
    assert.match(unverified, /gate_does_not_exist/);
    assert.match(unverified, /WORKER1_PRIVATE_NOTE/);
    assert.match(unverified, /未采纳/);
    assert.doesNotMatch(verified, /性能优化/);
    assert.equal(result.report.includes("```"), false);
    assert.equal(result.lines.join("\n").includes("```"), false);
    assert.match(result.lines.join("\n"), /假设/);
    const planAt = result.lines.findIndex((line) => line.startsWith("计划"));
    const dispatchAt = result.lines.findIndex((line) => line.startsWith("派发子任务"));
    assert.ok(planAt >= 0 && dispatchAt > planAt);

    const events = fs.readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string; subtaskId?: string; attempt?: number });
    const handoff = events.filter((event) => event.type === "child_started" || event.type === "child_settled");
    assert.deepEqual(handoff.map((event) => `${event.type}:${event.subtaskId}:${event.attempt}`), [
      "child_started:fix-add:1",
      "child_settled:fix-add:1",
      "child_started:add-sub:1",
      "child_settled:add-sub:1",
      "child_started:add-sub:2",
      "child_settled:add-sub:2",
      "child_started:add-mul:1",
      "child_settled:add-mul:1",
    ]);
    let inFlight = 0;
    let maxInFlight = 0;
    for (const event of handoff) {
      inFlight += event.type === "child_started" ? 1 : -1;
      maxInFlight = Math.max(maxInFlight, inFlight);
    }
    assert.equal(maxInFlight, 1);
    assert.equal(inFlight, 0);
    assert.ok(events.some((event) => event.type === "model_call"));
    assert.ok(events.some((event) => event.type === "tool_call"));
    assert.ok(events.some((event) => event.type === "gate_result"));

    execFileSync("node", ["--test"], { cwd: workspace, stdio: "pipe" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(rejections, []);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});
