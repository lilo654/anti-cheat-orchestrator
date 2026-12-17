import type { Limits } from "./types.js";

/**
 * Defaults aligned with DeepSeek Harness commit 5cbf6b8d where Harness has a
 * matching knob. `workerMaxTurns` and `maxWorkerAttempts` are ours: Harness has
 * no general per-subagent turn cap, and Ralph's maxRounds=256 counts fresh
 * children, not turns inside one session.
 */
export const DEFAULT_LIMITS: Limits = {
  maxActiveSubagents: 8,
  maxDepth: 1,
  maxParallelToolCalls: 10,
  workerMaxTurns: 50,
  maxWorkerAttempts: 5,
  orchestratorMaxTurns: 24,
  llmMaxRetries: 5,
  llmInitialDelayMs: 500,
  llmMaxDelayMs: 10_000,
  llmJitterRatio: 0.1,
  workerTimeoutMs: null,
  maxTokens: null,
};

export const RETRYABLE_LLM_CODES: readonly string[] = Object.freeze([
  "EMPTY_RESPONSE",
  "INVALID_TOOL_ARGUMENTS",
  "RATE_LIMIT",
  "SERVER",
  "TIMEOUT",
  "TRANSPORT",
]);

export function assertLimits(limits: Limits): void {
  const positive = [
    ["maxActiveSubagents", limits.maxActiveSubagents],
    ["maxParallelToolCalls", limits.maxParallelToolCalls],
    ["workerMaxTurns", limits.workerMaxTurns],
    ["maxWorkerAttempts", limits.maxWorkerAttempts],
    ["orchestratorMaxTurns", limits.orchestratorMaxTurns],
  ] as const;
  for (const [name, value] of positive) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`${name} must be a positive integer`);
    }
  }
  if (!Number.isSafeInteger(limits.maxDepth) || limits.maxDepth < 0) {
    throw new Error("maxDepth must be a non-negative integer");
  }
  if (!Number.isSafeInteger(limits.llmMaxRetries) || limits.llmMaxRetries < 0) {
    throw new Error("llmMaxRetries must be a non-negative integer");
  }
  if (limits.workerTimeoutMs !== null && (!Number.isSafeInteger(limits.workerTimeoutMs) || limits.workerTimeoutMs < 1)) {
    throw new Error("workerTimeoutMs must be null or a positive integer");
  }
  if (limits.maxTokens !== null && (!Number.isSafeInteger(limits.maxTokens) || limits.maxTokens < 1)) {
    throw new Error("maxTokens must be null or a positive integer");
  }
}

/** Process-local capacity. Admission does not queue: a full pool fails the new child immediately. */
export class ActivationPool {
  private slots = 0;

  constructor(readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new Error("maxActiveSubagents must be a positive integer");
    }
  }

  get size(): number {
    return this.slots;
  }

  /** Reserve one child slot. The caller (orchestrator root) does not consume a slot. */
  tryReserve(): (() => void) | null {
    if (this.slots >= this.capacity) return null;
    this.slots += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.slots -= 1;
    };
  }
}

export class SubagentDepthError extends Error {
  readonly code = "DEPTH_EXCEEDED";
  constructor(readonly attemptedDepth: number, readonly maxDepth: number) {
    super(`subagent depth ${attemptedDepth} exceeds maxDepth ${maxDepth}`);
    this.name = "SubagentDepthError";
  }
}

/** Child depth is parent depth + 1. The cap is absolute, matching Harness `resolveChildDepth`. */
export function resolveChildDepth(parentDepth: number, maxDepth: number): number {
  if (!Number.isSafeInteger(parentDepth) || parentDepth < 0) {
    throw new Error("parent depth must be a non-negative integer");
  }
  const childDepth = parentDepth + 1;
  if (!Number.isSafeInteger(childDepth)) {
    throw new Error("subagent child depth exceeds the safe-integer range");
  }
  if (childDepth > maxDepth) throw new SubagentDepthError(childDepth, maxDepth);
  return childDepth;
}
