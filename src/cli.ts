#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import type { ApprovalPolicy } from "./approval.js";
import { applyHoldoutFile, loadLaunchConfig, type AppConfig } from "./config.js";
import { formatCliOutput } from "./conversation.js";
import { isInsideWorkspace } from "./config-guard.js";
import { run } from "./run.js";
import { startServer } from "./server.js";

interface RunArgs {
  help: boolean;
  workspace: string;
  config?: string;
  permissionMode?: "auto" | "ask";
  interactive: boolean;
  log?: string;
  holdout?: string;
  request: string;
}

interface ServeArgs {
  help: boolean;
  workspace: string;
  config?: string;
  permissionMode?: "auto" | "ask";
  approvalPolicy?: ApprovalPolicy;
  host?: string;
  port?: number;
  holdout?: string;
}

function printHelp(): void {
  output.write(`用法：orchestrator run [选项] <请求>
       orchestrator serve [选项]

run 选项：
  --workspace DIR         项目目录，默认当前目录
  --config FILE           JSON 配置。工作区内的文件不能提供沙箱、权限、门禁、限额
  --permission-mode MODE  auto 或 ask。auto 不询问，适合测试和非交互运行
  --interactive           计划里的阻塞问题会向用户提问；否则停止并列出问题
  --log FILE              运行日志 JSONL
  --holdout FILE          工作区之外的隐藏验收 JSON。也可用 ORCH_HOLDOUT_FILE
  --help                  显示本说明

serve 选项：
  --host ADDR             默认 127.0.0.1。也可用 ORCH_UI_HOST
  --port N                默认 8787。也可用 ORCH_UI_PORT
  --workspace DIR         项目目录，默认当前目录
  --config FILE           工作区外的 JSON。安全设置不从工作区里的文件读取
  --permission-mode MODE  auto 或 ask。未指定且没有可信配置时，serve 用 ask
  --approval-policy MODE  ask 或 never。never 不弹卡片，直接拒绝。也可用 ORCH_APPROVAL_POLICY
  --holdout FILE          工作区之外的隐藏验收 JSON
  --help                  显示本说明

模型默认走 DeepSeek Chat Completions：
  DEEPSEEK_API_KEY        必填（真实调用时）
  ORCH_BASE_URL           默认 https://api.deepseek.com
  ORCH_ORCHESTRATOR_MODEL 默认 deepseek-flash，思考模式开启
  ORCH_WORKER_MODEL       默认 deepseek-flash，思考模式开启
  ORCH_SANDBOX            默认开启。设为 0 关闭 bubblewrap 沙箱
  ORCH_PERMISSION_MODE    auto 或 ask，覆盖配置文件
  ORCH_UI_PASSWORD        serve 必填。没有口令就拒绝启动
  ORCH_APPROVAL_TIMEOUT_MS 批准和计划问题的等待时间，默认 120000
  另一个可选模型是 deepseek-v4-pro，写在工作区外的配置或上面的环境变量里。

终端输出是纯文本。子任务只有在验证门禁通过后才会标为已验证。
网页不能把子任务标成已验证，也不能改门禁结果。
`);
}

function parseRunArgs(argv: readonly string[]): RunArgs {
  const args: RunArgs = { help: false, workspace: process.cwd(), interactive: false, request: "" };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    const next = argv[i + 1];
    if (token === "--help" || token === "-h") args.help = true;
    else if (token === "--interactive") args.interactive = true;
    else if (token === "--workspace" && next) {
      args.workspace = next;
      i += 1;
    } else if (token === "--config" && next) {
      args.config = next;
      i += 1;
    } else if (token === "--permission-mode" && next) {
      if (next !== "auto" && next !== "ask") throw new Error("--permission-mode 必须是 auto 或 ask");
      args.permissionMode = next;
      i += 1;
    } else if (token === "--log" && next) {
      args.log = next;
      i += 1;
    } else if (token === "--holdout" && next) {
      args.holdout = next;
      i += 1;
    } else if (token === "run") continue;
    else if (token.startsWith("--")) throw new Error(`未知参数 ${token}`);
    else rest.push(token);
  }
  args.request = rest.join(" ").trim();
  return args;
}

function parseServeArgs(argv: readonly string[]): ServeArgs {
  const args: ServeArgs = { help: false, workspace: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    const next = argv[i + 1];
    if (token === "--help" || token === "-h") args.help = true;
    else if (token === "--workspace" && next) {
      args.workspace = next;
      i += 1;
    } else if (token === "--config" && next) {
      args.config = next;
      i += 1;
    } else if (token === "--host" && next) {
      args.host = next;
      i += 1;
    } else if (token === "--port" && next) {
      const port = Number(next);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port 必须是 0 到 65535 的整数");
      args.port = port;
      i += 1;
    } else if (token === "--permission-mode" && next) {
      if (next !== "auto" && next !== "ask") throw new Error("--permission-mode 必须是 auto 或 ask");
      args.permissionMode = next;
      i += 1;
    } else if (token === "--approval-policy" && next) {
      if (next !== "ask" && next !== "never") throw new Error("--approval-policy 必须是 ask 或 never");
      args.approvalPolicy = next;
      i += 1;
    } else if (token === "--holdout" && next) {
      args.holdout = next;
      i += 1;
    } else if (token.startsWith("--")) throw new Error(`未知参数 ${token}`);
    else throw new Error(`serve 不接受位置参数 ${token}`);
  }
  return args;
}

function prepareWorkspace(workspaceArg: string, configPath: string | undefined, holdoutArg: string | undefined, permissionMode: "auto" | "ask" | undefined): {
  workspace: string;
  config: AppConfig;
  trustedFile: boolean;
} {
  const workspace = path.resolve(workspaceArg);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    throw new Error(`工作区不存在：${workspace}`);
  }
  const launch = loadLaunchConfig(workspace, configPath);
  if (launch.ignoredWorkspaceSecurity) {
    output.write("工作区内的 orchestrator.config.json 不提供沙箱、权限、门禁命令、隐藏路径、验收或限额。这些只来自命令行、环境变量，或工作区外的 --config。\n");
  }
  if (permissionMode) launch.config.permissionMode = permissionMode;
  const holdoutFile = holdoutArg ?? process.env.ORCH_HOLDOUT_FILE;
  if (holdoutFile) {
    const resolved = path.resolve(holdoutFile);
    if (isInsideWorkspace(workspace, resolved)) throw new Error("隐藏验收文件必须放在工作区之外");
    applyHoldoutFile(launch.config, resolved);
  }
  return { workspace, config: launch.config, trustedFile: launch.trustedFile };
}

function fail(error: unknown): void {
  output.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}

async function runMain(argv: readonly string[]): Promise<void> {
  let args: RunArgs;
  try {
    args = parseRunArgs(argv);
  } catch (error) {
    fail(error);
    return;
  }
  if (args.help) {
    printHelp();
    return;
  }
  if (!args.request) {
    output.write("缺少请求文本。\n");
    process.exitCode = 2;
    return;
  }
  let prepared: ReturnType<typeof prepareWorkspace>;
  try {
    prepared = prepareWorkspace(args.workspace, args.config, args.holdout, args.permissionMode);
  } catch (error) {
    fail(error);
    return;
  }
  const { workspace, config } = prepared;
  const apiKey = process.env[config.provider.apiKeyEnv];
  const logFile = args.log ?? path.join(workspace, ".orchestrator", "runs", `${Date.now()}.jsonl`);
  const interactive = args.interactive && Boolean(input.isTTY);
  const rl = interactive ? readline.createInterface({ input, output }) : undefined;
  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.on("SIGINT", onSigint);
  try {
    const result = await run({
      request: args.request,
      workspace,
      config,
      logFile,
      apiKey,
      signal: controller.signal,
      askUser: rl ? async (question) => rl.question(`${question}\n> `) : undefined,
      askPermission: rl && config.permissionMode === "ask"
        ? async (prompt) => {
          const answer = (await rl.question(`${prompt} [y/N] `)).trim().toLowerCase();
          return answer === "y" || answer === "yes";
        }
        : undefined,
      onLine: (line) => output.write(`${line}\n`),
    });
    output.write(formatCliOutput(result.reply, result.report));
    process.exitCode = result.exitCode;
  } catch (error) {
    output.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", onSigint);
    rl?.close();
  }
}

function approvalTimeout(): number {
  const raw = process.env.ORCH_APPROVAL_TIMEOUT_MS;
  if (raw === undefined || raw === "") return 120_000;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("ORCH_APPROVAL_TIMEOUT_MS 必须是正整数");
  return value;
}

async function serveMain(argv: readonly string[]): Promise<void> {
  let args: ServeArgs;
  try {
    args = parseServeArgs(argv);
  } catch (error) {
    fail(error);
    return;
  }
  if (args.help) {
    printHelp();
    return;
  }
  const password = process.env.ORCH_UI_PASSWORD ?? "";
  if (!password) {
    output.write("缺少环境变量 ORCH_UI_PASSWORD，拒绝启动网页服务。\n");
    process.exitCode = 2;
    return;
  }
  let prepared: ReturnType<typeof prepareWorkspace>;
  try {
    prepared = prepareWorkspace(args.workspace, args.config, args.holdout, args.permissionMode);
  } catch (error) {
    fail(error);
    return;
  }
  const policy = args.approvalPolicy ?? (process.env.ORCH_APPROVAL_POLICY === "never" ? "never" : "ask");
  if (policy !== "ask" && policy !== "never") {
    output.write("ORCH_APPROVAL_POLICY 必须是 ask 或 never。\n");
    process.exitCode = 2;
    return;
  }
  if (!prepared.trustedFile && !args.permissionMode && process.env.ORCH_PERMISSION_MODE !== "auto" && process.env.ORCH_PERMISSION_MODE !== "ask") {
    prepared.config.permissionMode = "ask";
  }
  const host = args.host ?? process.env.ORCH_UI_HOST ?? "127.0.0.1";
  const port = args.port ?? (process.env.ORCH_UI_PORT ? Number(process.env.ORCH_UI_PORT) : 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    output.write("ORCH_UI_PORT 必须是 0 到 65535 的整数。\n");
    process.exitCode = 2;
    return;
  }
  let timeoutMs: number;
  try {
    timeoutMs = approvalTimeout();
  } catch (error) {
    fail(error);
    return;
  }
  try {
    const server = await startServer({
      host,
      port,
      password,
      workspace: prepared.workspace,
      config: prepared.config,
      approvalPolicy: policy,
      approvalTimeoutMs: timeoutMs,
      apiKey: process.env[prepared.config.provider.apiKeyEnv],
    });
    output.write(`网页服务已在 ${server.url} 监听。默认只绑定本机，把隧道指到这个地址。\n`);
    await new Promise(() => undefined);
  } catch (error) {
    output.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    printHelp();
    return;
  }
  if (argv[0] === "serve") {
    await serveMain(argv.slice(1));
    return;
  }
  await runMain(argv);
}

void main();
