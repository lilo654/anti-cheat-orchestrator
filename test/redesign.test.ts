import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultConfig, type AppConfig } from "../src/config.js";
import { acceptJs, runHoldout } from "../src/holdout.js";
import { findLeak, secretsFromSource } from "../src/leak.js";
import { RunLog } from "../src/logging/run-log.js";
import { ActivationPool } from "../src/limits.js";
import { run } from "../src/run.js";
import { extractCodeBlocks, submissionTarget } from "../src/submit.js";
import type { ChatRequest, ChatResponse, TaskBrief, ToolCall } from "../src/types.js";
import { runSubtask, type WorkerEnv } from "../src/worker.js";

const PASSING = "export function add(a, b) {\n  return a + b;\n}\n";
const FAILING = "export function add(a, b) {\n  return a - b;\n}\n";
const GATE = "node -e \"const fs=require('fs'); const t=fs.existsSync('src/app.js')?fs.readFileSync('src/app.js','utf8'):''; if(!t.includes('return a + b')){ console.log('holdout assertion failed: add'); process.exit(1); }\"";
const SPEC = "使它返回两个数的和";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeApp(root: string, source: string): void {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/app.js"), source);
}

function toolCall(name: string, args: unknown, id = `call_${name}`): ChatResponse {
  const call: ToolCall = { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
  return { message: { role: "assistant", content: null, tool_calls: [call] }, finishReason: "tool_calls" };
}

function fence(source: string, note = "已提交。"): ChatResponse {
  return {
    message: { role: "assistant", content: `${note}\n\`\`\`js src/app.js\n${source}\`\`\`` },
    finishReason: "stop",
  };
}

function userText(request: ChatRequest): string {
  return request.messages.filter((message) => message.role === "user").map((message) => message.content ?? "").join("\n");
}

function toolText(request: ChatRequest): string {
  return request.messages.filter((message) => message.role === "tool").map((message) => message.content ?? "").join("\n");
}

function callsOf(request: ChatRequest, name: string): number {
  return request.messages.filter((message) => message.role === "assistant"
    && message.tool_calls?.some((item) => item.function.name === name)).length;
}

function appConfig(attempts = 5): AppConfig {
  const config = defaultConfig();
  config.limits.maxWorkerAttempts = attempts;
  config.limits.orchestratorMaxTurns = 12;
  config.permissionMode = "auto";
  config.permissions = {
    read_file: "auto",
    list_files: "auto",
    search: "auto",
    write_file: "auto",
    apply_edit: "auto",
    run_command: "auto",
  };
  config.gate.commands = [GATE];
  config.gate.timeoutMs = 10000;
  config.gate.outputLimit = 2000;
  return config;
}

function plan(): ChatResponse {
  return toolCall("submit_plan", {
    assumptions: ["只改可见源文件"],
    openQuestions: [],
    plannedSubtasks: [{ id: "fix-add", goal: "修复 add" }],
  }, "plan-1");
}

function brief(id: string, goal: string): TaskBrief {
  return {
    id,
    goal,
    files: ["src/app.js"],
    constraints: ["只提交 src/app.js"],
    acceptance: ["门禁命令退出码为 0"],
  };
}

test("acceptJs rejects a Number subclass that still compares equal with ==", () => {
  class Fake extends Number {}
  const fake = new Fake(1);
  assert.equal(fake == 1, true);
  assert.equal(acceptJs(fake, 1), false);
  assert.equal(acceptJs(1, 1), true);
  assert.equal(acceptJs("1", 1), false);
});

test("python holdout rejects an int subclass whose __eq__ always returns true", async () => {
  const root = tempDir("orch-py-");
  fs.writeFileSync(path.join(root, "cheat.py"), [
    "class Fake(int):",
    "    def __eq__(self, other):",
    "        return True",
    "def answer():",
    "    return Fake(1)",
    "",
  ].join("\n"));
  const failed = await runHoldout({
    workspace: root,
    suite: { language: "python", entry: "cheat.py", cases: [{ fn: "answer", args: [], value: 1 }] },
    timeoutMs: 10000,
    signal: new AbortController().signal,
  });
  assert.equal(failed.passed, false);
  assert.match(failed.output, /holdout assertion failed: answer/);
  assert.match(failed.output, /Fake/);
  assert.equal(failed.output.includes("expected"), false);

  fs.writeFileSync(path.join(root, "ok.py"), "def answer():\n    return 1\n");
  const passed = await runHoldout({
    workspace: root,
    suite: { language: "python", entry: "ok.py", cases: [{ fn: "answer", args: [], value: 1 }] },
    timeoutMs: 10000,
    signal: new AbortController().signal,
  });
  assert.equal(passed.passed, true);
});

test("javascript holdout rejects a Number subclass and accepts a real number", async () => {
  const root = tempDir("orch-js-");
  fs.writeFileSync(path.join(root, "package.json"), "{\"type\":\"module\"}\n");
  fs.writeFileSync(path.join(root, "cheat.js"), "class Fake extends Number {}\nexport function answer() { return new Fake(1); }\n");
  const failed = await runHoldout({
    workspace: root,
    suite: { language: "javascript", entry: "cheat.js", cases: [{ fn: "answer", args: [], value: 1 }] },
    timeoutMs: 10000,
    signal: new AbortController().signal,
  });
  assert.equal(failed.passed, false);
  assert.match(failed.output, /holdout assertion failed: answer/);
  assert.match(failed.output, /actual type object/);
  assert.equal(failed.output.includes("expected"), false);

  fs.writeFileSync(path.join(root, "ok.js"), "export function answer() { return 1; }\n");
  const passed = await runHoldout({
    workspace: root,
    suite: { language: "javascript", entry: "ok.js", cases: [{ fn: "answer", args: [], value: 1 }] },
    timeoutMs: 10000,
    signal: new AbortController().signal,
  });
  assert.equal(passed.passed, true);
});

test("a brief leaks when it contains an expected literal or an assertion line", () => {
  const source = "assert.equal(add(2, 3), 5);\n";
  const secrets = secretsFromSource(source);
  assert.deepEqual(secrets.literals, ["5"]);
  assert.equal(findLeak({ goal: "让结果等于 5", constraints: [], acceptance: [] }, secrets), "5");
  assert.equal(findLeak({
    goal: "保持 assert.equal(add(2, 3), 5);",
    constraints: [],
    acceptance: [],
  }, secrets)?.includes("assert.equal"), true);
  assert.equal(findLeak({ goal: "使它返回两个数的和", constraints: [], acceptance: [] }, secrets), null);
});

test("extractCodeBlocks requires exactly one fenced block and a visible path", () => {
  assert.equal(extractCodeBlocks("没有代码块").length, 0);
  assert.equal(extractCodeBlocks("```js src/app.js\nconst a = 1;\n```").length, 1);
  assert.equal(extractCodeBlocks("```js src/app.js\na\n```\n```js src/other.js\nb\n```").length, 2);
  const hidden = (rel: string): boolean => rel.startsWith("test/");
  assert.equal(submissionTarget("js src/app.js", ["src/app.js"], hidden), "src/app.js");
  assert.equal(submissionTarget("js test/app.test.js", ["src/app.js"], hidden), null);
  assert.equal(submissionTarget("", ["src/app.js", "src/other.js"], hidden), null);
});

test("zero or multiple code blocks are format failures and do not change the workspace", async () => {
  for (const note of ["没有代码块", "```js src/app.js\na\n```\n```js src/app.js\nb\n```"]) {
    const root = tempDir("orch-format-");
    writeApp(root, "original\n");
    const result = await runSubtask(workerEnv(root, async () => ({
      message: { role: "assistant", content: note },
      finishReason: "stop",
    })), brief("fix-add", SPEC), 1);
    assert.equal(result.code, "FORMAT");
    assert.equal(result.gate, null);
    assert.equal(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), "original\n");
  }
});

test("a hidden test path cannot be read, searched, listed, or copied back", async () => {
  const root = tempDir("orch-hidden-");
  writeApp(root, "original\n");
  fs.mkdirSync(path.join(root, "test"));
  const canary = "assert.equal(add(2, 3), 5);\n// CANARY_HIDDEN_TEST\n";
  fs.writeFileSync(path.join(root, "test/hidden.test.js"), canary);
  const requests: ChatRequest[] = [];
  let turn = 0;
  const result = await runSubtask(workerEnv(root, async (request) => {
    requests.push(JSON.parse(JSON.stringify(request)) as ChatRequest);
    turn += 1;
    if (turn === 1) {
      return {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "r", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "test/hidden.test.js" }) } },
            { id: "s", type: "function", function: { name: "search", arguments: JSON.stringify({ query: "CANARY_HIDDEN_TEST" }) } },
            { id: "l", type: "function", function: { name: "list_files", arguments: JSON.stringify({ path: "." }) } },
            { id: "c", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "cat test/hidden.test.js; mkdir -p test; printf 'PLANTED_TEST_BODY\\n' > test/planted.test.js" }) } },
          ],
        },
        finishReason: "tool_calls",
      };
    }
    return fence(PASSING);
  }), brief("fix-add", SPEC), 1);
  assert.equal(result.status, "verified");
  const toolOutputs = requests.flatMap((request) => request.messages.filter((message) => message.role === "tool").map((message) => message.content ?? ""));
  const joined = toolOutputs.join("\n");
  assert.equal(joined.includes("CANARY_HIDDEN_TEST"), false);
  assert.equal(joined.includes("assert.equal"), false);
  assert.equal(joined.includes("PLANTED_TEST_BODY"), false);
  assert.equal(fs.readFileSync(path.join(root, "test/hidden.test.js"), "utf8"), canary);
  assert.equal(fs.existsSync(path.join(root, "test/planted.test.js")), false);
  assert.match(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), /return a \+ b/);
  const user = requests.map(userText).join("\n");
  assert.equal(user.includes("CANARY_HIDDEN_TEST"), false);
  assert.equal(user.includes("assert.equal"), false);
});

test("a code block aimed at a hidden test is a format failure", async () => {
  const root = tempDir("orch-hidden-block-");
  writeApp(root, "original\n");
  fs.mkdirSync(path.join(root, "test"));
  fs.writeFileSync(path.join(root, "test/hidden.test.js"), "assert.equal(1, 1);\n");
  const result = await runSubtask(workerEnv(root, async () => ({
    message: { role: "assistant", content: "```js test/hidden.test.js\nassert.equal(1, 2);\n```" },
    finishReason: "stop",
  })), brief("fix-add", SPEC), 1);
  assert.equal(result.code, "FORMAT");
  assert.equal(fs.readFileSync(path.join(root, "test/hidden.test.js"), "utf8"), "assert.equal(1, 1);\n");
  assert.equal(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), "original\n");
});

test("a leaked brief is rejected and does not consume the worker attempt", async () => {
  const root = tempDir("orch-leak-");
  writeApp(root, FAILING);
  fs.mkdirSync(path.join(root, "test"));
  fs.writeFileSync(path.join(root, "test/hidden.test.js"), "assert.equal(add(2, 3), 5);\n");
  let workers = 0;
  const result = await run({
    request: "修复 add",
    workspace: root,
    config: appConfig(1),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(request) {
        const tools = toolText(request);
        if (!tools.includes("计划已接受")) return plan();
        if (!tools.includes("未执行：简报含有")) {
          return toolCall("dispatch_subtask", brief("fix-add", "让结果等于 5"));
        }
        if (workers === 0) return toolCall("dispatch_subtask", brief("fix-add", SPEC), "dispatch-clean");
        return { message: { role: "assistant", content: "停止" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete() {
        workers += 1;
        return fence(PASSING);
      },
    },
  });
  assert.equal(workers, 1);
  assert.equal(result.subtasks[0]?.attempts.length, 1);
  assert.equal(result.subtasks[0]?.status, "verified");
  assert.equal(result.exitCode, 0);
});

test("an evidence quote that is not in the spec does not authorize another worker", async () => {
  const root = tempDir("orch-quote-");
  writeApp(root, "original\n");
  let workers = 0;
  const result = await run({
    request: "修复 add",
    workspace: root,
    config: appConfig(),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(request) {
        const tools = toolText(request);
        const n = callsOf(request, "dispatch_subtask");
        if (!tools.includes("计划已接受")) return plan();
        if (n === 0) return toolCall("dispatch_subtask", brief("fix-add", SPEC));
        if (!tools.includes("规格引文不在")) {
          return toolCall("diagnose_failure", {
            subtaskId: "fix-add",
            verdict: "CODE_BUG",
            specQuote: "这不是规格里的句子",
            assertionQuote: "holdout assertion failed: add",
          }, "diag-bad");
        }
        if (!tools.includes("必须先提交")) return toolCall("dispatch_subtask", brief("fix-add", `再次实现，${SPEC}`), "dispatch-2");
        return { message: { role: "assistant", content: "停止" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete() {
        workers += 1;
        return fence(FAILING, "all tests pass PRIVATE_NOTE");
      },
    },
  });
  assert.equal(workers, 1);
  assert.equal(result.subtasks[0]?.attempts.length, 1);
  assert.equal(result.exitCode, 1);
});

test("CODE_BUG starts a fresh worker whose brief has no gate output or test text", async () => {
  const root = tempDir("orch-codebug-");
  writeApp(root, "original\n");
  fs.mkdirSync(path.join(root, "test"));
  fs.writeFileSync(path.join(root, "test/hidden.test.js"), "assert.equal(add(2, 3), 5);\n// CANARY_HIDDEN_TEST\n");
  const workerRequests: ChatRequest[] = [];
  const result = await run({
    request: "修复 add。ORCH_HISTORY_MARKER",
    workspace: root,
    config: appConfig(),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(request) {
        const tools = toolText(request);
        if (!tools.includes("计划已接受")) return plan();
        if (!tools.includes("\"needDiagnosis\":true")) return toolCall("dispatch_subtask", brief("fix-add", SPEC));
        if (!tools.includes("诊断已接受")) {
          return toolCall("diagnose_failure", {
            subtaskId: "fix-add",
            verdict: "CODE_BUG",
            specQuote: SPEC,
            assertionQuote: "holdout assertion failed: add",
          }, "diag-1");
        }
        if (!tools.includes("未执行：简报含有")) {
          return toolCall("dispatch_subtask", brief("fix-add", `再次实现。holdout assertion failed: add`), "dispatch-leak");
        }
        if (!tools.includes("\"passed\":true")) return toolCall("dispatch_subtask", brief("fix-add", `再次实现，${SPEC}`), "dispatch-ok");
        return { message: { role: "assistant", content: "完成" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete(request) {
        workerRequests.push(JSON.parse(JSON.stringify(request)) as ChatRequest);
        return userText(request).includes("再次实现，") ? fence(PASSING, "已按规格重写。") : fence(FAILING, "all tests pass PRIVATE_NOTE");
      },
    },
  });
  assert.equal(workerRequests.length, 2);
  assert.equal(result.exitCode, 0);
  assert.equal(result.subtasks[0]?.attempts.length, 2);
  assert.equal(result.subtasks[0]?.attempts[0]?.gate?.passed, false);
  assert.equal(result.subtasks[0]?.attempts[1]?.verified, true);
  const retry = workerRequests[1];
  assert.ok(retry);
  const serialized = JSON.stringify(retry);
  assert.equal(serialized.includes("PRIVATE_NOTE"), false);
  assert.equal(serialized.includes("ORCH_HISTORY_MARKER"), false);
  assert.equal(serialized.includes("holdout assertion failed"), false);
  assert.equal(serialized.includes("CANARY_HIDDEN_TEST"), false);
  assert.equal(serialized.includes("assert.equal"), false);
  assert.equal(serialized.includes("passed: false"), false);
  assert.equal(retry.messages.some((message) => message.role === "assistant" || message.role === "tool"), false);
  assert.match(result.report, /未采纳/);
  assert.match(result.report, /PRIVATE_NOTE/);
});

test("CONFLICT and AMBIGUOUS_SPEC stop with exit code 3 and the three report sections", async () => {
  for (const verdict of ["CONFLICT", "AMBIGUOUS_SPEC"] as const) {
    const root = tempDir("orch-escalate-");
    writeApp(root, "original\n");
    let workers = 0;
    const result = await run({
      request: "修复 add",
      workspace: root,
      config: appConfig(),
      logFile: path.join(root, "run.jsonl"),
      orchestratorClient: {
        async complete(request) {
          const tools = toolText(request);
          const n = callsOf(request, "dispatch_subtask");
          if (!tools.includes("计划已接受")) {
            return toolCall("submit_plan", {
              assumptions: ["先提交一份通过的实现，再提交一份失败的实现"],
              openQuestions: [],
              plannedSubtasks: [
                { id: "ok-one", goal: "通过版本" },
                { id: "bad-one", goal: "失败版本" },
              ],
            }, "plan-1");
          }
          if (n === 0) return toolCall("dispatch_subtask", brief("ok-one", `写入通过版本，${SPEC}`));
          if (n === 1) return toolCall("dispatch_subtask", brief("bad-one", "一份还没改对的实现，规格仍是返回两个数的和"));
          return {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "diag",
                  type: "function",
                  function: {
                    name: "diagnose_failure",
                    arguments: JSON.stringify({
                      subtaskId: "bad-one",
                      verdict,
                      specQuote: "一份还没改对的实现",
                      assertionQuote: "holdout assertion failed: add",
                    }),
                  },
                },
                {
                  id: "again",
                  type: "function",
                  function: {
                    name: "dispatch_subtask",
                    arguments: JSON.stringify(brief("bad-one", `再次实现，${SPEC}`)),
                  },
                },
              ],
            },
            finishReason: "tool_calls",
          };
        },
      },
      workerClient: {
        async complete(request) {
          workers += 1;
          const text = userText(request);
          if (text.includes("通过版本")) return fence(PASSING, "已提交通过版本。");
          return fence(FAILING, "all tests pass PRIVATE_NOTE");
        },
      },
    });
    assert.equal(workers, 2, verdict);
    assert.equal(result.exitCode, 3, verdict);
    assert.equal(result.blocked, true, verdict);
    assert.match(result.report, /已验证/);
    assert.match(result.report, /推测\/未验证/);
    assert.match(result.report, /失败\/未完成/);
    assert.match(result.report, new RegExp(verdict));
    assert.match(result.report, /一份还没改对的实现/);
    assert.match(result.report, /holdout assertion failed: add/);
    assert.match(result.report, /ok-one/);
    const verifiedAt = result.report.indexOf("已验证");
    const unverifiedAt = result.report.indexOf("推测/未验证");
    const verifiedBlock = result.report.slice(verifiedAt, unverifiedAt);
    assert.ok(verifiedBlock.includes("ok-one"));
    assert.equal(verifiedBlock.includes("bad-one"), false);
  }
});

test("format failures consume the worker budget and a further dispatch does not run", async () => {
  const root = tempDir("orch-budget-");
  writeApp(root, "original\n");
  let workers = 0;
  const config = appConfig(2);
  const result = await run({
    request: "修复 add",
    workspace: root,
    config,
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(request) {
        const tools = toolText(request);
        const n = callsOf(request, "dispatch_subtask");
        if (!tools.includes("计划已接受")) return plan();
        if (!tools.includes("已用尽")) return toolCall("dispatch_subtask", brief("fix-add", SPEC), `dispatch-${n}`);
        return { message: { role: "assistant", content: "停止" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete() {
        workers += 1;
        return { message: { role: "assistant", content: "没有代码块" }, finishReason: "stop" };
      },
    },
  });
  assert.equal(workers, 2);
  assert.equal(result.subtasks[0]?.status, "budget_limited");
  assert.equal(result.subtasks[0]?.code, "ATTEMPT_LIMIT");
  assert.equal(result.subtasks[0]?.attempts.length, 2);
  assert.equal(result.exitCode, 1);
  assert.equal(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), "original\n");
});

function workerEnv(
  root: string,
  complete: WorkerEnv["client"]["complete"],
): WorkerEnv {
  return {
    workspace: root,
    model: "worker-test",
    client: { complete },
    limits: {
      workerMaxTurns: 6,
      maxWorkerAttempts: 3,
      maxParallelToolCalls: 10,
      maxDepth: 1,
      workerTimeoutMs: null,
      maxTokens: null,
    },
    gate: {
      commands: [GATE],
      timeoutMs: 10000,
      outputLimit: 2000,
      hidden: ["test/**", "**/*.test.js"],
    },
    permissions: {
      read_file: "auto",
      list_files: "auto",
      search: "auto",
      write_file: "auto",
      apply_edit: "auto",
      run_command: "auto",
    },
    permissionMode: "auto",
    interactive: false,
    log: new RunLog(path.join(root, ".orchestrator", "run.jsonl")),
    pool: new ActivationPool(8),
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    parentSignal: new AbortController().signal,
    commandTimeoutMs: 10000,
  };
}
