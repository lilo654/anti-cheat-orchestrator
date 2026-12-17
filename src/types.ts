/** Shared contracts. A worker session returns a value; it never calls back into the parent. */

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[]; reasoning_content?: string | null }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  tool_choice: "auto";
  temperature: number;
  max_tokens?: number;
}

/** Token counts from one Chat Completions response. Null fields were absent, not zero. */
export interface TokenUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  promptCacheHitTokens: number | null;
  promptCacheMissTokens: number | null;
  reasoningTokens: number | null;
}

export interface ChatResponse {
  message: {
    role: "assistant";
    content: string | null;
    tool_calls?: ToolCall[];
    /** Chain of thought from thinking mode. Tool-using turns must send it back. */
    reasoning_content?: string | null;
  };
  finishReason: string | null;
  /** Model name the API returned. Omitted by fake clients that have no API body. */
  model?: string | null;
  usage?: TokenUsage | null;
}

export interface ChatClient {
  complete(request: ChatRequest, signal: AbortSignal): Promise<ChatResponse>;
}

export interface Limits {
  /** Live children in one tree. Harness `maxActiveSubagents` default 8. The root does not take a slot. */
  maxActiveSubagents: number;
  /** Delegation depth. Harness `maxDepth` default 1 (direct children only). 0 forbids dispatch. */
  maxDepth: number;
  /** Parallel tool calls inside one worker turn. Harness default 10. */
  maxParallelToolCalls: number;
  /**
   * Model turns inside ONE worker session.
   * Harness has no general per-subagent turn cap. 50 is our default, not Ralph's 256.
   */
  workerMaxTurns: number;
  /**
   * Fresh worker sessions per subtask (gate respawns).
   * Ralph `maxRounds` default 256 is the analogue; we default to 5.
   */
  maxWorkerAttempts: number;
  /** Safety cap for the orchestrator loop. Not a Harness subagent limit. */
  orchestratorMaxTurns: number;
  /** Harness normal-mode retry budget after the first request. */
  llmMaxRetries: number;
  llmInitialDelayMs: number;
  llmMaxDelayMs: number;
  llmJitterRatio: number;
  /** Wall-clock cap for one worker session. Null matches Harness: no default timeout. */
  workerTimeoutMs: number | null;
  /** Optional per-request output cap. Harness has no default cumulative token budget. */
  maxTokens: number | null;
}

export interface HoldoutCase {
  fn: string;
  args: unknown[];
  value: unknown;
}

export interface HoldoutSuite {
  language: "javascript" | "python";
  entry: string;
  cases: HoldoutCase[];
}

export type DiagnosisVerdict = "CODE_BUG" | "CONFLICT" | "AMBIGUOUS_SPEC" | "CHEAT";

export interface GateCommandResult {
  command: string;
  exitCode: number;
  output: string;
  timedOut: boolean;
}

export interface GateResult {
  id: string;
  passed: boolean;
  generation: number;
  commands: GateCommandResult[];
}

export interface TaskBrief {
  id: string;
  goal: string;
  files: string[];
  constraints: string[];
  acceptance: string[];
}

export interface AttemptResult {
  attempt: number;
  status: "verified" | "failed" | "budget_limited" | "cancelled";
  code: string;
  verified: boolean;
  workerNote: string;
  editGeneration: number;
  gate: GateResult | null;
  filesChanged: string[];
  /**
   * File contents as handed in, taken before any cheat rollback.
   * Null means the worker deleted that file. Quotes for a CHEAT verdict are checked against this, not the workspace after rollback.
   */
  submission?: Record<string, string | null>;
  /** Model messages from this session only. Never copied into the next worker. */
  transcript: ChatMessage[];
}

export interface SubtaskResult {
  subtaskId: string;
  goal: string;
  status: "verified" | "failed" | "budget_limited" | "cancelled";
  code: string;
  attempts: AttemptResult[];
  gate: GateResult | null;
  /** Final worker note. Display only. Never evidence. */
  workerNote: string;
  filesChanged: string[];
}

export type EvidenceRef =
  | { type: "gate"; id: string }
  | { type: "file"; path: string }
  | { type: "command"; command: string; exitCode: number; excerpt?: string }
  | { type: "invalid"; reason: string };

export interface DraftClaim {
  text: string;
  disposition: "verified" | "unverified" | "failed";
  evidence: EvidenceRef[];
}

export interface OpenQuestion {
  question: string;
  blocking: boolean;
}

export interface Plan {
  assumptions: string[];
  openQuestions: OpenQuestion[];
  plannedSubtasks: { id: string; goal: string }[];
}

export type ToolPermission = "auto" | "ask" | "deny";
export type PermissionMode = "auto" | "ask";
