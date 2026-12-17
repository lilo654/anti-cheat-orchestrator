import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { defaultConfig, type AppConfig } from "../src/config.js";
import { startServer, type RunningServer } from "../src/server.js";
import type { ChatRequest, ChatResponse, ToolCall } from "../src/types.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
const webIndex = path.join(repo, "web", "dist", "index.html");

function tempDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ui-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "app.js"), "export function add(a, b) { return a - b; }\n");
  return root;
}

function tool(name: string, args: unknown, id = name): ChatResponse {
  const call: ToolCall = { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
  return { message: { role: "assistant", content: null, tool_calls: [call] }, finishReason: "tool_calls" };
}

function askConfig(): AppConfig {
  const config = defaultConfig();
  config.permissionMode = "ask";
  config.sandbox.enabled = false;
  config.gate.commands = ["node -e \"process.exit(0)\""];
  config.gate.timeoutMs = 5000;
  config.limits.orchestratorMaxTurns = 6;
  config.limits.workerMaxTurns = 4;
  config.limits.maxWorkerAttempts = 1;
  return config;
}

function cookieFrom(res: Response): string {
  const raw = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  const line = raw[0] ?? res.headers.get("set-cookie") ?? "";
  return line.split(";")[0] ?? "";
}

async function login(base: string, password: string): Promise<string> {
  const res = await fetch(`${base}api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  assert.equal(res.status, 200);
  const cookie = cookieFrom(res);
  assert.match(cookie, /^orch_session=/);
  assert.match(res.headers.get("set-cookie") ?? "", /HttpOnly/i);
  return cookie;
}

async function readSse(
  res: Response,
  onEvent: (entry: Record<string, unknown>, all: Record<string, unknown>[]) => Promise<boolean> | boolean,
): Promise<Record<string, unknown>[]> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("no body");
  const decoder = new TextDecoder();
  let buf = "";
  const all: Record<string, unknown>[] = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    while (true) {
      const idx = buf.indexOf("\n\n");
      if (idx < 0) break;
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const data = raw.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
      if (!data) continue;
      const entry = JSON.parse(data) as Record<string, unknown>;
      all.push(entry);
      if (await onEvent(entry, all)) {
        await reader.cancel();
        return all;
      }
    }
  }
  return all;
}

function entries(file: string): Record<string, unknown>[] {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitFor(file: string, pred: (rows: Record<string, unknown>[]) => boolean): Promise<Record<string, unknown>[]> {
  const deadline = Date.now() + 8_000;
  let last: Record<string, unknown>[] = [];
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      last = entries(file);
      if (pred(last)) return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.fail(`timed out waiting for ${file}\n${JSON.stringify(last)}`);
}

test("serve refuses to start without a password", () => {
  const env = { ...process.env };
  delete env.ORCH_UI_PASSWORD;
  const child = spawnSync(process.execPath, [cli, "serve", "--port", "0"], { env, encoding: "utf8" });
  assert.equal(child.status, 2);
  assert.match(child.stdout, /ORCH_UI_PASSWORD/);
});

test("the API requires a session and cannot mark a run verified", async () => {
  const workspace = tempDir();
  const server = await startServer({
    host: "127.0.0.1",
    port: 0,
    password: "correct-horse",
    workspace,
    config: askConfig(),
    orchestratorClient: { async complete() { throw new Error("should not run"); } },
    workerClient: { async complete() { throw new Error("should not run"); } },
  });
  try {
    const open = await fetch(`${server.url}api/runs`);
    assert.equal(open.status, 401);
    const bad = await fetch(`${server.url}api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "nope" }),
    });
    assert.equal(bad.status, 401);
    const cookie = await login(server.url, "correct-horse");
    const listed = await fetch(`${server.url}api/runs`, { headers: { cookie } });
    assert.equal(listed.status, 200);
    const missing = await fetch(`${server.url}api/runs/not-a-run/verified`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ verified: true }),
    });
    assert.equal(missing.status, 404);
    const gate = await fetch(`${server.url}api/runs/not-a-run/gate`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(gate.status, 404);
  } finally {
    await server.close();
  }
});

test("allowed-once does not cover the next command, and a bad outcome is refused", async () => {
  const workspace = tempDir();
  const secret = "sk-test-secret-value";
  let workerStep = 0;
  let orchestratorStep = 0;
  const server = await startServer({
    host: "127.0.0.1",
    port: 0,
    password: "phone-password",
    workspace,
    config: askConfig(),
    apiKey: secret,
    approvalTimeoutMs: 5_000,
    orchestratorClient: {
      async complete() {
        orchestratorStep += 1;
        if (orchestratorStep === 1) {
          return tool("submit_plan", {
            assumptions: ["只改 src/app.js"],
            openQuestions: [],
            plannedSubtasks: [{ id: "fix", goal: "修复 add" }],
          }, "plan");
        }
        if (orchestratorStep === 2) {
          return tool("dispatch_subtask", {
            id: "fix",
            goal: "让 add 返回两数之和",
            files: ["src/app.js"],
            constraints: [],
            acceptance: ["门禁通过"],
          }, "dispatch");
        }
        return { message: { role: "assistant", content: "完成" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete() {
        workerStep += 1;
        if (workerStep === 1) return tool("run_command", { command: "echo one" }, "cmd-1");
        if (workerStep === 2) return tool("run_command", { command: "echo two" }, "cmd-2");
        return {
          message: { role: "assistant", content: "```js src/app.js\nexport function add(a, b) { return a + b; }\n```" },
          finishReason: "stop",
        };
      },
    },
  });
  try {
    const cookie = await login(server.url, "phone-password");
    const started = await fetch(`${server.url}api/runs`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ request: `请修复 add。密钥 ${secret}` }),
    });
    assert.equal(started.status, 202);
    const { id } = await started.json() as { id: string };
    const outcomes = ["allowed-once", "rejected"];
    const stream = await fetch(`${server.url}api/runs/${id}/events`, { headers: { cookie } });
    const events = await readSse(stream, async (entry) => {
      if (entry.type === "approval/asked") {
        const outcome = outcomes.shift();
        assert.ok(outcome);
        if (outcome === "allowed-once") {
          const bogus = await fetch(`${server.url}api/runs/${id}/approvals/${String(entry.id)}`, {
            method: "POST",
            headers: { cookie, "content-type": "application/json" },
            body: JSON.stringify({ outcome: "always" }),
          });
          assert.equal(bogus.status, 400);
        }
        const decided = await fetch(`${server.url}api/runs/${id}/approvals/${String(entry.id)}`, {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ outcome }),
        });
        assert.equal(decided.status, 200);
      }
      return entry.type === "run_end";
    });
    const asked = events.filter((entry) => entry.type === "approval/asked");
    const decided = events.filter((entry) => entry.type === "approval/decided");
    assert.equal(asked.length, 2);
    assert.notEqual(asked[0]?.id, asked[1]?.id);
    assert.equal(decided[0]?.outcome, "allowed-once");
    assert.equal(decided[1]?.outcome, "rejected");
    assert.equal(decided[1]?.cause, "user");
    const tools = events.filter((entry) => entry.type === "tool_call" && entry.agent === "worker");
    assert.match(String(tools[0]?.output), /exit 0/);
    assert.match(String(tools[0]?.output), /one/);
    assert.match(String(tools[1]?.output), /用户拒绝/);
    const body = JSON.stringify(events);
    assert.equal(body.includes(secret), false);
    const detail = await fetch(`${server.url}api/runs/${id}`, { headers: { cookie } });
    const detailText = await detail.text();
    assert.equal(detailText.includes(secret), false);
    assert.match(detailText, /\[REDACTED\]/);
  } finally {
    await server.close();
  }
});

test("an approval with no answer times out rejected", async () => {
  const workspace = tempDir();
  const server = await serveCommand(workspace, 400, "ask");
  try {
    const cookie = await login(server.url, "phone-password");
    const id = await postRun(server, cookie, "请改 add");
    const stream = await fetch(`${server.url}api/runs/${id}/events`, { headers: { cookie } });
    const events = await readSse(stream, (entry) => entry.type === "run_end");
    const decided = events.find((entry) => entry.type === "approval/decided");
    assert.equal(decided?.outcome, "rejected");
    assert.equal(decided?.cause, "timeout");
    const tool = events.find((entry) => entry.type === "tool_call" && entry.agent === "worker" && entry.tool === "run_command");
    assert.match(String(tool?.output), /用户拒绝/);
  } finally {
    await server.close();
  }
});

test("disconnecting the event stream rejects the pending approval", async () => {
  const workspace = tempDir();
  const server = await serveCommand(workspace, 20_000, "ask");
  try {
    const cookie = await login(server.url, "phone-password");
    const id = await postRun(server, cookie, "请改 add");
    const controller = new AbortController();
    const stream = await fetch(`${server.url}api/runs/${id}/events`, { headers: { cookie }, signal: controller.signal });
    const reader = stream.body?.getReader();
    if (!reader) throw new Error("no body");
    const decoder = new TextDecoder();
    let buf = "";
    let saw = false;
    while (!saw) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (buf.includes("approval/asked")) saw = true;
    }
    assert.equal(saw, true);
    controller.abort();
    const rows = await waitFor(path.join(workspace, ".orchestrator", "runs", `${id}.jsonl`), (list) => (
      list.some((entry) => entry.type === "approval/decided" && entry.cause === "disconnect")
    ));
    const decided = rows.find((entry) => entry.type === "approval/decided");
    assert.equal(decided?.outcome, "rejected");
    assert.equal(decided?.cause, "disconnect");
  } finally {
    await server.close();
  }
});

test("never policy rejects without waiting for the UI", async () => {
  const workspace = tempDir();
  const server = await serveCommand(workspace, 20_000, "never");
  try {
    const cookie = await login(server.url, "phone-password");
    const id = await postRun(server, cookie, "请改 add");
    const rows = await waitFor(path.join(workspace, ".orchestrator", "runs", `${id}.jsonl`), (list) => (
      list.some((entry) => entry.type === "run_end")
    ));
    const decided = rows.find((entry) => entry.type === "approval/decided");
    assert.equal(decided?.outcome, "rejected");
    assert.equal(decided?.cause, "policy");
    const tool = rows.find((entry) => entry.type === "tool_call" && entry.agent === "worker" && entry.tool === "run_command");
    assert.match(String(tool?.output), /用户拒绝/);
  } finally {
    await server.close();
  }
});

test("an unanswered plan question does not dispatch", async () => {
  const workspace = tempDir();
  let workers = 0;
  const server = await startServer({
    host: "127.0.0.1",
    port: 0,
    password: "phone-password",
    workspace,
    config: askConfig(),
    approvalTimeoutMs: 300,
    orchestratorClient: {
      async complete() {
        return tool("submit_plan", {
          assumptions: [],
          openQuestions: [{ question: "用哪种舍入？", blocking: true }],
          plannedSubtasks: [{ id: "fix", goal: "改 add" }],
        }, "plan");
      },
    },
    workerClient: {
      async complete() {
        workers += 1;
        throw new Error("worker should not start");
      },
    },
  });
  try {
    const cookie = await login(server.url, "phone-password");
    const id = await postRun(server, cookie, "请改 add");
    const rows = await waitFor(path.join(workspace, ".orchestrator", "runs", `${id}.jsonl`), (list) => (
      list.some((entry) => entry.type === "run_end")
    ));
    const decided = rows.find((entry) => entry.type === "question/decided");
    assert.equal(decided?.outcome, "rejected");
    assert.equal(decided?.cause, "timeout");
    assert.equal(workers, 0);
    assert.equal(rows.find((entry) => entry.type === "run_end")?.exitCode, 3);
    const detail = await fetch(`${server.url}api/runs/${id}`, { headers: { cookie } });
    const body = await detail.json() as { exitCode: number; report: string };
    assert.equal(body.exitCode, 3);
    assert.match(body.report, /没有得到回答|阻塞问题|用哪种舍入/);
  } finally {
    await server.close();
  }
});

test("the built web bundle is served", async () => {
  assert.equal(fs.existsSync(webIndex), true, "先运行 npm run build:web");
  const workspace = tempDir();
  const server = await startServer({
    host: "127.0.0.1",
    port: 0,
    password: "phone-password",
    workspace,
    config: defaultConfig(),
  });
  try {
    const page = await fetch(server.url);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /编排器/);
    const src = html.match(/src="([^"]+\.js)"/)?.[1];
    assert.ok(src);
    const script = await fetch(new URL(src, server.url));
    const code = await script.text();
    assert.equal(script.status, 200);
    assert.match(code, /仅此一次/);
    assert.match(code, /需要登录|口令/);
    assert.match(code, /发送/);
    assert.match(code, /report-fold/);
  } finally {
    await server.close();
  }
});

function commandClients(): { orchestratorClient: { complete(request: ChatRequest): Promise<ChatResponse> }; workerClient: { complete(): Promise<ChatResponse> } } {
  let step = 0;
  let workerStep = 0;
  return {
    orchestratorClient: {
      async complete() {
        step += 1;
        if (step === 1) {
          return tool("submit_plan", {
            assumptions: [],
            openQuestions: [],
            plannedSubtasks: [{ id: "fix", goal: "修复 add" }],
          }, "plan");
        }
        if (step === 2) {
          return tool("dispatch_subtask", {
            id: "fix",
            goal: "让 add 返回两数之和",
            files: ["src/app.js"],
            constraints: [],
            acceptance: ["门禁通过"],
          }, "dispatch");
        }
        return { message: { role: "assistant", content: "完成" }, finishReason: "stop" };
      },
    },
    workerClient: {
      async complete() {
        workerStep += 1;
        if (workerStep === 1) return tool("run_command", { command: "echo one" }, "cmd");
        return {
          message: { role: "assistant", content: "```js src/app.js\nexport function add(a, b) { return a + b; }\n```" },
          finishReason: "stop",
        };
      },
    },
  };
}

function serveCommand(workspace: string, approvalTimeoutMs: number, approvalPolicy: "ask" | "never"): Promise<RunningServer> {
  return startServer({
    host: "127.0.0.1",
    port: 0,
    password: "phone-password",
    workspace,
    config: askConfig(),
    approvalTimeoutMs,
    approvalPolicy,
    ...commandClients(),
  });
}

async function postRun(server: RunningServer, cookie: string, request: string): Promise<string> {
  const started = await fetch(`${server.url}api/runs`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ request }),
  });
  assert.equal(started.status, 202);
  const body = await started.json() as { id: string };
  return body.id;
}
