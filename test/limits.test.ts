import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultConfig, loadConfig } from "../src/config.js";
import { DEFAULT_LIMITS, ActivationPool, resolveChildDepth, SubagentDepthError } from "../src/limits.js";
import { RunLog } from "../src/logging/run-log.js";
import { mapPool } from "../src/text.js";
import type { ChatResponse } from "../src/types.js";
import { runWorkerSession, type WorkerEnv } from "../src/worker.js";

test("defaults follow Harness where it has a knob, and use the smaller session budgets", () => {
  assert.equal(DEFAULT_LIMITS.maxActiveSubagents, 8);
  assert.equal(DEFAULT_LIMITS.maxDepth, 1);
  assert.equal(DEFAULT_LIMITS.maxParallelToolCalls, 10);
  assert.equal(DEFAULT_LIMITS.llmMaxRetries, 5);
  assert.equal(DEFAULT_LIMITS.workerMaxTurns, 50);
  assert.equal(DEFAULT_LIMITS.maxWorkerAttempts, 5);
  assert.equal(DEFAULT_LIMITS.workerTimeoutMs, null);
  assert.equal(defaultConfig().limits.workerMaxTurns, 50);
  assert.equal(defaultConfig().provider.baseUrl, "https://api.deepseek.com");
  assert.equal(defaultConfig().provider.orchestratorModel, "deepseek-flash");
  assert.equal(defaultConfig().provider.workerModel, "deepseek-flash");
});

test("config and env can select deepseek-v4-pro without changing the flash default", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-model-"));
  const file = path.join(dir, "orchestrator.config.json");
  fs.writeFileSync(file, JSON.stringify({
    provider: { orchestratorModel: "deepseek-v4-pro", workerModel: "deepseek-v4-pro" },
  }));
  const loaded = loadConfig(file);
  assert.equal(loaded.provider.orchestratorModel, "deepseek-v4-pro");
  assert.equal(loaded.provider.workerModel, "deepseek-v4-pro");
  const previous = process.env.ORCH_WORKER_MODEL;
  process.env.ORCH_WORKER_MODEL = "deepseek-v4-pro";
  try {
    const overridden = loadConfig();
    assert.equal(overridden.provider.orchestratorModel, "deepseek-flash");
    assert.equal(overridden.provider.workerModel, "deepseek-v4-pro");
  } finally {
    if (previous === undefined) delete process.env.ORCH_WORKER_MODEL;
    else process.env.ORCH_WORKER_MODEL = previous;
  }
});

test("depth 1 allows a direct child and rejects a grandchild", () => {
  assert.equal(resolveChildDepth(0, 1), 1);
  assert.throws(() => resolveChildDepth(1, 1), SubagentDepthError);
  assert.throws(() => resolveChildDepth(0, 0), SubagentDepthError);
});

test("the active-child pool does not queue", () => {
  const pool = new ActivationPool(8);
  const releases = [];
  for (let index = 0; index < 8; index += 1) {
    const release = pool.tryReserve();
    assert.ok(release);
    releases.push(release);
  }
  const started = Date.now();
  assert.equal(pool.tryReserve(), null);
  assert.ok(Date.now() - started < 50);
  releases[0]?.();
  assert.equal(pool.size, 7);
  assert.ok(pool.tryReserve());
});

test("maxParallelToolCalls 1 does not start the next call early", async () => {
  const order: string[] = [];
  let releaseFirst: () => void = () => undefined;
  const hold = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const pending = mapPool([1, 2], 1, async (item) => {
    order.push(`start-${item}`);
    if (item === 1) await hold;
    order.push(`end-${item}`);
    return item;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, ["start-1"]);
  releaseFirst();
  assert.deepEqual(await pending, [1, 2]);
  assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
});

test("a configured worker timeout is reported and does not hang", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-time-"));
  const env: WorkerEnv = {
    workspace: root,
    model: "worker-test",
    client: {
      complete(_request, signal) {
        return new Promise<ChatResponse>((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("should have aborted")), 5000);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        });
      },
    },
    limits: {
      workerMaxTurns: 50,
      maxWorkerAttempts: 1,
      maxParallelToolCalls: 10,
      maxDepth: 1,
      workerTimeoutMs: 40,
      maxTokens: null,
    },
    gate: { commands: ["node -e process.exit(0)"], timeoutMs: 5000, outputLimit: 500 },
    permissions: {},
    permissionMode: "auto",
    interactive: false,
    log: new RunLog(path.join(root, "run.jsonl")),
    pool: new ActivationPool(8),
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    parentSignal: new AbortController().signal,
    commandTimeoutMs: 5000,
  };
  const started = Date.now();
  const result = await runWorkerSession({
    ...env,
    subtaskId: "slow",
    attempt: 1,
    briefText: "Goal:\n等待\nFile paths:\n- (none)\nConstraints:\n- (none)\nAcceptance criteria:\n- (none)\nRuntime file snapshot:",
    signal: env.parentSignal,
  });
  assert.ok(Date.now() - started < 2000);
  assert.equal(result.status, "budget_limited");
  assert.equal(result.code, "TIME_LIMIT");
  assert.equal(result.verified, false);
});
