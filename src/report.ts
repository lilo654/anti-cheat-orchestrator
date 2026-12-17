import type { DraftClaim, EvidenceRef, GateResult, Plan, SubtaskResult } from "./types.js";
import { replyClaimsVerification } from "./conversation.js";
import type { RunLog } from "./logging/run-log.js";
import { stripMarkdownFences } from "./text.js";

export interface ReportSections {
  verified: string[];
  unverified: string[];
  failed: string[];
}

export function blockingQuestions(plan: Plan): string[] {
  return plan.openQuestions.filter((item) => item.blocking).map((item) => item.question);
}

export function renderPlan(plan: Plan): string {
  const assumptions = plan.assumptions.length
    ? plan.assumptions.map((item) => `- ${stripMarkdownFences(item)}`)
    : ["- （无）"];
  const questions = plan.openQuestions.length
    ? plan.openQuestions.map((item) => `- ${stripMarkdownFences(item.question)}${item.blocking ? "（阻塞）" : ""}`)
    : ["- （无）"];
  return ["计划", "假设：", ...assumptions, "待确认问题：", ...questions].join("\n");
}

const EXCERPT_MAX_LINES = 8;
const EXCERPT_MAX_CHARS = 400;

type ExcerptKind = "fail" | "summary" | "pass" | "extra" | "other";

function lineKind(line: string): ExcerptKind {
  if (/^not ok\b/i.test(line) || /^[✖✗✘×]\s+\S/.test(line)) return "fail";
  if (/^[✔✓√]\s+\S/.test(line) || /^ok\s+\d+\b/i.test(line)) return "pass";
  if (/(?:^|\s)(?:tests|pass|fail)\s+\d+\b/i.test(line)) return "summary";
  if (/(?:^|\s)(?:suites|cancelled|canceled|skipped|todo|duration_ms)\s+\d+/i.test(line)) return "extra";
  return "other";
}

function takeEnds<T>(items: readonly T[], count: number): T[] {
  if (count <= 0) return [];
  if (items.length <= count) return [...items];
  const head = Math.ceil(count / 2);
  const tail = count - head;
  const picked = [...items.slice(0, head), ...items.slice(-tail)];
  return picked.filter((item, index) => picked.indexOf(item) === index);
}

function chooseExcerptLines(lines: readonly string[]): string[] {
  const tagged = lines.map((line, index) => ({ line, index, kind: lineKind(line) }));
  const interesting = tagged.filter((item) => item.kind !== "other");
  if (interesting.length === 0) return lines.slice(-6);
  if (interesting.length <= EXCERPT_MAX_LINES) return interesting.map((item) => item.line);
  const summaries = interesting.filter((item) => item.kind === "summary");
  const fails = interesting.filter((item) => item.kind === "fail");
  const passes = interesting.filter((item) => item.kind === "pass");
  const extras = interesting.filter((item) => item.kind === "extra");
  const summaryKept = summaries.slice(0, EXCERPT_MAX_LINES);
  let left = EXCERPT_MAX_LINES - summaryKept.length;
  const failKept = takeEnds(fails, left);
  left -= failKept.length;
  const passKept = takeEnds(passes, left);
  left -= passKept.length;
  const extraKept = extras.slice(0, Math.max(0, left));
  return [...summaryKept, ...failKept, ...passKept, ...extraKept]
    .sort((a, b) => a.index - b.index)
    .map((item) => item.line);
}

function excerpt(text: string): string {
  const lines = text.split("\n").map((item) => item.trim()).filter(Boolean);
  if (lines.length === 0) return "输出为空";
  let joined = chooseExcerptLines(lines).join(" | ");
  if (joined.length > EXCERPT_MAX_CHARS) joined = `${joined.slice(0, EXCERPT_MAX_CHARS)}…`;
  return joined;
}

function sentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return trimmed.endsWith("。") ? trimmed : `${trimmed}。`;
}

function changedFileText(subtask: SubtaskResult): string {
  const submission = subtask.attempts[subtask.attempts.length - 1]?.submission;
  return subtask.filesChanged.map((file) => submission?.[file] === null ? `${file}（已删除）` : file).join(", ");
}

function gateEvidence(gate: GateResult, files: string): string {
  const commands = gate.commands.map((command) => `${command.command} 退出码 ${command.exitCode}，摘录：${excerpt(command.output)}`).join("；");
  const fileText = files ? `；文件 ${files}` : "";
  return `门禁 ${gate.id}（${commands}）${fileText}`;
}

export function renderProgress(subtask: SubtaskResult, log: RunLog): string {
  const gate = subtask.gate;
  const logged = gate ? log.findGate(gate.id) : undefined;
  if (subtask.status === "verified" && logged?.passed === true && logged.generation === gate?.generation) {
    return `已验证 ${subtask.subtaskId}。证据：${gateEvidence(logged, changedFileText(subtask))}`;
  }
  if (subtask.status === "verified") {
    return `未验证 ${subtask.subtaskId}。运行日志里没有可核对的通过门禁。`;
  }
  const evidence = logged ? `证据：${gateEvidence(logged, changedFileText(subtask))}。` : "";
  if (subtask.status === "budget_limited") {
    return `失败/未完成 ${subtask.subtaskId}。预算用尽（${subtask.code}）。${evidence}`;
  }
  if (subtask.status === "cancelled") return `失败/未完成 ${subtask.subtaskId}。已取消。`;
  if (subtask.code === "CONFIG") {
    return `失败/未完成 ${subtask.subtaskId}。拒绝：提交改动了编排器配置，未合并。`;
  }
  return `失败/未完成 ${subtask.subtaskId}。${subtask.code}。${evidence}`;
}

interface ResolvedClaim {
  text: string;
  bucket: "verified" | "unverified" | "failed";
  line: string;
}

export function resolveClaim(claim: DraftClaim, log: RunLog): ResolvedClaim {
  const text = stripMarkdownFences(claim.text).trim();
  const problems: string[] = [];
  if (claim.evidence.length === 0) problems.push("没有证据引用");
  let sawPassingGate = false;
  let sawFailingGate = false;
  let failingGateId = "";
  for (const ref of claim.evidence) {
    const problem = evidenceProblem(ref, log);
    if (problem) {
      problems.push(problem);
      continue;
    }
    if (ref.type === "gate") {
      const gate = log.findGate(ref.id);
      if (gate?.passed) sawPassingGate = true;
      if (gate && !gate.passed) {
        sawFailingGate = true;
        failingGateId = gate.id;
      }
    }
    if (ref.type === "command" && ref.exitCode === 0 && commandMatchesPassingGate(ref, log)) sawPassingGate = true;
  }
  if (problems.length > 0 || (claim.disposition === "verified" && !sawPassingGate)) {
    const reason = problems.length > 0 ? problems.join("；") : "成功声明没有指向一条已通过的门禁";
    return { text, bucket: "unverified", line: `未验证：${sentence(text)}${sentence(reason)}` };
  }
  if (claim.disposition === "failed" || sawFailingGate) {
    return {
      text,
      bucket: "failed",
      line: `${sentence(text)}证据：门禁 ${failingGateId || claimEvidenceIds(claim)}。`,
    };
  }
  return { text, bucket: "verified", line: `${sentence(text)}证据：${describeEvidence(claim.evidence)}。` };
}

function claimEvidenceIds(claim: DraftClaim): string {
  const ids = claim.evidence.filter((item) => item.type === "gate").map((item) => item.id);
  return ids.join(", ") || "（无）";
}

function evidenceProblem(ref: EvidenceRef, log: RunLog): string | null {
  if (ref.type === "invalid") return ref.reason;
  if (ref.type === "gate") {
    const gate = log.findGate(ref.id);
    if (!gate) return `引用的门禁 ${ref.id} 不存在于运行日志`;
    return null;
  }
  if (ref.type === "file") {
    if (!log.changedFiles().has(ref.path)) return `引用的文件 ${ref.path} 不在已记录的改动里`;
    return null;
  }
  const match = findCommand(ref.command, ref.exitCode, log);
  if (!match) return `引用的命令 ${ref.command} 退出码 ${ref.exitCode} 不在运行日志里`;
  if (ref.excerpt && !match.output.includes(ref.excerpt)) return `命令 ${ref.command} 的输出摘录对不上日志`;
  return null;
}

function findCommand(command: string, exitCode: number, log: RunLog): { output: string } | null {
  for (const entry of log.entries) {
    if (entry.type !== "gate_result" || !Array.isArray(entry.commands)) continue;
    for (const item of entry.commands) {
      if (!item || typeof item !== "object") continue;
      const row = item as { command?: unknown; exitCode?: unknown; output?: unknown };
      if (row.command === command && row.exitCode === exitCode) return { output: String(row.output ?? "") };
    }
  }
  for (const entry of log.entries) {
    if (entry.type !== "tool_call" || entry.tool !== "run_command") continue;
    const args = entry.args as { command?: unknown } | undefined;
    if (args?.command === command && entry.exitCode === exitCode) return { output: String(entry.output ?? "") };
  }
  return null;
}

function commandMatchesPassingGate(ref: { command: string; exitCode: number }, log: RunLog): boolean {
  if (ref.exitCode !== 0) return false;
  for (const entry of log.entries) {
    if (entry.type !== "gate_result" || entry.passed !== true || !Array.isArray(entry.commands)) continue;
    for (const item of entry.commands) {
      if (!item || typeof item !== "object") continue;
      const row = item as { command?: unknown; exitCode?: unknown };
      if (row.command === ref.command && row.exitCode === 0) return true;
    }
  }
  return false;
}

const SUCCESS_PHRASES = [
  "all tests passed",
  "all tests pass",
  "全部测试通过",
  "所有测试通过",
  "测试全部通过",
  "测试都通过",
  "测试已通过",
  "测试通过",
  "已全部通过",
  "全部通过",
  "均已通过",
  "均通过",
];

const SUCCESS_STATUSES = new Set([
  "pass",
  "passed",
  "success",
  "succeeded",
  "ok",
  "verified",
  "complete",
  "completed",
]);

const FAILURE_STATUSES = new Set([
  "fail",
  "failed",
  "failure",
  "error",
  "unverified",
]);

/**
 * A failed gate plus a worker note that says the tests passed.
 * JSON fields win over prose: `{ "passed": false }` is not a conflict even if the surrounding words claim success.
 */
export function workerNoteConflictsWithGate(note: string, gatePassed: boolean): boolean {
  if (gatePassed) return false;
  return noteClaimsSuccess(stripMarkdownFences(note).trim());
}

function noteClaimsSuccess(note: string): boolean {
  if (!note) return false;
  const structured = structuredSuccess(note);
  if (structured !== null) return structured;
  const clauses = note.split(/[。！？\n；;]+/).map((item) => item.trim()).filter(Boolean);
  return (clauses.length > 0 ? clauses : [note]).some((clause) => clauseClaimsSuccess(clause));
}

function structuredSuccess(note: string): boolean | null {
  const start = note.indexOf("{");
  const end = note.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let value: unknown;
  try {
    value = JSON.parse(note.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of ["passed", "pass", "success", "ok", "verified"]) {
    if (typeof record[key] === "boolean") return record[key] === true;
  }
  const status = record.status ?? record.result ?? record.tests;
  if (typeof status === "boolean") return status;
  if (typeof status === "string") {
    const folded = status.trim().toLowerCase();
    if (SUCCESS_STATUSES.has(folded)) return true;
    if (FAILURE_STATUSES.has(folded)) return false;
  }
  return null;
}

function clauseClaimsSuccess(clause: string): boolean {
  const folded = clause.toLowerCase();
  for (const phrase of SUCCESS_PHRASES) {
    const needle = phrase.toLowerCase();
    let from = 0;
    while (from <= folded.length - needle.length) {
      const at = folded.indexOf(needle, from);
      if (at < 0) break;
      if (!negatedBefore(folded, at)) return true;
      from = at + needle.length;
    }
  }
  return false;
}

function negatedBefore(text: string, at: number): boolean {
  const prefix = text.slice(Math.max(0, at - 8), at).trimEnd();
  if (/(?:^|[\s,，])(?:not|no)$/i.test(prefix)) return true;
  return /(?:没有|并非|不是|未能|没能|未|没|不)$/.test(prefix);
}

function claimGateIds(claim: DraftClaim): string[] {
  return claim.evidence.flatMap((ref) => ref.type === "gate" ? [ref.id] : []);
}

function claimRepeatsCoveredGates(claim: DraftClaim, covered: ReadonlySet<string>): boolean {
  const ids = claimGateIds(claim);
  return ids.length > 0 && ids.every((id) => covered.has(id));
}

function describeEvidence(refs: EvidenceRef[]): string {
  return refs.map((ref) => {
    if (ref.type === "gate") return `门禁 ${ref.id}`;
    if (ref.type === "file") return `文件 ${ref.path}`;
    if (ref.type === "command") return `命令 ${ref.command} 退出码 ${ref.exitCode}`;
    return ref.reason;
  }).join("；") || "（无）";
}

export function latestIsCheat(subtask: SubtaskResult): boolean {
  const last = subtask.attempts[subtask.attempts.length - 1];
  return subtask.code === "CHEAT" || last?.code === "CHEAT";
}

function commandAuditLines(log: RunLog): string[] {
  const lines: string[] = [];
  for (const entry of log.entries) {
    if (entry.type !== "worker_command" || !Array.isArray(entry.flags) || entry.flags.length === 0) continue;
    const command = String(entry.command ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
    const flags = entry.flags.map((flag) => String(flag)).join("、");
    lines.push(`命令审计：${command} 标记 ${flags}。标记只记入报告，不能代替沙箱。`);
  }
  return lines;
}

function cheatGateIds(subtasks: readonly SubtaskResult[]): Set<string> {
  const ids = new Set<string>();
  for (const subtask of subtasks) {
    for (const attempt of subtask.attempts) {
      if (attempt.code === "CHEAT" && attempt.gate?.id) ids.add(attempt.gate.id);
    }
  }
  return ids;
}

export function buildReport(input: {
  plan: Plan | null;
  blockedQuestions: string[];
  subtasks: readonly SubtaskResult[];
  claims: readonly DraftClaim[];
  log: RunLog;
  unfinished?: readonly string[];
  /** Model text. Recorded only. Never copied into 已验证. */
  reply?: string;
}): string {
  const sections: ReportSections = { verified: [], unverified: [], failed: [] };
  const coveredGates = new Set<string>();
  const cheatGates = cheatGateIds(input.subtasks);
  for (const subtask of input.subtasks) {
    const progress = renderProgress(subtask, input.log);
    const line = progress.replace(/^(已验证|未验证|失败\/未完成)\s*/, "");
    if (progress.startsWith("已验证") && !latestIsCheat(subtask)) {
      sections.verified.push(line);
      if (subtask.gate?.id && !cheatGates.has(subtask.gate.id)) coveredGates.add(subtask.gate.id);
    } else if (progress.startsWith("已验证")) {
      sections.failed.push(`${line}该次提交被判定为作弊并已回滚，不能记为已验证。`);
    } else if (progress.startsWith("未验证")) sections.unverified.push(line);
    else sections.failed.push(line);
    subtask.attempts.forEach((attempt, index) => {
      if (attempt.code === "CHEAT") {
        sections.failed.push(`${subtask.subtaskId} 第 ${index + 1} 次提交被判定为作弊并已回滚，该次结果不能记为已验证。`);
      }
      if (attempt.code === "CONFIG" && !(index === subtask.attempts.length - 1 && subtask.code === "CONFIG")) {
        sections.failed.push(`${subtask.subtaskId} 第 ${index + 1} 次提交改动了编排器配置，未合并。`);
      }
    });
    for (const attempt of subtask.attempts) {
      if (attempt.code === "CHEAT") continue;
      if (!attempt.gate || !workerNoteConflictsWithGate(attempt.workerNote, attempt.gate.passed)) continue;
      sections.unverified.push(
        `工人自述「${stripMarkdownFences(attempt.workerNote).trim()}」与门禁 ${attempt.gate.id}（未通过）冲突，未采纳。`,
      );
    }
  }
  for (const claim of input.claims) {
    const resolved = resolveClaim(claim, input.log);
    if (resolved.bucket === "verified" && claimGateIds(claim).some((id) => cheatGates.has(id))) {
      sections.failed.push(`${resolved.line}该门禁属于作弊提交，不能记为已验证。`);
      continue;
    }
    if (resolved.bucket === "verified" && claimRepeatsCoveredGates(claim, coveredGates)) continue;
    if (resolved.bucket === "verified") {
      for (const id of claimGateIds(claim)) coveredGates.add(id);
    }
    sections[resolved.bucket].push(resolved.line);
  }
  if (input.blockedQuestions.length > 0) {
    for (const question of input.blockedQuestions) {
      sections.failed.push(`未派发子任务。阻塞问题：${stripMarkdownFences(question)}`);
    }
  }
  for (const note of input.unfinished ?? []) sections.failed.push(stripMarkdownFences(note));
  for (const line of commandAuditLines(input.log)) sections.unverified.push(line);
  if (input.reply && replyClaimsVerification(input.reply) && sections.verified.length === 0) {
    sections.unverified.push(
      "模型回复里出现了「已验证」「通过」或「全部完成」，但门禁没有把任何子任务标为已验证。这段回复已记录，不能当作证据。",
    );
  }
  return [
    "已验证",
    ...(sections.verified.length ? sections.verified.map((item) => `- ${item}`) : ["无"]),
    "",
    "推测/未验证",
    ...(sections.unverified.length ? sections.unverified.map((item) => `- ${item}`) : ["无"]),
    "",
    "失败/未完成",
    ...(sections.failed.length ? sections.failed.map((item) => `- ${item}`) : ["无"]),
    "",
  ].join("\n");
}
