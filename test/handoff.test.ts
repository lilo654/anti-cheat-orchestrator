import assert from "node:assert/strict";
import test from "node:test";
import { handover } from "../src/handoff.js";
import { ActivationPool } from "../src/limits.js";

function trackRejections(): { take: () => unknown[]; stop: () => void } {
  const errors: unknown[] = [];
  const onRejection = (error: unknown): void => {
    errors.push(error);
  };
  process.on("unhandledRejection", onRejection);
  return {
    take: () => errors,
    stop: () => process.off("unhandledRejection", onRejection),
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

test("three sequential children return values and the next start does not abort the previous", async () => {
  const rejections = trackRejections();
  const pool = new ActivationPool(8);
  const parent = new AbortController();
  const signals: AbortSignal[] = [];
  const order: string[] = [];
  try {
    const results: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const value = await handover({
        parentSignal: parent.signal,
        parentDepth: 0,
        maxDepth: 1,
        pool,
        run: async (signal) => {
          order.push(`start-${index}`);
          signals.push(signal);
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (signal.aborted) throw new Error("child aborted");
          order.push(`end-${index}`);
          return index;
        },
        recover: (error) => {
          throw error;
        },
        rejectStart: (code) => {
          throw new Error(code);
        },
      });
      results.push(value);
    }
    assert.deepEqual(results, [0, 1, 2]);
    assert.deepEqual(order, ["start-0", "end-0", "start-1", "end-1", "start-2", "end-2"]);
    assert.equal(signals.length, 3);
    assert.ok(signals.every((signal) => !signal.aborted));
    assert.equal(new Set(signals).size, 3);
    await flush();
    assert.deepEqual(rejections.take(), []);
  } finally {
    rejections.stop();
  }
});

test("parent abort settles the in-flight child instead of rejecting in the background", async () => {
  const rejections = trackRejections();
  const parent = new AbortController();
  try {
    const pending = handover({
      parentSignal: parent.signal,
      parentDepth: 0,
      maxDepth: 1,
      pool: new ActivationPool(8),
      run: (signal) => new Promise<string>((resolve) => {
        if (signal.aborted) resolve("cancelled");
        else signal.addEventListener("abort", () => resolve("cancelled"), { once: true });
      }),
      recover: () => "recovered",
      rejectStart: (code) => code,
    });
    parent.abort();
    const result = await pending;
    assert.ok(result === "cancelled" || result === "recovered");
    await flush();
    assert.deepEqual(rejections.take(), []);
  } finally {
    rejections.stop();
  }
});

test("a full pool rejects the next child immediately and does not start it", async () => {
  const pool = new ActivationPool(1);
  let releaseFirst: () => void = () => undefined;
  const hold = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let secondStarted = false;
  const first = handover({
    parentSignal: new AbortController().signal,
    parentDepth: 0,
    maxDepth: 1,
    pool,
    run: async () => {
      await hold;
      return "first";
    },
    recover: () => "failed",
    rejectStart: (code) => code,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const started = Date.now();
  const second = await handover({
    parentSignal: new AbortController().signal,
    parentDepth: 0,
    maxDepth: 1,
    pool,
    run: async () => {
      secondStarted = true;
      return "second";
    },
    recover: () => "failed",
    rejectStart: (code) => code,
  });
  assert.equal(second, "ACTIVATION_LIMIT_REACHED");
  assert.equal(secondStarted, false);
  assert.ok(Date.now() - started < 200);
  releaseFirst();
  assert.equal(await first, "first");
});

test("depth above the cap does not call the child", async () => {
  let called = false;
  const result = await handover({
    parentSignal: new AbortController().signal,
    parentDepth: 1,
    maxDepth: 1,
    pool: new ActivationPool(8),
    run: async () => {
      called = true;
      return "ran";
    },
    recover: () => "failed",
    rejectStart: (code) => code,
  });
  assert.equal(result, "DEPTH_EXCEEDED");
  assert.equal(called, false);
});
