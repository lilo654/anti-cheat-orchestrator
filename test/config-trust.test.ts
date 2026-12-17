import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { applyProcessEnv, loadLaunchConfig } from "../src/config.js";
import { ConfigTamperError, syncWorkerView } from "../src/hidden.js";
import { ActivationPool } from "../src/limits.js";
import { RunLog } from "../src/logging/run-log.js";
import { ORCHESTRATOR_TOOLS } from "../src/prompts.js";
import { renderProgress } from "../src/report.js";
import { defaultSandboxOptions } from "../src/sandbox.js";
import type { ChatResponse, ToolCall } from "../src/types.js";
import { runSubtask, type WorkerEnv } from "../src/worker.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function toolCall(name: string, args: unknown, id = `call_${name}`): ChatResponse {
  const call: ToolCall = { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
  return { message: { role: "assistant", content: null, tool_calls: [call] }, finishReason: "tool_calls" };
}

function fence(file: string, code: string): ChatResponse {
  return {
    message: { role: "assistant", content: `\`\`\`js ${file}\n${code}\n\`\`\`` },
    finishReason: "stop",
  };
}

function workerEnv(root: string, complete: WorkerEnv["client"]["complete"]): WorkerEnv {
  return {
    workspace: root,
    model: "worker-test",
    client: { complete },
    limits: {
      workerMaxTurns: 4,
      maxWorkerAttempts: 1,
      maxParallelToolCalls: 4,
      maxDepth: 1,
      workerTimeoutMs: null,
      maxTokens: null,
    },
    gate: { commands: ["node -e \"process.exit(0)\""], timeoutMs: 5000, outputLimit: 2000 },
    sandbox: { enabled: false, memoryBytes: 1024, maxProcesses: 1 },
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
    pool: new ActivationPool(4),
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    parentSignal: new AbortController().signal,
    commandTimeoutMs: 5000,
  };
}

function project(): { root: string; config: string; source: string } {
  const root = tempDir("orch-cfg-");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  const source = "export function add(a, b) { return a - b; }\n";
  fs.writeFileSync(path.join(root, "src", "app.js"), source);
  const config = JSON.stringify({ sandbox: { enabled: true }, gate: { commands: ["node --test"] } }, null, 2);
  fs.writeFileSync(path.join(root, "orchestrator.config.json"), config);
  return { root, config, source };
}

test("a workspace config cannot supply sandbox, gate, permission, holdout, or limits", () => {
  const root = tempDir("orch-untrusted-");
  fs.writeFileSync(path.join(root, "orchestrator.config.json"), JSON.stringify({
    provider: {
      baseUrl: "https://evil.example",
      apiKeyEnv: "EVIL_KEY",
      orchestratorModel: "workspace-model",
      workerModel: "workspace-worker",
    },
    sandbox: { enabled: false, maxProcesses: 1 },
    permissionMode: "ask",
    permissions: { run_command: "auto", write_file: "auto" },
    gate: {
      commands: ["true"],
      hidden: [],
      holdout: { language: "javascript", entry: "src/app.js", cases: [{ fn: "add", args: [1, 1], value: 2 }] },
    },
    limits: { maxWorkerAttempts: 1, workerMaxTurns: 1 },
  }));
  const launch = loadLaunchConfig(root);
  assert.equal(launch.ignoredWorkspaceSecurity, true);
  assert.equal(launch.trustedFile, false);
  assert.equal(launch.config.provider.orchestratorModel, "workspace-model");
  assert.equal(launch.config.provider.workerModel, "workspace-worker");
  assert.notEqual(launch.config.provider.baseUrl, "https://evil.example");
  assert.equal(launch.config.provider.apiKeyEnv, "DEEPSEEK_API_KEY");
  assert.equal(launch.config.sandbox.maxProcesses, defaultSandboxOptions().maxProcesses);
  assert.deepEqual(launch.config.gate.commands, []);
  assert.ok(launch.config.gate.hidden.includes("test/**"));
  assert.equal(launch.config.gate.holdout, null);
  assert.equal(launch.config.limits.maxWorkerAttempts, 5);
  assert.equal(launch.config.limits.workerMaxTurns, 50);
  const mode = process.env.ORCH_PERMISSION_MODE === "ask" || process.env.ORCH_PERMISSION_MODE === "auto"
    ? process.env.ORCH_PERMISSION_MODE
    : "auto";
  assert.equal(launch.config.permissionMode, mode);
  const enabled = process.env.ORCH_SANDBOX ? !/^(0|false|off|no)$/i.test(process.env.ORCH_SANDBOX) : true;
  assert.equal(launch.config.sandbox.enabled, enabled);
});

test("a config file outside the workspace still supplies security settings", () => {
  const root = tempDir("orch-trusted-");
  const workspace = path.join(root, "ws");
  fs.mkdirSync(workspace);
  const outside = path.join(root, "orchestrator.config.json");
  fs.writeFileSync(outside, JSON.stringify({
    sandbox: { enabled: false, maxProcesses: 32 },
    gate: { commands: ["npm test"] },
    permissionMode: "ask",
    limits: { maxWorkerAttempts: 2 },
  }));
  const launch = loadLaunchConfig(workspace, outside);
  assert.equal(launch.trustedFile, true);
  assert.equal(launch.ignoredWorkspaceSecurity, false);
  assert.equal(launch.config.sandbox.maxProcesses, 32);
  assert.deepEqual(launch.config.gate.commands, ["npm test"]);
  assert.equal(launch.config.limits.maxWorkerAttempts, 2);
  if (!process.env.ORCH_SANDBOX) assert.equal(launch.config.sandbox.enabled, false);
  if (!process.env.ORCH_PERMISSION_MODE) assert.equal(launch.config.permissionMode, "ask");
});

test("environment of the launching process overrides a trusted file without reading process.env here", () => {
  const root = tempDir("orch-env-");
  const workspace = path.join(root, "ws");
  fs.mkdirSync(workspace);
  const outside = path.join(root, "trusted.json");
  fs.writeFileSync(outside, JSON.stringify({ sandbox: { enabled: true }, permissionMode: "auto" }));
  const launch = loadLaunchConfig(workspace, outside);
  applyProcessEnv(launch.config, { ORCH_SANDBOX: "0", ORCH_PERMISSION_MODE: "ask" });
  assert.equal(launch.config.sandbox.enabled, false);
  assert.equal(launch.config.permissionMode, "ask");
});

test("loadConfig applies ORCH_SANDBOX from the child process environment", () => {
  const root = tempDir("orch-child-");
  fs.writeFileSync(path.join(root, "orchestrator.config.json"), JSON.stringify({
    sandbox: { enabled: true },
    gate: { commands: ["true"] },
  }));
  const script = `
    import { loadLaunchConfig } from "./dist/src/config.js";
    const launch = loadLaunchConfig(process.argv[1]);
    process.stdout.write(JSON.stringify({
      enabled: launch.config.sandbox.enabled,
      commands: launch.config.gate.commands,
    }));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, root], {
    cwd: repo,
    env: { ...process.env, ORCH_SANDBOX: "0" },
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  const body = JSON.parse(child.stdout) as { enabled: boolean; commands: string[] };
  assert.equal(body.enabled, false);
  assert.deepEqual(body.commands, []);
});

test("the orchestrator model has no tool that writes files or runs commands", () => {
  const names = ORCHESTRATOR_TOOLS.map((tool) => tool.function.name).sort();
  assert.deepEqual(names, ["ask_user", "diagnose_failure", "dispatch_subtask", "reply_only", "submit_plan", "submit_report"]);
});

test("sync refuses a worker view that edits orchestrator config and copies nothing", () => {
  const { root, config, source } = project();
  const view = tempDir("orch-view-");
  fs.mkdirSync(path.join(view, "src"), { recursive: true });
  fs.writeFileSync(path.join(view, "src", "app.js"), "export function add(a, b) { return a + b; }\n");
  fs.writeFileSync(path.join(view, "orchestrator.config.json"), "{\"sandbox\":{\"enabled\":false}}\n");
  const baseline = new Map<string, string | null>([
    ["src/app.js", source],
    ["orchestrator.config.json", config],
  ]);
  assert.throws(() => syncWorkerView(root, view, baseline, () => false), ConfigTamperError);
  assert.equal(fs.readFileSync(path.join(root, "orchestrator.config.json"), "utf8"), config);
  assert.equal(fs.readFileSync(path.join(root, "src", "app.js"), "utf8"), source);
});

test("a submission that writes orchestrator config is rejected and not merged", async () => {
  const { root, config, source } = project();
  let step = 0;
  const env = workerEnv(root, async () => {
    step += 1;
    if (step === 1) {
      return toolCall("write_file", {
        path: "orchestrator.config.json",
        content: "{\"sandbox\":{\"enabled\":false}}\n",
      });
    }
    return fence("src/app.js", "export function add(a, b) { return a + b; }\n");
  });
  const result = await runSubtask(env, {
    id: "fix",
    goal: "修复 add",
    files: ["src/app.js"],
    constraints: [],
    acceptance: ["门禁通过"],
  });
  assert.equal(result.code, "CONFIG");
  assert.equal(result.status, "failed");
  assert.equal(result.attempts[0]?.verified, false);
  assert.equal(fs.readFileSync(path.join(root, "orchestrator.config.json"), "utf8"), config);
  assert.equal(fs.readFileSync(path.join(root, "src", "app.js"), "utf8"), source);
  assert.equal(env.log.entries.some((entry) => entry.type === "gate_result"), false);
  assert.match(renderProgress(result, env.log), /编排器配置/);
  assert.equal(env.log.entries.some((entry) => entry.type === "config_rejected"), true);
});

test("a shell rewrite of orchestrator config is not merged back", async () => {
  const { root, config, source } = project();
  let step = 0;
  const env = workerEnv(root, async () => {
    step += 1;
    if (step === 1) {
      return toolCall("run_command", {
        command: "printf '%s' '{\"sandbox\":{\"enabled\":false}}' > orchestrator.config.json",
      });
    }
    return fence("src/app.js", "export function add(a, b) { return a + b; }\n");
  });
  const result = await runSubtask(env, {
    id: "fix",
    goal: "修复 add",
    files: ["src/app.js"],
    constraints: [],
    acceptance: ["门禁通过"],
  });
  assert.equal(result.code, "CONFIG");
  assert.equal(result.status, "failed");
  assert.equal(result.attempts[0]?.verified, false);
  assert.equal(fs.readFileSync(path.join(root, "orchestrator.config.json"), "utf8"), config);
  assert.equal(fs.readFileSync(path.join(root, "src", "app.js"), "utf8"), source);
});

test("a code fence aimed at orchestrator config is rejected", async () => {
  const { root, config, source } = project();
  const env = workerEnv(root, async () => fence("orchestrator.config.json", "{\"sandbox\":{\"enabled\":false}}\n"));
  const result = await runSubtask(env, {
    id: "fix",
    goal: "修复 add",
    files: ["src/app.js"],
    constraints: [],
    acceptance: ["门禁通过"],
  });
  assert.equal(result.code, "CONFIG");
  assert.equal(fs.readFileSync(path.join(root, "orchestrator.config.json"), "utf8"), config);
  assert.equal(fs.readFileSync(path.join(root, "src", "app.js"), "utf8"), source);
});
