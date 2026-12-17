import { randomUUID } from "node:crypto";

/**
 * Approval outcomes and the fail-closed decide path.
 * Adapted from deepseek-harness packages/interaction/user-approval (MIT),
 * commit 5cbf6b8d614020bb10f4c1343b0f26c61a40767f.
 * Copyright (c) 2026 DeepSeek
 *
 * allowed-once grants only the call that asked. It does not change the policy.
 * `never` rejects before any answerer runs.
 * A missing answer, a dropped UI, or a timeout is rejected.
 * The model is given only the tool result, never this card.
 */

export type ApprovalOutcome = "allowed-once" | "rejected" | "cancelled";
export type ApprovalPolicy = "ask" | "never";
export type ApprovalCause = "user" | "timeout" | "disconnect" | "policy" | "cancelled";

export function isClientOutcome(value: unknown): value is "allowed-once" | "rejected" {
  return value === "allowed-once" || value === "rejected";
}

export interface ApprovalRequest {
  id: string;
  tool: string;
  callId?: string;
  detail?: string;
  reason: string;
}

interface SettledApproval {
  outcome: ApprovalOutcome;
  cause: ApprovalCause;
}

interface PendingApproval {
  resolve: (value: SettledApproval) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingQuestion {
  resolve: (answer: string) => void;
  reject: (error: QuestionClosed) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Tracks browser streams. The last stream closing fails every open question. */
export class ClientPresence {
  private count = 0;
  private saw = false;
  private readonly emptyHandlers = new Set<() => void>();

  retain(): void {
    this.count += 1;
    this.saw = true;
  }

  release(): void {
    this.count = Math.max(0, this.count - 1);
    if (this.count === 0 && this.saw) {
      for (const handler of this.emptyHandlers) handler();
    }
  }

  onEmpty(handler: () => void): void {
    this.emptyHandlers.add(handler);
  }
}

export class ApprovalBroker {
  private readonly pending = new Map<string, PendingApproval>();

  constructor(private readonly options: {
    policy: ApprovalPolicy;
    timeoutMs: number;
    log: { write(entry: Record<string, unknown>): void };
    presence?: ClientPresence;
    signal?: AbortSignal;
  }) {
    options.presence?.onEmpty(() => this.failAll("rejected", "disconnect"));
    options.signal?.addEventListener("abort", () => this.failAll("cancelled", "cancelled"), { once: true });
  }

  /** Ask once. True only for allowed-once. The grant is not reused on the next call. */
  async ask(input: { tool: string; callId?: string; detail?: string; reason: string }): Promise<boolean> {
    const id = randomUUID();
    this.options.log.write({
      type: "approval/asked",
      id,
      toolName: input.tool,
      callId: input.callId ?? null,
      reason: input.reason,
      detail: input.detail ?? null,
    });
    const settled = this.settleNow();
    const result = settled ?? await this.wait(id);
    this.options.log.write({ type: "approval/decided", id, outcome: result.outcome, cause: result.cause });
    return result.outcome === "allowed-once";
  }

  /** Human answer for one pending call. Unknown ids are ignored. */
  decide(id: string, outcome: "allowed-once" | "rejected"): boolean {
    return this.finish(id, outcome, "user");
  }

  private settleNow(): SettledApproval | null {
    if (this.options.signal?.aborted) return { outcome: "cancelled", cause: "cancelled" };
    if (this.options.policy === "never") return { outcome: "rejected", cause: "policy" };
    return null;
  }

  private wait(id: string): Promise<SettledApproval> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.finish(id, "rejected", "timeout");
      }, this.options.timeoutMs);
      this.pending.set(id, { resolve, timer });
    });
  }

  private failAll(outcome: ApprovalOutcome, cause: ApprovalCause): void {
    for (const id of [...this.pending.keys()]) this.finish(id, outcome, cause);
  }

  private finish(id: string, outcome: ApprovalOutcome, cause: ApprovalCause): boolean {
    const item = this.pending.get(id);
    if (!item) return false;
    this.pending.delete(id);
    clearTimeout(item.timer);
    item.resolve({ outcome, cause });
    return true;
  }
}

export class QuestionClosed extends Error {
  readonly reason: "timeout" | "disconnect" | "cancelled";

  constructor(reason: QuestionClosed["reason"]) {
    super(reason);
    this.name = "QuestionClosed";
    this.reason = reason;
  }
}

export class QuestionBroker {
  private readonly pending = new Map<string, PendingQuestion>();

  constructor(private readonly options: {
    timeoutMs: number;
    log: { write(entry: Record<string, unknown>): void };
    presence?: ClientPresence;
    signal?: AbortSignal;
  }) {
    options.presence?.onEmpty(() => this.failAll("disconnect"));
    options.signal?.addEventListener("abort", () => this.failAll("cancelled"), { once: true });
  }

  async ask(question: string): Promise<string> {
    const id = randomUUID();
    this.options.log.write({ type: "question/asked", id, question });
    try {
      if (this.options.signal?.aborted) throw new QuestionClosed("cancelled");
      const answer = await this.wait(id);
      this.options.log.write({ type: "question/decided", id, outcome: "answered" });
      return answer;
    } catch (error) {
      const reason = error instanceof QuestionClosed ? error.reason : "timeout";
      this.options.log.write({ type: "question/decided", id, outcome: "rejected", cause: reason });
      throw error instanceof QuestionClosed ? error : new QuestionClosed("timeout");
    }
  }

  answer(id: string, text: string): boolean {
    const item = this.pending.get(id);
    if (!item || !text.trim()) return false;
    this.pending.delete(id);
    clearTimeout(item.timer);
    item.resolve(text);
    return true;
  }

  private wait(id: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const item = this.pending.get(id);
        if (!item) return;
        this.pending.delete(id);
        reject(new QuestionClosed("timeout"));
      }, this.options.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  private failAll(reason: QuestionClosed["reason"]): void {
    for (const [id, item] of [...this.pending.entries()]) {
      this.pending.delete(id);
      clearTimeout(item.timer);
      item.reject(new QuestionClosed(reason));
    }
  }
}
