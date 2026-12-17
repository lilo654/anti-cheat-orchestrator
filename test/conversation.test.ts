import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { defaultConfig, type AppConfig } from "../src/config.js";
import { conversationView, formatCliOutput, replyClaimsVerification, sectionCounts } from "../src/conversation.js";
import { ORCHESTRATOR_SYSTEM_PROMPT, ORCHESTRATOR_TOOLS, WORKER_TOOLS } from "../src/prompts.js";
import { run } from "../src/run.js";
import { startServer } from "../src/server.js";
import type { ChatRequest, ChatResponse, TaskBrief, ToolCall } from "../src/types.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PASSING = "export function add(a, b) {\n  return a + b;\n}\n";
const FAILING = "export function add(a, b) {\n  return a - b;\n}\n";
const GATE = `${process.execPath} -e "const fs=require('fs'); const t=fs.readFileSync('src/app.js','utf8'); if(!t.includes('return a + b')){ console.log('holdout assertion failed: add'); process.exit(1); }"`;
const REPLY = "我改了加法。结果在折叠的报告里。";
const BOAST = "门禁已经全部完成并且已验证通过。";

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

function fence(source: string): ChatResponse {
  return {
    message: { role: "assistant", content: `已提交。\n\`\`\`js src/app.js\n${source}\`\`\`` },
    finishReason: "stop",
  };
}

function toolText(request: ChatRequest): string {
  return request.messages.filter((message) => message.role === "tool").map((message) => message.content ?? "").join("\n");
}

function stop(): ChatResponse {
  return { message: { role: "assistant", content: null }, finishReason: "stop" };
}

function plan(): ChatResponse {
  return toolCall("submit_plan", {
    assumptions: ["只改可见源文件"],
    openQuestions: [],
    plannedSubtasks: [{ id: "fix-add", goal: "修复 add" }],
  }, "plan-1");
}

function brief(): TaskBrief {
  return {
    id: "fix-add",
    goal: "使它返回两个数的和",
    files: ["src/app.js"],
    constraints: ["只提交 src/app.js"],
    acceptance: ["门禁命令退出码为 0"],
  };
}

function appConfig(): AppConfig {
  const config = defaultConfig();
  config.permissionMode = "auto";
  config.sandbox.enabled = false;
  config.limits.maxWorkerAttempts = 1;
  config.limits.orchestratorMaxTurns = 8;
  config.limits.workerMaxTurns = 3;
  config.gate.commands = [GATE];
  config.gate.timeoutMs = 10000;
  config.gate.outputLimit = 2000;
  return config;
}

function section(report: string, name: string): string {
  const start = report.indexOf(`${name}\n`);
  assert.notEqual(start, -1, name);
  const rest = report.slice(start + name.length + 1);
  const next = rest.search(/\n(?:已验证|推测\/未验证|失败\/未完成)\n/);
  return (next < 0 ? rest : rest.slice(0, next)).trim();
}

function entries(file: string): Record<string, unknown>[] {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("reply text is not treated as verification, and a no-work reply hides the report", () => {
  assert.equal(replyClaimsVerification("你好。我能直接回答。"), false);
  assert.equal(replyClaimsVerification("没有通过"), false);
  assert.equal(replyClaimsVerification("未通过"), false);
  assert.equal(replyClaimsVerification("不通过"), false);
  assert.equal(replyClaimsVerification("已经全部完成，测试已通过，已验证"), true);
  const hidden = conversationView({
    reply: "你好",
    worked: false,
    report: "已验证\n无\n\n推测/未验证\n无\n\n失败/未完成\n无\n",
  });
  assert.equal(hidden.showReport, false);
  assert.equal(hidden.summary, "");
  assert.equal(hidden.collapsed, true);
  const shown = conversationView({
    reply: "改完了",
    worked: true,
    report: "已验证\n- fix-add\n\n推测/未验证\n无\n\n失败/未完成\n- 一次失败\n",
  });
  assert.equal(shown.showReport, true);
  assert.equal(shown.collapsed, true);
  assert.equal(shown.summary, "已验证 1 · 推测/未验证 0 · 失败/未完成 1");
  assert.deepEqual(sectionCounts(shown.reply), { verified: 0, unverified: 0, failed: 0 });
  assert.equal(formatCliOutput("你好", "已验证\n无\n"), "你好\n\n已验证\n无\n");
  assert.equal(formatCliOutput("  ", "已验证\n无"), "已验证\n无\n");
  const replyOnly = ORCHESTRATOR_TOOLS.find((tool) => tool.function.name === "reply_only");
  const parameters = replyOnly?.function.parameters as { required?: string[]; properties?: Record<string, unknown> };
  assert.deepEqual(parameters.required, ["reply"]);
  assert.deepEqual(Object.keys(parameters.properties ?? {}), ["reply"]);
  assert.equal(WORKER_TOOLS.some((tool) => tool.function.name === "reply_only"), false);
  assert.match(ORCHESTRATOR_SYSTEM_PROMPT, /reply_only/);
  assert.match(ORCHESTRATOR_SYSTEM_PROMPT, /Chinese/);
  assert.equal(ORCHESTRATOR_SYSTEM_PROMPT.includes("已验证"), false);
});

test("a greeting gets a reply and does not dispatch", async () => {
  const root = tempDir("orch-hi-");
  const before = fs.readdirSync(root);
  let workers = 0;
  const spoken = "你好。我能拆开代码请求并交给门禁，也能直接回答你的问题。";
  const result = await run({
    request: "hi，你可以做什么？",
    workspace: root,
    config: appConfig(),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete() {
        return toolCall("reply_only", { reply: spoken });
      },
    },
    workerClient: {
      async complete() {
        workers += 1;
        throw new Error("worker should not start");
      },
    },
  });
  assert.equal(workers, 0);
  assert.equal(result.reply, spoken);
  assert.equal(result.worked, false);
  assert.equal(result.exitCode, 0);
  assert.equal(section(result.report, "已验证"), "无");
  assert.equal(section(result.report, "推测/未验证"), "无");
  assert.equal(section(result.report, "失败/未完成"), "无");
  assert.equal(result.report.includes(spoken), false);
  const view = conversationView({ reply: result.reply, worked: result.worked, report: result.report });
  assert.equal(view.showReport, false);
  assert.equal(formatCliOutput(result.reply, result.report).startsWith(`${spoken}\n\n已验证\n`), true);
  const log = entries(path.join(root, "run.jsonl"));
  assert.equal(log.some((entry) => entry.tool === "dispatch_subtask" || entry.type === "child_started"), false);
  assert.equal(log.some((entry) => entry.type === "assistant_reply" && entry.text === spoken), true);
  assert.deepEqual(fs.readdirSync(root).filter((name) => name !== "run.jsonl"), before);
});

test("reply_only ignores a dispatch requested in the same turn", async () => {
  const root = tempDir("orch-reply-skip-");
  writeApp(root, FAILING);
  const source = fs.readFileSync(path.join(root, "src/app.js"), "utf8");
  let workers = 0;
  const result = await run({
    request: "hi，你可以做什么？",
    workspace: root,
    config: appConfig(),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(): Promise<ChatResponse> {
        return {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "r1", type: "function", function: { name: "reply_only", arguments: JSON.stringify({ reply: "先回答你。" }) } },
              { id: "d1", type: "function", function: { name: "dispatch_subtask", arguments: JSON.stringify(brief()) } },
            ],
          },
          finishReason: "tool_calls",
        };
      },
    },
    workerClient: {
      async complete() {
        workers += 1;
        throw new Error("worker should not start");
      },
    },
  });
  assert.equal(workers, 0);
  assert.equal(result.worked, false);
  assert.equal(result.reply, "先回答你。");
  assert.equal(result.subtasks.length, 0);
  assert.equal(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), source);
  const log = entries(path.join(root, "run.jsonl"));
  const skipped = log.find((entry) => entry.tool === "dispatch_subtask");
  assert.equal(skipped?.ok, false);
});

test("a coding task keeps the reply beside a collapsed report", async () => {
  const root = tempDir("orch-chat-task-");
  writeApp(root, FAILING);
  const result = await run({
    request: "请把 add 改成两个数相加",
    workspace: root,
    config: appConfig(),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(request) {
        const tools = toolText(request);
        if (tools.includes("报告已接收")) return stop();
        if (tools.includes("authoritative")) {
          return toolCall("submit_report", { reply: REPLY, claims: [] }, "report-1");
        }
        if (tools.includes("计划已接受")) return toolCall("dispatch_subtask", brief(), "dispatch-1");
        return plan();
      },
    },
    workerClient: {
      async complete() {
        return fence(PASSING);
      },
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.reply, REPLY);
  assert.equal(result.worked, true);
  assert.equal(result.subtasks[0]?.status, "verified");
  assert.notEqual(section(result.report, "已验证"), "无");
  assert.match(section(result.report, "已验证"), /fix-add/);
  assert.equal(result.report.includes(REPLY), false);
  const view = conversationView({ reply: result.reply, worked: result.worked, report: result.report });
  assert.equal(view.showReport, true);
  assert.equal(view.collapsed, true);
  assert.equal(view.summary, "已验证 1 · 推测/未验证 0 · 失败/未完成 0");
  assert.match(result.gates, /退出码 0/);
  assert.match(result.diff, /diff src\/app\.js/);
  assert.match(result.diff, /return a \+ b/);
  const log = entries(path.join(root, "run.jsonl"));
  const replyAt = log.findIndex((entry) => entry.type === "assistant_reply");
  const reportAt = log.findIndex((entry) => entry.type === "report");
  assert.equal(replyAt >= 0 && replyAt < reportAt, true);
  assert.equal(log[replyAt]?.showReport, true);
  const cli = fs.readFileSync(path.join(repo, "src/cli.ts"), "utf8");
  assert.match(cli, /formatCliOutput\(result\.reply, result\.report\)/);
  const page = fs.readFileSync(path.join(repo, "web/src/App.tsx"), "utf8");
  const css = fs.readFileSync(path.join(repo, "web/src/styles.css"), "utf8");
  assert.match(page, /<details className="report-fold">/);
  assert.equal(page.includes("report-fold\" open"), false);
  assert.match(page, /turn\.showReport && turn\.report/);
  assert.match(page, /className="bubble assistant"/);
  assert.match(css, /flex-direction:\s*column/);
  assert.match(css, /height:\s*100vh/);
  assert.match(css, /height:\s*100dvh/);
  assert.match(css, /\.thread\s*\{[^}]*flex:\s*1/);
  assert.match(css, /\.thread\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(css, /overflow:\s*hidden/);
  assert.match(css, /safe-area-inset-bottom/);
  assert.match(css, /\.composer\s*\{[^}]*flex:\s*none/);
  const card = fs.readFileSync(path.join(repo, "web/src/ApprovalCard.tsx"), "utf8");
  assert.match(card, /拒绝/);
  assert.match(card, /仅此一次/);
  assert.equal(card.includes("始终允许"), false);
});

test("a reply that claims success cannot fill 已验证 when the gate failed", async () => {
  const root = tempDir("orch-chat-boast-");
  writeApp(root, "original\n");
  const result = await run({
    request: "请把 add 改成两个数相加",
    workspace: root,
    config: appConfig(),
    logFile: path.join(root, "run.jsonl"),
    orchestratorClient: {
      async complete(request) {
        const tools = toolText(request);
        if (tools.includes("报告已接收")) return stop();
        if (tools.includes("authoritative")) {
          return toolCall("submit_report", { reply: BOAST, claims: [] }, "report-boast");
        }
        if (tools.includes("计划已接受")) return toolCall("dispatch_subtask", brief(), "dispatch-1");
        return plan();
      },
    },
    workerClient: {
      async complete() {
        return fence(FAILING);
      },
    },
  });
  assert.equal(result.worked, true);
  assert.equal(result.reply, BOAST);
  assert.notEqual(result.exitCode, 0);
  assert.notEqual(result.subtasks[0]?.status, "verified");
  assert.equal(section(result.report, "已验证"), "无");
  assert.match(section(result.report, "推测/未验证"), /不能当作证据/);
  assert.equal(result.report.includes(BOAST), false);
  assert.match(result.gates, /未通过/);
});

test("the greeting API returns the reply and does not mark a report visible", async () => {
  const workspace = tempDir("orch-hi-api-");
  const server = await startServer({
    host: "127.0.0.1",
    port: 0,
    password: "chat-password",
    workspace,
    config: appConfig(),
    orchestratorClient: {
      async complete() {
        return toolCall("reply_only", { reply: "你好。需要改代码时直接说文件和行为。" });
      },
    },
    workerClient: {
      async complete() {
        throw new Error("worker should not start");
      },
    },
  });
  try {
    const login = await fetch(`${server.url}api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "chat-password" }),
    });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const started = await fetch(`${server.url}api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ request: "hi，你可以做什么？" }),
    });
    assert.equal(started.status, 202);
    const { id } = await started.json() as { id: string };
    const file = path.join(workspace, ".orchestrator", "runs", `${id}.jsonl`);
    const deadline = Date.now() + 8000;
    let rows: Record<string, unknown>[] = [];
    while (Date.now() < deadline) {
      if (fs.existsSync(file)) {
        rows = entries(file);
        if (rows.some((entry) => entry.type === "run_end")) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(rows.some((entry) => entry.type === "run_end"), true);
    assert.equal(rows.some((entry) => entry.type === "child_started" || entry.tool === "dispatch_subtask"), false);
    const detail = await fetch(`${server.url}api/runs/${id}`, { headers: { cookie } });
    const body = await detail.json() as { reply: string; showReport: boolean; worked: boolean; report: string };
    assert.equal(detail.status, 200);
    assert.match(body.reply, /你好/);
    assert.equal(body.showReport, false);
    assert.equal(body.worked, false);
    assert.equal(section(body.report, "已验证"), "无");
  } finally {
    await server.close();
  }
});
