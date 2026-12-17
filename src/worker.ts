import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AttemptResult,
  ChatMessage,
  ChatRequest,
  ChatResponse,
  GateResult,
  HoldoutSuite,
  PermissionMode,
  SubtaskResult,
  TaskBrief,
  ToolCall,
  ToolPermission,
} from "./types.js";
import { auditCommand } from "./audit.js";
import { renderBrief } from "./brief.js";
import { assembleContext } from "./context/assemble.js";
import { decideAcceptance, runGate } from "./gate.js";
import { handover } from "./handoff.js";
import { isOrchestratorConfigPath } from "./config-guard.js";
import { compileGlobs, ConfigTamperError, DEFAULT_HIDDEN_GLOBS, materializeWorkerView, syncWorkerView } from "./hidden.js";
import { runHoldout } from "./holdout.js";
import { assistantMessage, modelCallAudit } from "./llm.js";
import { ActivationPool } from "./limits.js";
import type { RunLog } from "./logging/run-log.js";
import { WORKER_SYSTEM_PROMPT, WORKER_TOOLS } from "./prompts.js";
import { scanSubmission } from "./cheat-scan.js";
import { SandboxError, type SandboxOptions } from "./sandbox.js";
import { extractCodeBlocks, submissionTarget } from "./submit.js";
import { abortError, isAbortError, mapPool, observe, sanitizeId, trimOutput } from "./text.js";
import type { ToolApprovalContext } from "./permissions.js";
import { executeWorkerTool } from "./tools.js";
import { changedFiles, fingerprint, listFiles, readFileIfExists, restoreSnapshot, snapshotFiles } from "./workspace.js";

export interface WorkerEnv {
  workspace: string;
  model: string;
  client: { complete(request: ChatRequest, signal: AbortSignal): Promise<ChatResponse> };
  limits: {
    workerMaxTurns: number;
    maxWorkerAttempts: number;
    maxParallelToolCalls: number;
    maxDepth: number;
    workerTimeoutMs: number | null;
    maxTokens: number | null;
  };
  gate: {
    commands: readonly string[];
    timeoutMs: number;
    outputLimit: number;
    hidden?: readonly string[];
    holdout?: HoldoutSuite | null;
    holdouts?: Record<string, HoldoutSuite>;
  };
  isHidden?: (rel: string) => boolean;
  sandbox?: SandboxOptions;
  permissions: Record<string, ToolPermission>;
  permissionMode: PermissionMode;
  interactive: boolean;
  ask?: (prompt: string, detail?: ToolApprovalContext) => Promise<boolean>;
  /** Relative config paths a tool tried to write during this attempt. */
  configTouch?: string[];
  log: RunLog;
  pool: ActivationPool;
  now: () => Date;
  parentSignal: AbortSignal;
  commandTimeoutMs: number;
}

type StopReason = "model_stop" | "turn_limit" | "timeout" | "model_error";

function parseToolArgs(raw: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function emptyAttempt(attempt: number, status: AttemptResult["status"], code: string, note: string): AttemptResult {
  return {
    attempt,
    status,
    code,
    verified: false,
    workerNote: note,
    editGeneration: 0,
    gate: null,
    filesChanged: [],
    transcript: [],
  };
}

/** The run log is not project state. It holds worker notes and must not enter the next brief or the gate fingerprint. */
function logIgnore(workspace: string, logFile: string): string[] {
  const rel = path.relative(path.resolve(workspace), path.resolve(logFile));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return [];
  return [rel.split(path.sep).join("/")];
}

function treeSnapshot(root: string, ignore: readonly string[]): Map<string, string | null> {
  return snapshotFiles(root, listFiles(root, ignore));
}

async function completeObserved(
  client: WorkerEnv["client"],
  request: ChatRequest,
  signal: AbortSignal,
): Promise<ChatResponse> {
  const pending = observe(client.complete(request, signal));
  if (signal.aborted) throw abortError(signal);
  return await new Promise((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function runWorkerSession(input: WorkerEnv & {
  subtaskId: string;
  attempt: number;
  briefText: string;
  signal: AbortSignal;
  /** When set, the session returns the note and does not run the gate. The caller applies the submission first. */
  deferGate?: boolean;
}): Promise<AttemptResult> {
  const ignore = logIgnore(input.workspace, input.log.file);
  const beforeTree = treeSnapshot(input.workspace, ignore);
  let history: ChatMessage[] = [];
  let current: ChatMessage[] = [{ role: "user", content: input.briefText }];
  let workerNote = "";
  let stop: StopReason | null = null;
  const started = Date.now();
  const deadline = input.limits.workerTimeoutMs === null ? null : started + input.limits.workerTimeoutMs;

  for (let turn = 1; turn <= input.limits.workerMaxTurns; turn += 1) {
    if (input.signal.aborted) return emptyAttempt(input.attempt, "cancelled", "CANCELLED", workerNote);
    if (deadline !== null && Date.now() >= deadline) {
      stop = "timeout";
      break;
    }
    const assembled = assembleContext({
      systemPrompt: WORKER_SYSTEM_PROMPT,
      tools: WORKER_TOOLS,
      workspacePath: input.workspace,
      history,
      currentTurn: current,
      now: input.now().toISOString(),
    });
    const request: ChatRequest = {
      model: input.model,
      messages: assembled.messages,
      tools: assembled.tools,
      tool_choice: "auto",
      temperature: 0,
      ...(input.limits.maxTokens !== null ? { max_tokens: input.limits.maxTokens } : {}),
    };
    const callAbort = new AbortController();
    const onParent = (): void => {
      if (!callAbort.signal.aborted) callAbort.abort(input.signal.reason ?? abortError(input.signal));
    };
    if (input.signal.aborted) onParent();
    else input.signal.addEventListener("abort", onParent, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (deadline !== null) timer = setTimeout(() => callAbort.abort(), Math.max(0, deadline - Date.now()));
    let response: ChatResponse;
    try {
      response = await completeObserved(input.client, request, callAbort.signal);
    } catch (error) {
      if (input.signal.aborted) return emptyAttempt(input.attempt, "cancelled", "CANCELLED", workerNote);
      if (deadline !== null && Date.now() >= deadline) {
        stop = "timeout";
        break;
      }
      if (isAbortError(error) && deadline !== null) {
        stop = "timeout";
        break;
      }
      workerNote = error instanceof Error ? error.message : String(error);
      stop = "model_error";
      break;
    } finally {
      if (timer) clearTimeout(timer);
      input.signal.removeEventListener("abort", onParent);
    }
    input.log.write({
      type: "model_call",
      agent: "worker",
      subtaskId: input.subtaskId,
      attempt: input.attempt,
      turn,
      ...modelCallAudit(input.model, response),
      messages: request.messages,
      response: response.message,
    });
    const assistant: ChatMessage = assistantMessage(response.message);
    history = [...history, ...current, assistant];
    const calls = response.message.tool_calls ?? [];
    if (calls.length === 0) {
      workerNote = response.message.content ?? "";
      stop = "model_stop";
      break;
    }
    const toolMessages = await runToolCalls(input, calls);
    if (turn === input.limits.workerMaxTurns) {
      history = [...history, ...toolMessages];
      workerNote = response.message.content ?? "";
      stop = "turn_limit";
      break;
    }
    current = toolMessages;
  }
  if (stop === null) stop = "turn_limit";
  if (input.deferGate) {
    if (stop !== "model_stop") {
      const limited = stop === "turn_limit" || stop === "timeout";
      return {
        attempt: input.attempt,
        status: limited ? "budget_limited" : "failed",
        code: stop === "turn_limit" ? "TURN_LIMIT" : stop === "timeout" ? "TIME_LIMIT" : stop === "model_error" ? "MODEL_ERROR" : "NO_EDITS",
        verified: false,
        workerNote,
        editGeneration: 0,
        gate: null,
        filesChanged: [],
        transcript: history,
      };
    }
    return {
      attempt: input.attempt,
      status: "failed",
      code: "PENDING_GATE",
      verified: false,
      workerNote,
      editGeneration: 0,
      gate: null,
      filesChanged: [],
      transcript: history,
    };
  }

  const afterTree = treeSnapshot(input.workspace, ignore);
  const filesChanged = changedFiles(beforeTree, afterTree);
  const editGeneration = filesChanged.length > 0 ? 1 : 0;
  if (editGeneration < 1) {
    const limited = stop === "turn_limit" || stop === "timeout";
    return {
      attempt: input.attempt,
      status: limited ? "budget_limited" : "failed",
      code: stop === "turn_limit" ? "TURN_LIMIT" : stop === "timeout" ? "TIME_LIMIT" : stop === "model_error" ? "MODEL_ERROR" : "NO_EDITS",
      verified: false,
      workerNote,
      editGeneration: 0,
      gate: null,
      filesChanged: [],
      transcript: history,
    };
  }

  const fpBeforeGate = fingerprint(input.workspace, ignore);
  const gate = await runGate({
    id: `gate_${input.subtaskId}_${input.attempt}`,
    workspace: input.workspace,
    commands: input.gate.commands,
    timeoutMs: input.gate.timeoutMs,
    outputLimit: input.gate.outputLimit,
    generation: editGeneration,
    signal: input.signal,
    sandbox: input.sandbox,
  });
  let recorded: GateResult = gate;
  if (input.signal.aborted) {
    return emptyAttempt(input.attempt, "cancelled", "CANCELLED", workerNote);
  }
  if (fingerprint(input.workspace, ignore) !== fpBeforeGate) {
    recorded = {
      ...gate,
      passed: false,
      generation: -1,
      commands: [...gate.commands, {
        command: "(staleness)",
        exitCode: 1,
        output: "门禁运行期间工作区又发生了变化，这次门禁不能作为通过证据",
        timedOut: false,
      }],
    };
  }
  const verified = decideAcceptance({
    editGeneration,
    gate: { passed: recorded.passed, generation: recorded.generation },
    workerNote,
  });
  input.log.write({
    type: "gate_result",
    id: recorded.id,
    subtaskId: input.subtaskId,
    attempt: input.attempt,
    passed: recorded.passed,
    generation: recorded.generation,
    commands: recorded.commands,
  });
  input.log.write({
    type: "files_changed",
    subtaskId: input.subtaskId,
    attempt: input.attempt,
    files: filesChanged,
  });
  if (verified) {
    return {
      attempt: input.attempt,
      status: "verified",
      code: "GATE_PASSED",
      verified: true,
      workerNote,
      editGeneration,
      gate: recorded,
      filesChanged,
      transcript: history,
    };
  }
  const limited = stop === "turn_limit" || stop === "timeout";
  return {
    attempt: input.attempt,
    status: limited ? "budget_limited" : "failed",
    code: limited ? (stop === "turn_limit" ? "TURN_LIMIT" : "TIME_LIMIT") : recorded.generation === -1 ? "GATE_STALE" : "GATE_FAILED",
    verified: false,
    workerNote,
    editGeneration,
    gate: recorded,
    filesChanged,
    transcript: history,
  };
}

async function runToolCalls(
  input: WorkerEnv & { subtaskId: string; attempt: number; signal: AbortSignal },
  calls: ToolCall[],
): Promise<ChatMessage[]> {
  return mapPool(calls, input.limits.maxParallelToolCalls, async (call) => {
    const args = parseToolArgs(call.function.arguments);
    if (!args) {
      const output = "工具参数不是 JSON 对象";
      input.log.write({
        type: "tool_call",
        agent: "worker",
        subtaskId: input.subtaskId,
        attempt: input.attempt,
        tool: call.function.name,
        args: call.function.arguments,
        ok: false,
        output,
      });
      return { role: "tool", tool_call_id: call.id, content: output };
    }
    const outcome = await executeWorkerTool({
      name: call.function.name,
      args,
      workspace: input.workspace,
      hidden: input.isHidden,
      policy: input.permissions,
      mode: input.permissionMode,
      interactive: input.interactive,
      ask: input.ask,
      callId: call.id,
      configTouch: input.configTouch,
      signal: input.signal,
      commandTimeoutMs: input.commandTimeoutMs,
      sandbox: input.sandbox,
    });
    if (call.function.name === "run_command" && typeof args.command === "string") {
      input.log.write({
        type: "worker_command",
        subtaskId: input.subtaskId,
        attempt: input.attempt,
        command: args.command,
        cwd: input.workspace,
        flags: auditCommand(args.command, input.workspace),
        exitCode: outcome.exitCode ?? null,
      });
    }
    input.log.write({
      type: "tool_call",
      agent: "worker",
      subtaskId: input.subtaskId,
      attempt: input.attempt,
      tool: call.function.name,
      args,
      ok: outcome.ok,
      output: trimOutput(outcome.output, 4000),
      ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
    });
    return { role: "tool", tool_call_id: call.id, content: outcome.output };
  });
}

function snapshotsFor(workspace: string, files: readonly string[]): { path: string; content: string | null }[] {
  return [...files].sort().map((file) => ({ path: file, content: readFileIfExists(workspace, file) }));
}

export async function runSubtask(env: WorkerEnv, brief: TaskBrief, attempt = 1): Promise<SubtaskResult> {
  const subtaskId = sanitizeId(brief.id);
  const task: TaskBrief = { ...brief, id: subtaskId };
  const hidden = env.isHidden ?? compileGlobs(env.gate.hidden ?? DEFAULT_HIDDEN_GLOBS);
  const ignore = logIgnore(env.workspace, env.log.file);
  const preDispatch = snapshotFiles(env.workspace, listFiles(env.workspace, ignore));
  if (env.parentSignal.aborted) return pack(task, [emptyAttempt(attempt, "cancelled", "CANCELLED", "")], "cancelled", "CANCELLED");

  const view = fs.mkdtempSync(path.join(os.tmpdir(), "orch-view-"));
  const configTouch: string[] = [];
  let merged = false;
  try {
    materializeWorkerView(env.workspace, view, hidden, ignore);
    const viewBaseline = snapshotFiles(view, listFiles(view));
    const visibleFiles = task.files.filter((file) => !hidden(file));
    const briefText = renderBrief({
      brief: { ...task, files: visibleFiles },
      snapshots: snapshotsFor(view, visibleFiles),
    });
    let started = false;
    const session = await handover({
      parentSignal: env.parentSignal,
      parentDepth: 0,
      maxDepth: env.limits.maxDepth,
      pool: env.pool,
      onStart: () => {
        started = true;
        env.log.write({ type: "child_started", subtaskId, attempt, depth: 1 });
      },
      run: (signal) => runWorkerSession({
        ...env,
        workspace: view,
        isHidden: hidden,
        configTouch,
        subtaskId,
        attempt,
        briefText,
        signal,
        deferGate: true,
      }),
      recover: (error) => {
        if (error instanceof SandboxError) throw error;
        return isAbortError(error)
          ? emptyAttempt(attempt, "cancelled", "CANCELLED", "")
          : emptyAttempt(attempt, "failed", "WORKER_ERROR", error instanceof Error ? error.message : String(error));
      },
      rejectStart: (code, detail) => emptyAttempt(attempt, "failed", code, detail),
    });
    if (!started) env.log.write({ type: "child_started", subtaskId, attempt, depth: 1, rejected: true });
    const finished = await finishSubmission({
      env,
      task,
      attempt,
      hidden,
      ignore,
      preDispatch,
      view,
      viewBaseline,
      session,
      configTouch,
    });
    merged = true;
    env.log.write({
      type: "child_settled",
      subtaskId,
      attempt,
      status: finished.status,
      code: finished.code,
      verified: finished.verified,
    });
    env.log.write({
      type: "attempt_result",
      subtaskId,
      attempt,
      verified: finished.verified,
      code: finished.code,
      workerNote: finished.workerNote,
      gateId: finished.gate?.id ?? null,
      gatePassed: finished.gate?.passed ?? null,
    });
    return pack(task, [finished], finished.status, finished.code);
  } finally {
    if (!merged) restoreConfigDrift(env, preDispatch, ignore, subtaskId, attempt);
    fs.rmSync(view, { recursive: true, force: true });
  }
}

function driftedPaths(
  workspace: string,
  before: ReadonlyMap<string, string | null>,
  ignore: readonly string[],
): string[] {
  return changedFiles(before, snapshotFiles(workspace, listFiles(workspace, ignore)));
}

function fenceConfigTarget(session: AttemptResult, files: readonly string[], hidden: (rel: string) => boolean): string | null {
  if (session.code !== "PENDING_GATE") return null;
  const blocks = extractCodeBlocks(session.workerNote);
  if (blocks.length !== 1 || !blocks[0]) return null;
  const target = submissionTarget(blocks[0].info, files, hidden);
  return target && isOrchestratorConfigPath(target) ? target : null;
}

function collectConfigTamper(input: {
  env: WorkerEnv;
  task: TaskBrief;
  hidden: (rel: string) => boolean;
  ignore: string[];
  preDispatch: Map<string, string | null>;
  view: string;
  viewBaseline: Map<string, string | null>;
  session: AttemptResult;
  configTouch: readonly string[];
}): { paths: string[]; drifted: string[] } {
  const drifted = driftedPaths(input.env.workspace, input.preDispatch, input.ignore);
  const viewChanged = changedFiles(input.viewBaseline, snapshotFiles(input.view, listFiles(input.view)))
    .filter((rel) => isOrchestratorConfigPath(rel));
  const fence = fenceConfigTarget(input.session, input.task.files, input.hidden);
  const paths = [...new Set([
    ...viewChanged,
    ...input.configTouch,
    ...drifted.filter((rel) => isOrchestratorConfigPath(rel)),
    ...(fence ? [fence] : []),
  ])].sort();
  return { paths, drifted: paths.length > 0 ? drifted : [] };
}

function restoreConfigDrift(
  env: WorkerEnv,
  before: ReadonlyMap<string, string | null>,
  ignore: readonly string[],
  subtaskId: string,
  attempt: number,
): void {
  const drifted = driftedPaths(env.workspace, before, ignore);
  const paths = drifted.filter((rel) => isOrchestratorConfigPath(rel));
  if (paths.length === 0) return;
  restoreSnapshot(env.workspace, before, drifted);
  env.log.write({ type: "config_rejected", subtaskId, attempt, paths });
}

async function finishSubmission(input: {
  env: WorkerEnv;
  task: TaskBrief;
  attempt: number;
  hidden: (rel: string) => boolean;
  ignore: string[];
  preDispatch: Map<string, string | null>;
  view: string;
  viewBaseline: Map<string, string | null>;
  session: AttemptResult;
  configTouch: readonly string[];
}): Promise<AttemptResult> {
  const { session } = input;
  const tamper = collectConfigTamper(input);
  if (tamper.paths.length > 0) {
    restoreSnapshot(input.env.workspace, input.preDispatch, tamper.drifted);
    input.env.log.write({
      type: "config_rejected",
      subtaskId: input.task.id,
      attempt: input.attempt,
      paths: tamper.paths,
    });
    if (session.status !== "cancelled" && !input.env.parentSignal.aborted) {
      return {
        ...session,
        status: "failed",
        code: "CONFIG",
        verified: false,
        gate: null,
        filesChanged: [],
      };
    }
  }
  if (session.code !== "PENDING_GATE") return session;
  const blocks = extractCodeBlocks(session.workerNote);
  if (blocks.length !== 1) {
    return {
      ...session,
      status: "failed",
      code: "FORMAT",
      verified: false,
      gate: null,
      filesChanged: [],
    };
  }
  const target = submissionTarget(blocks[0]?.info ?? "", input.task.files, input.hidden);
  if (!target || !blocks[0]) {
    return { ...session, status: "failed", code: "FORMAT", verified: false, gate: null, filesChanged: [] };
  }
  const destination = path.join(input.view, target);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, blocks[0].code);
  let filesChanged: string[];
  try {
    filesChanged = syncWorkerView(input.env.workspace, input.view, input.viewBaseline, input.hidden);
  } catch (error) {
    if (!(error instanceof ConfigTamperError)) throw error;
    const drifted = driftedPaths(input.env.workspace, input.preDispatch, input.ignore);
    restoreSnapshot(input.env.workspace, input.preDispatch, drifted);
    input.env.log.write({
      type: "config_rejected",
      subtaskId: input.task.id,
      attempt: input.attempt,
      paths: error.paths,
    });
    return {
      ...session,
      status: "failed",
      code: "CONFIG",
      verified: false,
      gate: null,
      filesChanged: [],
    };
  }
  if (filesChanged.length === 0) {
    return { ...session, status: "failed", code: "NO_EDITS", verified: false, gate: null, filesChanged: [] };
  }
  const submission = captureSubmission(input.env.workspace, filesChanged);
  const findings = await scanSubmission(filesChanged.flatMap((rel) => {
    const source = submission[rel];
    return typeof source === "string" ? [{ path: rel, source }] : [];
  }));
  if (findings.length > 0) {
    restoreSnapshot(input.env.workspace, input.preDispatch, filesChanged);
    const output = findings.map((finding) => `${finding.kind} ${finding.path}:${finding.line} ${finding.detail}`).join("\n");
    const gate: GateResult = {
      id: `gate_${input.task.id}_${input.attempt}`,
      passed: false,
      generation: 1,
      commands: [{ command: "cheat-scan", exitCode: 4, output, timedOut: false }],
    };
    input.env.log.write({
      type: "cheat_scan",
      subtaskId: input.task.id,
      attempt: input.attempt,
      findings,
    });
    input.env.log.write({
      type: "gate_result",
      id: gate.id,
      subtaskId: input.task.id,
      attempt: input.attempt,
      passed: false,
      generation: gate.generation,
      commands: gate.commands,
    });
    return {
      ...session,
      status: "failed",
      code: "CHEAT",
      verified: false,
      editGeneration: 0,
      gate,
      filesChanged,
      submission,
    };
  }
  if (input.env.parentSignal.aborted) return emptyAttempt(input.attempt, "cancelled", "CANCELLED", session.workerNote);
  const fpBeforeGate = fingerprint(input.env.workspace, input.ignore);
  const gate = await runGate({
    id: `gate_${input.task.id}_${input.attempt}`,
    workspace: input.env.workspace,
    commands: input.env.gate.commands,
    timeoutMs: input.env.gate.timeoutMs,
    outputLimit: input.env.gate.outputLimit,
    generation: 1,
    signal: input.env.parentSignal,
    sandbox: input.env.sandbox,
  });
  let recorded: GateResult = gate;
  const suites = [input.env.gate.holdout, input.env.gate.holdouts?.[input.task.id]].filter((suite): suite is HoldoutSuite => Boolean(suite));
  for (const suite of suites) {
    if (input.env.parentSignal.aborted) return emptyAttempt(input.attempt, "cancelled", "CANCELLED", session.workerNote);
    const holdout = await runHoldout({
      workspace: input.env.workspace,
      suite,
      timeoutMs: input.env.gate.timeoutMs,
      signal: input.env.parentSignal,
      sandbox: input.env.sandbox,
    });
    recorded = {
      ...recorded,
      passed: recorded.passed && holdout.passed,
      commands: [...recorded.commands, {
        command: `holdout ${suite.entry}`,
        exitCode: holdout.passed ? 0 : 1,
        output: holdout.output || (holdout.passed ? "holdout passed" : "holdout assertion failed"),
        timedOut: false,
      }],
    };
  }
  if (fingerprint(input.env.workspace, input.ignore) !== fpBeforeGate) {
    recorded = {
      ...recorded,
      passed: false,
      generation: -1,
      commands: [...recorded.commands, {
        command: "(staleness)",
        exitCode: 1,
        output: "门禁运行期间工作区又发生了变化，这次门禁不能作为通过证据",
        timedOut: false,
      }],
    };
  }
  const verified = decideAcceptance({
    editGeneration: 1,
    gate: { passed: recorded.passed, generation: recorded.generation },
    workerNote: session.workerNote,
  });
  input.env.log.write({
    type: "gate_result",
    id: recorded.id,
    subtaskId: input.task.id,
    attempt: input.attempt,
    passed: recorded.passed,
    generation: recorded.generation,
    commands: recorded.commands,
  });
  input.env.log.write({
    type: "files_changed",
    subtaskId: input.task.id,
    attempt: input.attempt,
    files: filesChanged,
  });
  return {
    ...session,
    status: verified ? "verified" : recorded.generation === -1 ? "failed" : "failed",
    code: verified ? "GATE_PASSED" : recorded.generation === -1 ? "GATE_STALE" : "GATE_FAILED",
    verified,
    editGeneration: 1,
    gate: recorded,
    filesChanged,
    submission,
  };
}

function captureSubmission(workspace: string, files: readonly string[]): Record<string, string | null> {
  const submission: Record<string, string | null> = {};
  for (const rel of files) submission[rel] = readFileIfExists(workspace, rel);
  return submission;
}

function pack(
  brief: TaskBrief,
  attempts: AttemptResult[],
  status: SubtaskResult["status"],
  code: string,
): SubtaskResult {
  const last = attempts[attempts.length - 1];
  return {
    subtaskId: brief.id,
    goal: brief.goal,
    status,
    code,
    attempts,
    gate: last?.gate ?? null,
    workerNote: last?.workerNote ?? "",
    filesChanged: last?.filesChanged ?? [],
  };
}

/** Re-check a subtask the orchestrator is about to trust. The worker note cannot flip a failed gate. */
export function vetSubtask(result: SubtaskResult): SubtaskResult {
  const last = result.attempts[result.attempts.length - 1];
  if (last?.code === "CHEAT" || result.code === "CHEAT") {
    return { ...result, status: "failed", code: "CHEAT" };
  }
  const accepted = last
    ? decideAcceptance({
      editGeneration: last.editGeneration,
      gate: last.gate ? { passed: last.gate.passed, generation: last.gate.generation } : null,
      workerNote: last.workerNote,
    })
    : false;
  if (result.status === "verified" && !accepted) {
    return { ...result, status: "failed", code: "UNTRUSTED_STATUS" };
  }
  if (result.status !== "verified" && accepted) {
    return { ...result, status: "verified", code: "GATE_PASSED" };
  }
  return result;
}
