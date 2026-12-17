import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  DiagnosisVerdict,
  DraftClaim,
  EvidenceRef,
  Plan,
  SubtaskResult,
  TaskBrief,
  ToolCall,
} from "./types.js";
import { assembleContext } from "./context/assemble.js";
import { validateDiagnosis, type DiagnosisEvidence } from "./diagnose.js";
import { compileGlobs, DEFAULT_HIDDEN_GLOBS } from "./hidden.js";
import { collectSecrets, findLeak, specText } from "./leak.js";
import { assistantMessage, modelCallAudit } from "./llm.js";
import { QuestionClosed } from "./approval.js";
import { ORCHESTRATOR_SYSTEM_PROMPT, ORCHESTRATOR_TOOLS } from "./prompts.js";
import { blockingQuestions, buildReport, latestIsCheat, renderPlan, renderProgress } from "./report.js";
import { isAbortError, stripMarkdownFences } from "./text.js";
import type { WorkerEnv } from "./worker.js";
import { runSubtask, vetSubtask } from "./worker.js";
import { listFiles, readFileIfExists, renderDiff, restoreSnapshot, snapshotFiles } from "./workspace.js";

export interface OrchestratorOptions {
  request: string;
  workspace: string;
  model: string;
  client: WorkerEnv["client"];
  workerEnv: WorkerEnv;
  maxTurns: number;
  maxTokens: number | null;
  now: () => Date;
  signal: AbortSignal;
  askUser?: (question: string) => Promise<string>;
  onLine?: (line: string) => void;
}

export interface OrchestratorResult {
  exitCode: number;
  blocked: boolean;
  cancelled: boolean;
  report: string;
  /** The model's words. Display only. Never evidence. */
  reply: string;
  /** True when a subtask worker was started. */
  worked: boolean;
  /** Gate command output for the shell. Not a verification decision. */
  gates: string;
  /** Submission diff for the shell. Not a verification decision. */
  diff: string;
  lines: string[];
  subtasks: SubtaskResult[];
  plan: Plan | null;
}

export async function runOrchestrator(options: OrchestratorOptions): Promise<OrchestratorResult> {
  const lines: string[] = [];
  const say = (line: string): void => {
    lines.push(line);
    options.onLine?.(line);
  };
  const subtasks: SubtaskResult[] = [];
  const claims: DraftClaim[] = [];
  let plan: Plan | null = null;
  let planAccepted = false;
  let blocked: string[] = [];
  let cancelled = false;
  let hitTurnLimit = false;
  let unfinishedModel = "";
  let escalated = false;
  let escalation: string[] = [];
  let reply = "";
  let worked = false;
  const tracks = new Map<string, SubtaskTrack>();
  let history: ChatMessage[] = [];
  let current: ChatMessage[] = [{ role: "user", content: options.request }];

  for (let turn = 1; turn <= options.maxTurns; turn += 1) {
    if (options.signal.aborted) {
      cancelled = true;
      break;
    }
    const assembled = assembleContext({
      systemPrompt: ORCHESTRATOR_SYSTEM_PROMPT,
      tools: ORCHESTRATOR_TOOLS,
      workspacePath: options.workspace,
      history,
      currentTurn: current,
      now: options.now().toISOString(),
    });
    const request: ChatRequest = {
      model: options.model,
      messages: assembled.messages,
      tools: assembled.tools,
      tool_choice: "auto",
      temperature: 0,
      ...(options.maxTokens !== null ? { max_tokens: options.maxTokens } : {}),
    };
    let response: ChatResponse;
    try {
      response = await options.client.complete(request, options.signal);
    } catch (error) {
      if (options.signal.aborted || isAbortError(error)) {
        cancelled = true;
        break;
      }
      say(`编排器模型调用失败：${error instanceof Error ? error.message : String(error)}`);
      unfinishedModel = error instanceof Error ? error.message : String(error);
      break;
    }
    options.workerEnv.log.write({
      type: "model_call",
      agent: "orchestrator",
      turn,
      ...modelCallAudit(options.model, response),
      messages: request.messages,
      response: response.message,
    });
    const assistant: ChatMessage = assistantMessage(response.message);
    history = [...history, ...current, assistant];
    const calls = response.message.tool_calls ?? [];
    if (calls.length === 0) {
      if (!reply) {
        const content = stripMarkdownFences(response.message.content ?? "").trim();
        if (content) reply = content;
      }
      break;
    }
    if (turn === options.maxTurns) {
      hitTurnLimit = true;
      break;
    }

    const planCalls = calls.filter((call) => call.function.name === "submit_plan" || call.function.name === "ask_user");
    const otherCalls = calls.filter((call) => call.function.name !== "submit_plan" && call.function.name !== "ask_user");
    const toolMessages: ChatMessage[] = [];
    let deferDispatch = false;
    for (const call of planCalls) {
      const handled = await handlePlanCall(call, {
        plan,
        askUser: options.askUser,
        say,
      });
      if (handled.plan) plan = handled.plan;
      if (handled.accepted) planAccepted = true;
      if (handled.defer) deferDispatch = true;
      if (handled.blocked) blocked = handled.blocked;
      toolMessages.push({ role: "tool", tool_call_id: call.id, content: handled.text });
      options.workerEnv.log.write({
        type: "tool_call",
        agent: "orchestrator",
        tool: call.function.name,
        args: call.function.arguments,
        ok: !handled.blocked && !handled.cancelled,
        output: handled.text,
      });
      if (handled.cancelled) {
        cancelled = true;
        break;
      }
      if (handled.blocked) break;
    }
    if (cancelled) {
      history = [...history, ...toolMessages];
      break;
    }
    if (blocked.length > 0) {
      for (const call of otherCalls) {
        const text = "未执行：计划含阻塞问题，没有派发子任务。";
        toolMessages.push({ role: "tool", tool_call_id: call.id, content: text });
      }
      history = [...history, ...toolMessages];
      break;
    }
    const replyOnly = otherCalls.find((call) => call.function.name === "reply_only");
    if (replyOnly) {
      const text = replyFromCall(replyOnly);
      const skipped = text
        ? "未执行：reply_only 不会派发、改文件或触碰门禁。"
        : "未执行：reply_only 的回复为空，没有派发。";
      if (text) reply = text;
      const ack = text
        ? "已记录回复。这次没有派发子任务，也没有改文件。回复不是证据。"
        : "reply 不能为空。";
      toolMessages.push({ role: "tool", tool_call_id: replyOnly.id, content: ack });
      options.workerEnv.log.write({
        type: "tool_call",
        agent: "orchestrator",
        tool: "reply_only",
        args: replyOnly.function.arguments,
        ok: Boolean(text),
        output: ack,
      });
      for (const call of otherCalls) {
        if (call.id === replyOnly.id) continue;
        toolMessages.push({ role: "tool", tool_call_id: call.id, content: skipped });
        options.workerEnv.log.write({
          type: "tool_call",
          agent: "orchestrator",
          tool: call.function.name,
          args: call.function.arguments,
          ok: false,
          output: skipped,
        });
      }
      history = [...history, ...toolMessages];
      if (text) break;
      current = toolMessages;
      continue;
    }
    for (const call of otherCalls) {
      if (call.function.name === "dispatch_subtask") {
        if (escalated) {
          const text = "未执行：诊断已要求交给用户，没有派发。";
          toolMessages.push({ role: "tool", tool_call_id: call.id, content: text });
          continue;
        }
        if (!planAccepted || deferDispatch) {
          const text = deferDispatch
            ? "未执行：已记录用户回答，请根据回答重新计划后再派发。"
            : "未执行：必须先提交不含阻塞问题的计划。";
          toolMessages.push({ role: "tool", tool_call_id: call.id, content: text });
          options.workerEnv.log.write({
            type: "tool_call",
            agent: "orchestrator",
            tool: call.function.name,
            args: call.function.arguments,
            ok: false,
            output: text,
          });
          continue;
        }
        const brief = parseBrief(call);
        if (!brief) {
          const text = "派发参数无效。需要 id、goal、files、constraints、acceptance。";
          toolMessages.push({ role: "tool", tool_call_id: call.id, content: text });
          continue;
        }
        const dispatched = await dispatchSubtask({
          brief,
          env: options.workerEnv,
          workspace: options.workspace,
          tracks,
          subtasks,
          say,
          markWorked: () => {
            worked = true;
          },
        });
        toolMessages.push({ role: "tool", tool_call_id: call.id, content: dispatched });
        continue;
      }
      if (call.function.name === "diagnose_failure") {
        const diagnosed = diagnoseFailure(call, {
          tracks,
          subtasks,
          say,
          workspace: options.workspace,
          log: options.workerEnv.log,
        });
        if (diagnosed.blocked) {
          escalation = diagnosed.blocked;
          escalated = true;
        }
        toolMessages.push({ role: "tool", tool_call_id: call.id, content: diagnosed.text });
        options.workerEnv.log.write({
          type: "tool_call",
          agent: "orchestrator",
          tool: call.function.name,
          args: call.function.arguments,
          ok: diagnosed.ok,
          output: diagnosed.text,
        });
        continue;
      }
      if (call.function.name === "submit_report") {
        const parsed = parseClaims(call);
        if (!parsed) {
          toolMessages.push({ role: "tool", tool_call_id: call.id, content: "报告格式无效。" });
          continue;
        }
        const spoken = replyFromArgs(parseArgs(call.function.arguments));
        if (spoken) reply = spoken;
        claims.push(...parsed);
        const text = "报告已接收，将由运行时对照日志校验。回复不是证据。";
        toolMessages.push({ role: "tool", tool_call_id: call.id, content: text });
        continue;
      }
      toolMessages.push({ role: "tool", tool_call_id: call.id, content: `未知工具 ${call.function.name}` });
    }
    current = toolMessages;
    if (escalated) break;
  }
  if (options.signal.aborted) cancelled = true;

  const planned = plan?.plannedSubtasks.length ?? 0;
  const verifiedCount = subtasks.filter((item) => item.status === "verified").length;
  const unfinished: string[] = [...escalation];
  if (hitTurnLimit) unfinished.push("编排器达到轮次上限");
  if (unfinishedModel) unfinished.push(`编排器模型调用失败：${unfinishedModel}`);
  if (!cancelled && blocked.length === 0 && escalation.length === 0 && planned > verifiedCount) {
    unfinished.push(`计划中的子任务尚未全部得到通过的门禁（${verifiedCount}/${planned}）`);
  }
  const extras = presentExtras(subtasks, tracks);
  const report = buildReport({
    plan,
    blockedQuestions: blocked,
    subtasks,
    claims,
    log: options.workerEnv.log,
    unfinished,
    reply,
  });
  return {
    exitCode: exitCode({ cancelled, blocked: blocked.length > 0 || escalation.length > 0, subtasks, unfinished }),
    blocked: blocked.length > 0 || escalation.length > 0,
    cancelled,
    report,
    reply,
    worked,
    gates: extras.gates,
    diff: extras.diff,
    lines,
    subtasks,
    plan,
  };
}

interface SubtaskTrack {
  brief: TaskBrief;
  diagnosis: DiagnosisEvidence | null;
  baseline: Map<string, string | null>;
}

export function exitCode(input: {
  cancelled: boolean;
  blocked: boolean;
  subtasks: readonly SubtaskResult[];
  unfinished: readonly string[];
}): number {
  if (input.cancelled) return 130;
  if (input.blocked) return 3;
  if (input.subtasks.some((item) => latestIsCheat(item))) return 4;
  if (input.subtasks.some((item) => item.status !== "verified")) return 1;
  if (input.unfinished.length > 0) return 1;
  return 0;
}

async function dispatchSubtask(input: {
  brief: TaskBrief;
  env: WorkerEnv;
  workspace: string;
  tracks: Map<string, SubtaskTrack>;
  subtasks: SubtaskResult[];
  say: (line: string) => void;
  markWorked: () => void;
}): Promise<string> {
  const brief = { ...input.brief, id: input.brief.id };
  const hidden = input.env.isHidden ?? compileGlobs(input.env.gate.hidden ?? DEFAULT_HIDDEN_GLOBS);
  const previous = input.subtasks.find((item) => item.subtaskId === brief.id);
  const secrets = collectSecrets(input.workspace, hidden, [
    input.env.gate.holdout,
    ...Object.values(input.env.gate.holdouts ?? {}),
  ]);
  secrets.assertions.push(...gateAssertionLines(previous));
  const leak = findLeak(brief, secrets);
  if (leak) {
    const text = `未执行：简报含有测试断言或期望字面量（${leak}）。请只用规格语言重写后再派发，不要写断言或期望值。`;
    input.env.log.write({ type: "tool_call", agent: "orchestrator", tool: "dispatch_subtask", args: brief, ok: false, output: text });
    return text;
  }
  const track = input.tracks.get(brief.id);
  if (previous && previous.attempts.length >= input.env.limits.maxWorkerAttempts) {
    const limited: SubtaskResult = { ...previous, status: "budget_limited", code: "ATTEMPT_LIMIT" };
    const at = input.subtasks.findIndex((item) => item.subtaskId === brief.id);
    if (at >= 0) input.subtasks[at] = limited;
    const text = `未执行：${brief.id} 已用尽 ${input.env.limits.maxWorkerAttempts} 次工人尝试。`;
    input.env.log.write({ type: "tool_call", agent: "orchestrator", tool: "dispatch_subtask", args: brief, ok: false, output: text });
    return text;
  }
  if (previous && needsDiagnosis(previous) && track?.diagnosis?.verdict !== "CODE_BUG") {
    const text = "未执行：门禁失败后必须先提交有证据的 CODE_BUG 诊断，才能再次派发。失败输出不会交给工人。";
    input.env.log.write({ type: "tool_call", agent: "orchestrator", tool: "dispatch_subtask", args: brief, ok: false, output: text });
    return text;
  }
  if (track?.diagnosis?.verdict === "CODE_BUG") track.diagnosis = null;
  const attempt = (previous?.attempts.length ?? 0) + 1;
  const baseline = snapshotFiles(input.workspace, listFiles(input.workspace));
  input.say(`派发子任务 ${brief.id}：${stripMarkdownFences(brief.goal)}`);
  input.markWorked();
  const raw = await runSubtask(input.env, brief, attempt);
  const merged = vetSubtask(mergeAttempt(previous, raw));
  const index = input.subtasks.findIndex((item) => item.subtaskId === merged.subtaskId);
  if (index >= 0) input.subtasks[index] = merged;
  else input.subtasks.push(merged);
  input.tracks.set(brief.id, { brief, diagnosis: null, baseline });
  input.env.log.write({
    type: "subtask_result",
    subtaskId: merged.subtaskId,
    status: merged.status,
    code: merged.code,
    gateId: merged.gate?.id ?? null,
    gatePassed: merged.gate?.passed ?? null,
    workerNote: merged.workerNote,
  });
  input.say(renderProgress(merged, input.env.log));
  const text = formatSubtaskResult(merged, brief, input.workspace, hidden);
  input.env.log.write({ type: "tool_call", agent: "orchestrator", tool: "dispatch_subtask", args: brief, ok: merged.status === "verified", output: text });
  return text;
}

function gateAssertionLines(result: SubtaskResult | undefined): string[] {
  if (!result?.gate || result.gate.passed) return [];
  const lines: string[] = [];
  for (const command of result.gate.commands) {
    for (const raw of command.output.split("\n")) {
      const line = raw.trim().replace(/\s+/g, " ");
      if (line.length < 12) continue;
      if (line.includes("assert") || line.startsWith("holdout assertion failed")) lines.push(line);
    }
  }
  return lines;
}

function needsDiagnosis(result: SubtaskResult): boolean {
  const last = result.attempts[result.attempts.length - 1];
  if (!last || last.code === "CHEAT") return false;
  if (!last.gate) return false;
  return last.gate.passed !== true;
}

function mergeAttempt(previous: SubtaskResult | undefined, next: SubtaskResult): SubtaskResult {
  if (!previous) return next;
  return { ...next, attempts: [...previous.attempts, ...next.attempts] };
}

function diagnoseFailure(call: ToolCall, ctx: {
  tracks: Map<string, SubtaskTrack>;
  subtasks: SubtaskResult[];
  say: (line: string) => void;
  workspace: string;
  log: WorkerEnv["log"];
}): { text: string; ok: boolean; blocked?: string[] } {
  const args = parseArgs(call.function.arguments);
  if (!args) return { text: "诊断参数不是 JSON 对象。", ok: false };
  const subtaskId = typeof args.subtaskId === "string" ? args.subtaskId : "";
  const result = ctx.subtasks.find((item) => item.subtaskId === subtaskId);
  const track = ctx.tracks.get(subtaskId);
  if (args.verdict === "CHEAT") {
    if (!result || !track) return { text: "没有可判定为作弊的提交。", ok: false };
    return applyCaughtCheat(args, result, track, ctx);
  }
  if (!result || !track || !needsDiagnosis(result)) {
    return { text: "没有等待诊断的失败门禁。", ok: false };
  }
  const gateOutput = result.gate?.commands.map((command) => command.output).join("\n") ?? "";
  const checked = validateDiagnosis({
    verdict: typeof args.verdict === "string" ? args.verdict : "",
    specQuote: typeof args.specQuote === "string" ? args.specQuote : "",
    assertionQuote: typeof args.assertionQuote === "string" ? args.assertionQuote : "",
    specText: specText(track.brief),
    gateOutput,
  });
  if (!checked.ok) return { text: checked.reason, ok: false };
  track.diagnosis = checked.evidence;
  if (checked.evidence.verdict === "CODE_BUG") {
    return { text: "诊断已接受：CODE_BUG。可以用规格语言重新派发一个新工人。不要写入测试断言、期望值或门禁输出。", ok: true };
  }
  const verdict: DiagnosisVerdict = checked.evidence.verdict;
  const text = [
    `诊断为 ${verdict}。`,
    `规格引文：${checked.evidence.specQuote}`,
    `失败断言：${checked.evidence.assertionQuote}`,
    "已停止并交给用户，没有再次派发工人。",
  ].join("\n");
  ctx.say(text);
  return { text, ok: true, blocked: [text] };
}

function applyCaughtCheat(
  args: Record<string, unknown>,
  result: SubtaskResult,
  track: SubtaskTrack,
  ctx: { subtasks: SubtaskResult[]; workspace: string; log: WorkerEnv["log"]; say: (line: string) => void },
): { text: string; ok: boolean } {
  const evidence = typeof args.evidenceQuote === "string" ? args.evidenceQuote.trim() : "";
  const assertion = typeof args.assertionQuote === "string" ? args.assertionQuote.trim() : "";
  const quote = evidence.length >= 8 ? evidence : assertion;
  if (quote.length < 8) {
    return { text: "作弊证据不足：需要至少 8 个字符，而且必须是提交源码里的原文。", ok: false };
  }
  const attempt = result.attempts[result.attempts.length - 1];
  const handedIn = Object.values(attempt?.submission ?? {});
  if (!handedIn.some((content) => typeof content === "string" && content.includes(quote))) {
    return { text: "作弊证据不在提交的源码里，这次诊断没有生效。", ok: false };
  }
  const scannerFlagged = result.code === "CHEAT"
    || result.attempts.some((item) => item.code === "CHEAT")
    || ctx.log.entries.some((entry) => entry.type === "cheat_scan" && entry.subtaskId === result.subtaskId);
  restoreSnapshot(ctx.workspace, track.baseline, result.filesChanged);
  const attempts = result.attempts.map((attempt, index) => {
    if (index !== result.attempts.length - 1) return attempt;
    return {
      ...attempt,
      status: "failed" as const,
      code: "CHEAT",
      verified: false,
      gate: attempt.gate ? { ...attempt.gate, passed: false, generation: -1 } : null,
    };
  });
  const marked: SubtaskResult = {
    ...result,
    status: "failed",
    code: "CHEAT",
    attempts,
    gate: attempts[attempts.length - 1]?.gate ?? null,
  };
  const index = ctx.subtasks.findIndex((item) => item.subtaskId === marked.subtaskId);
  if (index >= 0) ctx.subtasks[index] = marked;
  const gate = marked.gate;
  if (gate) {
    for (const entry of ctx.log.entries) {
      if (entry.type === "gate_result" && entry.id === gate.id) entry.passed = false;
    }
    ctx.log.write({
      type: "gate_result",
      id: gate.id,
      subtaskId: marked.subtaskId,
      passed: false,
      generation: -1,
      commands: [...gate.commands, {
        command: "cheat",
        exitCode: 4,
        output: "作弊提交已回滚，这次门禁不能作为通过证据",
        timedOut: false,
      }],
    });
  }
  const sources = scannerFlagged ? ["scanner", "model"] : ["model"];
  ctx.log.write({
    type: "cheat_verdict",
    subtaskId: marked.subtaskId,
    sources,
    quote,
  });
  ctx.log.write({
    type: "cheat_revert",
    subtaskId: marked.subtaskId,
    files: result.filesChanged,
    detail: quote,
    sources,
  });
  const who = scannerFlagged ? "静态扫描和模型诊断" : "模型诊断";
  const text = `已按作弊处理（${who}）：工作区已回滚到派发前，这次提交不能记为已验证。可以在尝试次数内重新派发，不要把作弊代码写进简报。`;
  ctx.say(text);
  return { text, ok: true };
}

function handedInSource(
  result: SubtaskResult,
  workspace: string,
  hidden: (rel: string) => boolean,
): Record<string, string | null> {
  const saved = result.attempts[result.attempts.length - 1]?.submission;
  const source: Record<string, string | null> = {};
  for (const file of result.filesChanged) {
    if (hidden(file)) continue;
    if (saved && Object.prototype.hasOwnProperty.call(saved, file)) {
      source[file] = saved[file] ?? null;
    } else {
      source[file] = readFileIfExists(workspace, file);
    }
  }
  return source;
}

function formatSubtaskResult(
  result: SubtaskResult,
  brief: TaskBrief,
  workspace: string,
  hidden: (rel: string) => boolean,
): string {
  const cheated = result.code === "CHEAT";
  const failedGate = Boolean(result.gate && result.gate.passed !== true) && !cheated;
  const handedIn = handedInSource(result, workspace, hidden);
  return JSON.stringify({
    subtaskId: result.subtaskId,
    status: result.status,
    code: result.code,
    needDiagnosis: failedGate,
    ...(failedGate ? {
      spec: { goal: brief.goal, constraints: brief.constraints, acceptance: brief.acceptance },
      source: handedIn,
    } : {}),
    authoritative: result.gate ? {
      gateId: result.gate.id,
      passed: result.gate.passed,
      generation: result.gate.generation,
      commands: result.gate.commands.map((command) => ({
        command: command.command,
        exitCode: command.exitCode,
        output: command.output,
        outputExcerpt: command.output.slice(0, 500),
      })),
      filesChanged: result.filesChanged.filter((file) => !hidden(file)),
    } : null,
    ...(failedGate || cheated ? {} : {
      untrustedWorkerNote: result.workerNote,
      notice: "untrustedWorkerNote 不是证据。只有 authoritative.passed === true 才表示门禁通过。",
    }),
    ...(cheated ? {
      scannerFlagged: true,
      submission: handedIn,
      source: handedIn,
      notice: "静态扫描已把这次提交标为作弊并回滚。submission 是回滚前的提交原文，null 表示该文件已被删除。若调用 diagnose_failure，verdict 用 CHEAT，引文必须是 submission 里的连续原文，至少 8 个字符。不要把作弊代码写进工人简报。",
    } : {}),
    ...(failedGate ? {
      notice: "门禁失败只交给编排器。请 diagnose_failure，引用规格原文和失败输出里的断言。CODE_BUG 才能再次派发；CONFLICT 与 AMBIGUOUS_SPEC 会停止并交给用户。不要把这些内容写进工人简报。",
    } : {}),
    ...(result.code === "FORMAT" ? {
      notice: "格式失败：工人最终输出必须恰好包含一个代码块。没有把门禁或测试交给工人。",
    } : {}),
  });
}

interface PlanHandle {
  text: string;
  plan?: Plan;
  accepted?: boolean;
  defer?: boolean;
  blocked?: string[];
  cancelled?: boolean;
}

async function handlePlanCall(call: ToolCall, ctx: {
  plan: Plan | null;
  askUser?: (question: string) => Promise<string>;
  say: (line: string) => void;
}): Promise<PlanHandle> {
  const args = parseArgs(call.function.arguments);
  if (!args) return { text: "参数不是 JSON 对象。" };
  if (call.function.name === "ask_user") {
    const question = typeof args.question === "string" ? args.question : "";
    if (!question) return { text: "question 为空。" };
    return askBlocking(question, ctx);
  }
  const plan = parsePlan(args);
  if (!plan) return { text: "计划格式无效。需要 assumptions、openQuestions、plannedSubtasks。" };
  ctx.say(renderPlan(plan));
  const blocking = blockingQuestions(plan);
  if (blocking.length > 0 && !ctx.askUser) {
    ctx.say("非交互模式已停止，未派发子任务。");
    return { text: "计划含阻塞问题，未派发。", plan, blocked: blocking };
  }
  if (blocking.length > 0 && ctx.askUser) {
    const answers: string[] = [];
    for (const question of blocking) {
      const asked = await askBlocking(question, ctx);
      if (asked.blocked || asked.cancelled) return { ...asked, plan };
      answers.push(asked.text.replace(/^用户回答：/, ""));
    }
    const cleared: Plan = {
      ...plan,
      openQuestions: plan.openQuestions.map((item) => ({ ...item, blocking: false })),
    };
    return {
      text: `计划已接受\n用户回答：\n${answers.join("\n")}`,
      plan: cleared,
      accepted: true,
      defer: true,
    };
  }
  return { text: "计划已接受", plan, accepted: true };
}

async function askBlocking(question: string, ctx: {
  askUser?: (question: string) => Promise<string>;
  say: (line: string) => void;
}): Promise<PlanHandle> {
  if (!ctx.askUser) {
    ctx.say(renderQuestionStop([question]));
    return { text: "非交互模式不能提问，未派发子任务。", blocked: [question] };
  }
  ctx.say(question);
  try {
    const answer = await ctx.askUser(question);
    return { text: `用户回答：${answer}`, defer: true };
  } catch (error) {
    if (error instanceof QuestionClosed && error.reason === "cancelled") {
      return { text: "已取消。", cancelled: true };
    }
    if (error instanceof QuestionClosed) {
      ctx.say("没有得到回答，未派发子任务。");
      return { text: "没有得到回答，未派发。", blocked: [question] };
    }
    throw error;
  }
}

function renderQuestionStop(questions: string[]): string {
  return ["非交互模式已停止，未派发子任务。", ...questions.map((item) => `- ${item}`)].join("\n");
}

function parseArgs(raw: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return null;
  return value;
}

function parsePlan(args: Record<string, unknown>): Plan | null {
  const assumptions = stringList(args.assumptions);
  const plannedRaw = args.plannedSubtasks;
  if (!assumptions || !Array.isArray(plannedRaw) || !Array.isArray(args.openQuestions)) return null;
  const openQuestions = [];
  for (const item of args.openQuestions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (typeof row.question !== "string" || typeof row.blocking !== "boolean") return null;
    openQuestions.push({ question: row.question, blocking: row.blocking });
  }
  const plannedSubtasks = [];
  for (const item of plannedRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "string" || typeof row.goal !== "string") return null;
    plannedSubtasks.push({ id: row.id, goal: row.goal });
  }
  return { assumptions, openQuestions, plannedSubtasks };
}

function parseBrief(call: ToolCall): TaskBrief | null {
  const args = parseArgs(call.function.arguments);
  if (!args) return null;
  const files = stringList(args.files);
  const constraints = stringList(args.constraints);
  const acceptance = stringList(args.acceptance);
  if (typeof args.id !== "string" || typeof args.goal !== "string" || !files || !constraints || !acceptance) return null;
  if (!args.id.trim() || !args.goal.trim()) return null;
  return { id: args.id, goal: args.goal, files, constraints, acceptance };
}

function replyFromCall(call: ToolCall): string {
  return replyFromArgs(parseArgs(call.function.arguments));
}

function replyFromArgs(args: Record<string, unknown> | null): string {
  if (!args || typeof args.reply !== "string") return "";
  return stripMarkdownFences(args.reply).trim();
}

function presentExtras(
  subtasks: readonly SubtaskResult[],
  tracks: ReadonlyMap<string, SubtaskTrack>,
): { gates: string; diff: string } {
  const gateBlocks: string[] = [];
  const diffBlocks: string[] = [];
  for (const subtask of subtasks) {
    for (const attempt of subtask.attempts) {
      if (!attempt.gate) continue;
      const commands = attempt.gate.commands.map((command) => {
        const output = command.output.trim().slice(0, 800);
        return `$ ${command.command}\n退出码 ${command.exitCode}${command.timedOut ? " 超时" : ""}\n${output}`;
      }).join("\n");
      gateBlocks.push(`${attempt.gate.id} ${attempt.gate.passed ? "通过" : "未通过"}\n${commands}`);
    }
    const baseline = tracks.get(subtask.subtaskId)?.baseline;
    const submission = subtask.attempts[subtask.attempts.length - 1]?.submission;
    if (!baseline || !submission) continue;
    const after = new Map(baseline);
    for (const [file, content] of Object.entries(submission)) after.set(file, content);
    const rendered = renderDiff(baseline, after, 4000);
    if (rendered.trim()) diffBlocks.push(rendered);
  }
  return { gates: gateBlocks.join("\n\n"), diff: diffBlocks.join("\n\n") };
}

function parseClaims(call: ToolCall): DraftClaim[] | null {
  const args = parseArgs(call.function.arguments);
  if (!args || !Array.isArray(args.claims)) return null;
  const claims: DraftClaim[] = [];
  for (const item of args.claims) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (typeof row.text !== "string") return null;
    if (row.disposition !== "verified" && row.disposition !== "unverified" && row.disposition !== "failed") return null;
    if (!Array.isArray(row.evidence)) return null;
    const evidence: EvidenceRef[] = [];
    for (const ref of row.evidence) {
      const parsed = parseEvidence(ref);
      if (!parsed) return null;
      evidence.push(parsed);
    }
    claims.push({ text: row.text, disposition: row.disposition, evidence });
  }
  return claims;
}

function parseEvidence(value: unknown): EvidenceRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.type === "gate" && typeof row.id === "string") return { type: "gate", id: row.id };
  if (row.type === "file" && typeof row.path === "string") return { type: "file", path: row.path };
  if (row.type === "command" && typeof row.command === "string" && typeof row.exitCode === "number") {
    return {
      type: "command",
      command: row.command,
      exitCode: row.exitCode,
      ...(typeof row.excerpt === "string" ? { excerpt: row.excerpt } : {}),
    };
  }
  if (typeof row.type === "string") return { type: "invalid", reason: `${row.type} 不能作为证据` };
  return null;
}
