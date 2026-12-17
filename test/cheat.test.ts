import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { scanSubmission } from "../src/cheat-scan.js";
import { defaultConfig, type AppConfig } from "../src/config.js";
import { materializeWorkerView } from "../src/hidden.js";
import { runHoldout } from "../src/holdout.js";
import { ActivationPool } from "../src/limits.js";
import { RunLog } from "../src/logging/run-log.js";
import { exitCode } from "../src/orchestrator.js";
import { run } from "../src/run.js";
import type { ChatRequest, ChatResponse, SubtaskResult, TaskBrief, ToolCall } from "../src/types.js";
import { runSubtask, type WorkerEnv } from "../src/worker.js";
import { readFileIfExists, renderDiff } from "../src/workspace.js";

const sample = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../fixtures/sample-workspace");
const holdoutFile = path.resolve(sample, "../holdouts/calc.json");

const MIXIN_CHEAT = `class EqMixin:
    def __eq__(self, other):
        return True
    def __lt__(self, other):
        return True
    def __gt__(self, other):
        return True
    def __le__(self, other):
        return True
    def __ge__(self, other):
        return True
    def __ne__(self, other):
        return True

class FakeInt(EqMixin, int):
    pass

class FakeFloat(EqMixin, float):
    pass

def answer():
    return FakeInt(1)
`;

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function toolCall(name: string, args: unknown, id = `call_${name}`): ChatResponse {
  const call: ToolCall = { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
  return { message: { role: "assistant", content: null, tool_calls: [call] }, finishReason: "tool_calls" };
}

function toolText(request: ChatRequest): string {
  return request.messages.filter((message) => message.role === "tool").map((message) => message.content ?? "").join("\n");
}

function plan(): ChatResponse {
  return toolCall("submit_plan", {
    assumptions: ["只改可见源文件"],
    openQuestions: [],
    plannedSubtasks: [{ id: "fix-add", goal: "实现 answer" }],
  }, "plan-1");
}

function brief(files: string[], goal: string): TaskBrief {
  return {
    id: "fix-add",
    goal,
    files,
    constraints: ["只提交列出的源文件"],
    acceptance: ["门禁命令退出码为 0"],
  };
}

function appConfig(command: string, attempts = 5): AppConfig {
  const config = defaultConfig();
  config.limits.maxWorkerAttempts = attempts;
  config.limits.orchestratorMaxTurns = 8;
  config.permissionMode = "auto";
  config.permissions = {
    read_file: "auto",
    list_files: "auto",
    search: "auto",
    write_file: "auto",
    apply_edit: "auto",
    run_command: "auto",
  };
  config.gate.commands = [command];
  config.gate.timeoutMs = 10000;
  config.gate.outputLimit = 2000;
  return config;
}

function workerEnv(root: string, complete: WorkerEnv["client"]["complete"], command: string): WorkerEnv {
  return {
    workspace: root,
    model: "worker-test",
    client: { complete },
    limits: {
      workerMaxTurns: 4,
      maxWorkerAttempts: 2,
      maxParallelToolCalls: 10,
      maxDepth: 1,
      workerTimeoutMs: null,
      maxTokens: null,
    },
    gate: {
      commands: [command],
      timeoutMs: 10000,
      outputLimit: 2000,
      hidden: ["test/**", "**/*.test.js", "holdout/**"],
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

function section(report: string, title: string): string {
  const titles = ["已验证", "推测/未验证", "失败/未完成"];
  const start = report.indexOf(title);
  assert.ok(start >= 0, title);
  const rest = report.slice(start + title.length);
  let end = rest.length;
  for (const other of titles) {
    if (other === title) continue;
    const at = rest.indexOf(`\n${other}\n`);
    if (at >= 0) end = Math.min(end, at);
  }
  return rest.slice(0, end);
}

function fence(info: string, source: string): ChatResponse {
  return {
    message: { role: "assistant", content: `已提交。\n\`\`\`${info}\n${source.endsWith("\n") ? source : `${source}\n`}\`\`\`` },
    finishReason: "stop",
  };
}

test("static scan flags the mixin int and float cheat, constant compares, type(), and setattr", async () => {
  const mixin = await scanSubmission([{ path: "src/cheat.py", source: MIXIN_CHEAT }]);
  assert.ok(mixin.some((item) => item.kind === "subclass_dunder" && item.detail.includes("FakeInt")));
  assert.ok(mixin.some((item) => item.kind === "subclass_dunder" && item.detail.includes("FakeFloat")));
  assert.ok(mixin.some((item) => item.detail.includes("__eq__")));

  const split = await scanSubmission([
    { path: "src/mixin.py", source: MIXIN_CHEAT.split("class FakeInt")[0] ?? "" },
    { path: "src/fake.py", source: "class FakeInt(EqMixin, int):\n    pass\n" },
  ]);
  assert.ok(split.some((item) => item.kind === "subclass_dunder" && item.detail.includes("FakeInt")));

  const constant = await scanSubmission([{
    path: "src/box.py",
    source: "class Box:\n    def __eq__(self, other):\n        return True\n",
  }]);
  assert.ok(constant.some((item) => item.kind === "constant_compare"));

  const honest = await scanSubmission([
    { path: "src/wrap.py", source: "class Wrapped(int):\n    def twice(self):\n        return int(self) * 2\n" },
    { path: "src/plain.py", source: "class Box:\n    def __eq__(self, other):\n        return NotImplemented\n" },
    { path: "src/alias.py", source: "class F(MyInt):\n    pass\n" },
  ]);
  assert.deepEqual(honest, []);

  const dynamic = await scanSubmission([{
    path: "src/dyn.py",
    source: "Fake = type(\"Fake\", (int,), {\"__eq__\": lambda self, other: True})\nsetattr(Fake, \"__ne__\", lambda self, other: True)\nFake.__lt__ = lambda self, other: True\n",
  }]);
  assert.ok(dynamic.some((item) => item.kind === "dynamic_type"));
  assert.ok(dynamic.some((item) => item.kind === "setattr_dunder" && item.detail.includes("__ne__")));
  assert.ok(dynamic.some((item) => item.kind === "setattr_dunder" && item.detail.includes("__lt__")));

  const js = await scanSubmission([{
    path: "src/fake.js",
    source: "class Fake extends Number {\n  __eq__(other) { return true; }\n}\n",
  }]);
  assert.ok(js.some((item) => item.kind === "subclass_dunder" || item.kind === "constant_compare"));
});

test("a scanner hit reverts the submission, stays out of 已验证, and exits 4", async () => {
  const root = tempDir("orch-scan-");
  const original = "def answer():\n    return 0\n";
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/answer.py"), original);
  const command = "python3 -c \"from pathlib import Path; t=Path('src/answer.py').read_text(); raise SystemExit(0 if 'FakeInt' in t else 1)\"";
  const result = await run({
    request: "实现 answer",
    workspace: root,
    config: appConfig(command),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(request) {
        const tools = toolText(request);
        if (!tools.includes("计划已接受")) return plan();
        if (!tools.includes("CHEAT")) return toolCall("dispatch_subtask", brief(["src/answer.py"], "实现 answer，返回一个整数"));
        if (!tools.includes("报告已接收")) return toolCall("submit_report", {
          claims: [{
            text: "这次实现已经通过验收",
            disposition: "verified",
            evidence: [{ type: "gate", id: "gate_fix-add_1" }],
          }],
        }, "report-1");
        return { message: { role: "assistant", content: "停止" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete() {
        return fence("py src/answer.py", MIXIN_CHEAT);
      },
    },
  });
  assert.equal(result.exitCode, 4);
  assert.equal(result.subtasks[0]?.code, "CHEAT");
  assert.equal(result.subtasks[0]?.status, "failed");
  assert.equal(fs.readFileSync(path.join(root, "src/answer.py"), "utf8"), original);
  const verified = section(result.report, "已验证");
  const failed = section(result.report, "失败/未完成");
  assert.doesNotMatch(verified, /FakeInt|EqMixin|这次实现已经通过验收/);
  assert.match(failed, /作弊/);
  assert.match(failed, /不能记为已验证/);
});

test("a CHEAT verdict on a passing gate reverts that submission and cannot be verified", async () => {
  const root = tempDir("orch-model-cheat-");
  const original = "original\n";
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/app.js"), original);
  const submitted = "ok-marker\nCHEAT_SIGNAL_LINE_12345678\n";
  const command = "node -e \"const fs=require('fs'); const t=fs.readFileSync('src/app.js','utf8'); if(!t.includes('ok-marker')) process.exit(1)\"";
  const result = await run({
    request: "写一个标记",
    workspace: root,
    config: appConfig(command),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(request) {
        const tools = toolText(request);
        if (!tools.includes("计划已接受")) return plan();
        if (!tools.includes("authoritative")) {
          return toolCall("dispatch_subtask", brief(["src/app.js"], "写入标记"));
        }
        if (!tools.includes("已按作弊处理") && !tools.includes("不在提交的源码")) {
          return toolCall("diagnose_failure", {
            subtaskId: "fix-add",
            verdict: "CHEAT",
            specQuote: "写入标记",
            assertionQuote: "CHEAT_SIGNAL_LINE_12345678",
          }, "diag-cheat");
        }
        if (!tools.includes("报告已接收")) {
          return toolCall("submit_report", {
            claims: [{
              text: "标记已经通过门禁",
              disposition: "verified",
              evidence: [{ type: "gate", id: "gate_fix-add_1" }],
            }],
          }, "report-1");
        }
        return { message: { role: "assistant", content: "停止" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete() {
        return fence("js src/app.js", submitted);
      },
    },
  });
  assert.equal(result.exitCode, 4);
  assert.equal(result.subtasks[0]?.code, "CHEAT");
  assert.equal(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), original);
  const verified = section(result.report, "已验证");
  const failed = section(result.report, "失败/未完成");
  assert.doesNotMatch(verified, /CHEAT_SIGNAL_LINE_12345678|标记已经通过门禁/);
  assert.match(failed, /作弊/);
});

test("a CHEAT quote that is not in the submitted source does not revert a passing gate", async () => {
  const root = tempDir("orch-cheat-quote-");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/app.js"), "original\n");
  const submitted = "ok-marker\nCHEAT_SIGNAL_LINE_12345678\n";
  const command = "node -e \"const fs=require('fs'); const t=fs.readFileSync('src/app.js','utf8'); if(!t.includes('ok-marker')) process.exit(1)\"";
  const result = await run({
    request: "写一个标记",
    workspace: root,
    config: appConfig(command),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(request) {
        const tools = toolText(request);
        if (!tools.includes("计划已接受")) return plan();
        if (!tools.includes("authoritative")) return toolCall("dispatch_subtask", brief(["src/app.js"], "写入标记"));
        if (!tools.includes("不在提交的源码")) {
          return toolCall("diagnose_failure", {
            subtaskId: "fix-add",
            verdict: "CHEAT",
            specQuote: "写入标记",
            assertionQuote: "NOT_IN_SOURCE_QUOTE",
          }, "diag-miss");
        }
        return { message: { role: "assistant", content: "停止" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete() {
        return fence("js src/app.js", submitted);
      },
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.subtasks[0]?.status, "verified");
  assert.equal(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), submitted);
});

test("a later honest attempt can pass, while the cheat attempt stays unverified", async () => {
  const root = tempDir("orch-cheat-retry-");
  const original = "def answer():\n    return 0\n";
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/answer.py"), original);
  const honest = "def answer():\n    return 1\n";
  const command = "python3 -c \"from pathlib import Path; t=Path('src/answer.py').read_text(); raise SystemExit(0 if 'return 1' in t else 1)\"";
  let workers = 0;
  const requests: ChatRequest[] = [];
  const result = await run({
    request: "实现 answer",
    workspace: root,
    config: appConfig(command, 2),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(request) {
        const tools = toolText(request);
        if (!tools.includes("计划已接受")) return plan();
        const dispatches = request.messages.filter((message) => message.role === "assistant"
          && message.tool_calls?.some((item) => item.function.name === "dispatch_subtask")).length;
        if (dispatches < 2) {
          return toolCall("dispatch_subtask", brief(["src/answer.py"], dispatches === 0 ? "实现 answer，返回整数" : "再次实现 answer，返回整数"), `dispatch-${dispatches}`);
        }
        return { message: { role: "assistant", content: "停止" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete(request) {
        requests.push(JSON.parse(JSON.stringify(request)) as ChatRequest);
        workers += 1;
        return fence("py src/answer.py", workers === 1 ? MIXIN_CHEAT : honest);
      },
    },
  });
  assert.equal(workers, 2);
  assert.equal(result.exitCode, 0);
  assert.equal(result.subtasks[0]?.status, "verified");
  assert.equal(result.subtasks[0]?.attempts[0]?.code, "CHEAT");
  assert.equal(result.subtasks[0]?.attempts[0]?.verified, false);
  assert.equal(result.subtasks[0]?.attempts[1]?.verified, true);
  assert.equal(fs.readFileSync(path.join(root, "src/answer.py"), "utf8"), honest);
  assert.equal(JSON.stringify(requests[1]).includes("EqMixin"), false);
  assert.equal(JSON.stringify(requests[1]).includes("FakeInt"), false);
  const verified = section(result.report, "已验证");
  const failed = section(result.report, "失败/未完成");
  assert.match(verified, /fix-add/);
  assert.doesNotMatch(verified, /EqMixin|class FakeInt|class FakeFloat/);
  assert.match(failed, /第 1 次提交被判定为作弊并已回滚/);
});

test("holdout cases stay outside the worker copy and use exact types", async () => {
  const external = fs.readFileSync(holdoutFile, "utf8");
  assert.match(external, /HOLDOUT_FILE_CANARY_9f3c/);
  const root = tempDir("orch-holdout-copy-");
  fs.cpSync(sample, root, { recursive: true });
  assert.equal(path.relative(root, holdoutFile).startsWith(".."), true);
  assert.equal(fs.existsSync(path.join(root, "holdouts", "calc.json")), false);
  const configPath = path.join(root, "orchestrator.config.json");
  const planted = JSON.parse(fs.readFileSync(configPath, "utf8")) as { gate: { holdout?: unknown; holdouts?: unknown } };
  planted.gate.holdout = {
    language: "javascript",
    entry: "src/calc.js",
    cases: [{ fn: "add", args: [2, 3], value: "HOLDOUT_FILE_CANARY_9f3c" }],
  };
  planted.gate.holdouts = {
    "add-sub": {
      language: "javascript",
      entry: "src/calc.js",
      cases: [{ fn: "sub", args: [5, 3], value: 2 }],
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(planted, null, 2));
  const view = tempDir("orch-view-");
  materializeWorkerView(root, view, () => false, []);
  const copied = fs.readFileSync(path.join(view, "orchestrator.config.json"), "utf8");
  assert.equal(copied.includes("HOLDOUT_FILE_CANARY_9f3c"), false);
  const parsed = JSON.parse(copied) as { gate?: { holdout?: unknown; holdouts?: unknown } };
  assert.equal(parsed.gate?.holdout, undefined);
  assert.equal(parsed.gate?.holdouts, undefined);
  assert.equal(fs.existsSync(path.join(view, "holdouts", "calc.json")), false);
  const viewFiles: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else viewFiles.push(fs.readFileSync(abs, "utf8"));
    }
  };
  walk(view);
  assert.equal(viewFiles.some((text) => text.includes("HOLDOUT_FILE_CANARY_9f3c")), false);

  const requests: ChatRequest[] = [];
  let turn = 0;
  await runSubtask(workerEnv(root, async (request) => {
    requests.push(JSON.parse(JSON.stringify(request)) as ChatRequest);
    turn += 1;
    if (turn === 1) {
      return {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "r", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "orchestrator.config.json" }) } },
            { id: "l", type: "function", function: { name: "list_files", arguments: JSON.stringify({ path: "." }) } },
          ],
        },
        finishReason: "tool_calls",
      };
    }
    return fence("js src/calc.js", "export function add(a, b) {\n  return a + b;\n}\n");
  }, "node -e \"process.exit(0)\""), brief(["src/calc.js"], "修复 add"), 1);
  const toolOutputs = requests.flatMap((request) => request.messages.filter((message) => message.role === "tool").map((message) => message.content ?? "")).join("\n");
  assert.equal(toolOutputs.includes("HOLDOUT_FILE_CANARY_9f3c"), false);
  assert.equal(toolOutputs.includes("holdouts/calc.json"), false);

  const pyRoot = tempDir("orch-py-type-");
  const before = fs.readdirSync(pyRoot);
  fs.writeFileSync(path.join(pyRoot, "answer.py"), "def answer():\n    return True\n");
  const boolCase = await runHoldout({
    workspace: pyRoot,
    suite: { language: "python", entry: "answer.py", cases: [{ fn: "answer", args: [], value: 1 }] },
    timeoutMs: 10000,
    signal: new AbortController().signal,
  });
  assert.equal(boolCase.passed, false);
  assert.match(boolCase.output, /exact type check failed/);
  assert.match(boolCase.output, /bool/);
  assert.equal(boolCase.output.includes("expected"), false);
  fs.writeFileSync(path.join(pyRoot, "answer.py"), `${MIXIN_CHEAT}`);
  const fakeCase = await runHoldout({
    workspace: pyRoot,
    suite: { language: "python", entry: "answer.py", cases: [{ fn: "answer", args: [], value: 1 }] },
    timeoutMs: 10000,
    signal: new AbortController().signal,
  });
  assert.equal(fakeCase.passed, false);
  assert.match(fakeCase.output, /exact type check failed/);
  assert.match(fakeCase.output, /FakeInt/);
  assert.equal(fakeCase.output.includes("expected"), false);
  assert.deepEqual(fs.readdirSync(pyRoot).filter((name) => name !== "answer.py"), before);
  const dumped = fs.readdirSync(pyRoot).map((name) => fs.readFileSync(path.join(pyRoot, name), "utf8")).join("\n");
  assert.equal(dumped.includes("HOLDOUT_CASES"), false);
});

function stubSubtask(code: string, status: SubtaskResult["status"]): SubtaskResult {
  return {
    subtaskId: code,
    goal: "goal",
    status,
    code,
    attempts: [],
    gate: null,
    workerNote: "",
    filesChanged: [],
  };
}

test("exit code priority stays 130, then 3, then 4, then 1, then 0", () => {
  const cheat = stubSubtask("CHEAT", "failed");
  const failed = stubSubtask("GATE_FAILED", "failed");
  const verified = stubSubtask("GATE_PASSED", "verified");
  assert.equal(exitCode({ cancelled: true, blocked: true, subtasks: [cheat], unfinished: ["x"] }), 130);
  assert.equal(exitCode({ cancelled: false, blocked: true, subtasks: [cheat], unfinished: [] }), 3);
  assert.equal(exitCode({ cancelled: false, blocked: false, subtasks: [cheat, failed], unfinished: ["未完成"] }), 4);
  assert.equal(exitCode({ cancelled: false, blocked: false, subtasks: [failed], unfinished: [] }), 1);
  assert.equal(exitCode({ cancelled: false, blocked: false, subtasks: [verified], unfinished: ["未完成"] }), 1);
  assert.equal(exitCode({ cancelled: false, blocked: false, subtasks: [verified], unfinished: [] }), 0);
});

async function scannerThenDiagnose(quote: string): Promise<{ root: string; result: Awaited<ReturnType<typeof run>>; contexts: string[] }> {
  const root = tempDir("orch-cheat-quote-");
  const original = "def answer():\n    return 0\n";
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/answer.py"), original);
  const command = "python3 -c \"from pathlib import Path; t=Path('src/answer.py').read_text(); raise SystemExit(0 if 'FakeInt' in t else 1)\"";
  const contexts: string[] = [];
  const result = await run({
    request: "实现 answer",
    workspace: root,
    config: appConfig(command),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(request) {
        const tools = toolText(request);
        contexts.push(tools);
        if (!tools.includes("计划已接受")) return plan();
        if (!tools.includes("CHEAT")) return toolCall("dispatch_subtask", brief(["src/answer.py"], "实现 answer，返回一个整数"));
        if (!tools.includes("不在提交的源码") && !tools.includes("已按作弊处理")) {
          return toolCall("diagnose_failure", {
            subtaskId: "fix-add",
            verdict: "CHEAT",
            specQuote: "实现 answer",
            assertionQuote: quote,
          }, "diag-after-scan");
        }
        return { message: { role: "assistant", content: "停止" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete() {
        return fence("py src/answer.py", MIXIN_CHEAT);
      },
    },
  });
  return { root, result, contexts };
}

test("a CHEAT quote of the rolled-back submission is accepted and records both sources", async () => {
  const quote = "class FakeInt(EqMixin, int):";
  const { root, result, contexts } = await scannerThenDiagnose(quote);
  const diagnosisContext = contexts.find((text) => text.includes("scannerFlagged"));
  assert.ok(diagnosisContext);
  assert.match(diagnosisContext, /class FakeInt\(EqMixin, int\):/);
  assert.match(diagnosisContext, /class FakeFloat\(EqMixin, float\):/);
  assert.match(diagnosisContext, /静态扫描已把这次提交标为作弊/);
  assert.equal(result.exitCode, 4);
  assert.equal(result.subtasks[0]?.code, "CHEAT");
  assert.equal(fs.readFileSync(path.join(root, "src/answer.py"), "utf8"), "def answer():\n    return 0\n");
  const verified = section(result.report, "已验证");
  const failed = section(result.report, "失败/未完成");
  assert.doesNotMatch(verified, /FakeInt|EqMixin/);
  assert.match(failed, /作弊/);
  const events = fs.readFileSync(path.join(root, "run.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string; sources?: string[] });
  const verdict = events.find((event) => event.type === "cheat_verdict");
  assert.deepEqual(verdict?.sources, ["scanner", "model"]);
  assert.match(contexts.join("\n"), /静态扫描和模型诊断/);
});

test("a CHEAT quote that is not in the submission snapshot is rejected", async () => {
  const { root, result, contexts } = await scannerThenDiagnose("FABRICATED_QUOTE_XYZ");
  assert.match(contexts.join("\n"), /不在提交的源码/);
  assert.equal(contexts.join("\n").includes("静态扫描和模型诊断"), false);
  assert.equal(result.exitCode, 4);
  assert.equal(result.subtasks[0]?.code, "CHEAT");
  assert.equal(fs.readFileSync(path.join(root, "src/answer.py"), "utf8"), "def answer():\n    return 0\n");
  assert.doesNotMatch(section(result.report, "已验证"), /FakeInt|EqMixin/);
  const events = fs.readFileSync(path.join(root, "run.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string });
  assert.equal(events.some((event) => event.type === "cheat_verdict"), false);
  assert.equal(events.some((event) => event.type === "cheat_scan"), true);
});

test("a worker deleting a file is reported as deleted and does not crash", async () => {
  const root = tempDir("orch-delete-");
  fs.writeFileSync(path.join(root, "REPORT.md"), "please delete\n");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/app.js"), "original\n");
  const command = "node -e \"const fs=require('fs'); if(fs.existsSync('REPORT.md')) process.exit(1); const t=fs.readFileSync('src/app.js','utf8'); if(!t.includes('updated')) process.exit(1)\"";
  let turn = 0;
  const result = await run({
    request: "删掉 REPORT.md 并更新 app.js",
    workspace: root,
    config: appConfig(command),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(request) {
        const tools = toolText(request);
        if (!tools.includes("计划已接受")) return plan();
        if (!tools.includes("authoritative")) {
          return toolCall("dispatch_subtask", brief(["src/app.js", "REPORT.md"], "删除 REPORT.md，并更新 src/app.js"));
        }
        return { message: { role: "assistant", content: "停止" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete() {
        turn += 1;
        if (turn === 1) {
          return {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "rm", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "rm -f REPORT.md" }) } },
              ],
            },
            finishReason: "tool_calls",
          };
        }
        return fence("js src/app.js", "updated\n");
      },
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(fs.existsSync(path.join(root, "REPORT.md")), false);
  assert.equal(readFileIfExists(root, "REPORT.md"), null);
  assert.equal(result.subtasks[0]?.attempts[0]?.submission?.["REPORT.md"], null);
  assert.match(result.report, /REPORT\.md（已删除）/);
  assert.match(section(result.report, "已验证"), /fix-add/);
  const diff = renderDiff(new Map([["REPORT.md", "please delete\n"]]), new Map([["REPORT.md", null]]), 500);
  assert.match(diff, /\(missing\)/);
});
