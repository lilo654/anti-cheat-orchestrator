import type { AppConfig } from "./config.js";
import { conversationView } from "./conversation.js";
import { ActivationPool } from "./limits.js";
import { RunLog, redactSecrets, type LogEntry } from "./logging/run-log.js";
import { createOpenAIClient } from "./llm.js";
import { runOrchestrator, type OrchestratorResult } from "./orchestrator.js";
import type { ToolApprovalContext } from "./permissions.js";
import type { ChatClient } from "./types.js";
import type { WorkerEnv } from "./worker.js";

export interface RunInput {
  request: string;
  workspace: string;
  config: AppConfig;
  logFile: string;
  orchestratorClient?: ChatClient;
  workerClient?: ChatClient;
  apiKey?: string;
  askUser?: (question: string) => Promise<string>;
  askPermission?: (prompt: string, detail?: ToolApprovalContext) => Promise<boolean>;
  now?: () => Date;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
  onLog?: (entry: LogEntry) => void;
  onLogReady?: (log: RunLog) => void;
  secrets?: readonly string[];
  commandTimeoutMs?: number;
}

export async function run(input: RunInput): Promise<OrchestratorResult> {
  const now = input.now ?? (() => new Date());
  const signal = input.signal ?? new AbortController().signal;
  const secrets = [...(input.apiKey ? [input.apiKey] : []), ...(input.secrets ?? [])];
  const log = new RunLog(input.logFile, now, (text) => redactSecrets(text, secrets), input.onLog);
  input.onLogReady?.(log);
  const limits = input.config.limits;
  const clientFor = (injected: ChatClient | undefined, model: string): ChatClient => {
    if (injected) return injected;
    if (!input.apiKey) throw new Error(`缺少环境变量 ${input.config.provider.apiKeyEnv}，无法调用模型。`);
    return createOpenAIClient({
      baseUrl: input.config.provider.baseUrl,
      apiKey: input.apiKey,
      limits,
      onRetry: (info) => {
        log.write({ type: "llm_retry", model, ...info });
      },
    });
  };
  const workerEnv: WorkerEnv = {
    workspace: input.workspace,
    model: input.config.provider.workerModel,
    client: clientFor(input.workerClient, input.config.provider.workerModel),
    limits: {
      workerMaxTurns: limits.workerMaxTurns,
      maxWorkerAttempts: limits.maxWorkerAttempts,
      maxParallelToolCalls: limits.maxParallelToolCalls,
      maxDepth: limits.maxDepth,
      workerTimeoutMs: limits.workerTimeoutMs,
      maxTokens: limits.maxTokens,
    },
    gate: input.config.gate,
    sandbox: input.config.sandbox,
    permissions: input.config.permissions,
    permissionMode: input.config.permissionMode,
    interactive: Boolean(input.askPermission),
    ask: input.askPermission,
    log,
    pool: new ActivationPool(limits.maxActiveSubagents),
    now,
    parentSignal: signal,
    commandTimeoutMs: input.commandTimeoutMs ?? input.config.gate.timeoutMs,
  };
  log.write({
    type: "run_start",
    request: input.request,
    workspace: input.workspace,
    orchestratorModel: input.config.provider.orchestratorModel,
    workerModel: input.config.provider.workerModel,
    limits,
    gate: {
      commands: input.config.gate.commands,
      timeoutMs: input.config.gate.timeoutMs,
      outputLimit: input.config.gate.outputLimit,
      hidden: input.config.gate.hidden,
    },
    sandbox: input.config.sandbox.enabled,
  });
  const result = await runOrchestrator({
    request: input.request,
    workspace: input.workspace,
    model: input.config.provider.orchestratorModel,
    client: clientFor(input.orchestratorClient, input.config.provider.orchestratorModel),
    workerEnv,
    maxTurns: limits.orchestratorMaxTurns,
    maxTokens: limits.maxTokens,
    now,
    signal,
    askUser: input.askUser,
    onLine: input.onLine,
  });
  const view = conversationView({ reply: result.reply, worked: result.worked, report: result.report });
  log.write({
    type: "assistant_reply",
    text: result.reply,
    worked: result.worked,
    showReport: view.showReport,
    summary: view.summary,
  });
  log.write({
    type: "report",
    text: result.report,
    exitCode: result.exitCode,
    reply: result.reply,
    worked: result.worked,
    showReport: view.showReport,
    summary: view.summary,
    gates: result.gates,
    diff: result.diff,
  });
  log.write({ type: "run_end", exitCode: result.exitCode, blocked: result.blocked, cancelled: result.cancelled });
  return result;
}
