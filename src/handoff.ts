import { ActivationPool, resolveChildDepth } from "./limits.js";
import { abortError, isAbortError } from "./text.js";

export interface HandoffOptions<T> {
  parentSignal: AbortSignal;
  parentDepth: number;
  maxDepth: number;
  pool: ActivationPool;
  /**
   * The child returns a value. It is not given the parent loop, the parent
   * promise, or a way to await the parent.
   */
  run: (signal: AbortSignal, depth: number) => Promise<T>;
  recover: (error: unknown) => T;
  rejectStart: (code: "DEPTH_EXCEEDED" | "ACTIVATION_LIMIT_REACHED", detail: string) => T;
  onStart?: (info: { depth: number; signal: AbortSignal }) => void;
}

/**
 * Parent/child handoff.
 *
 * The parent awaits the promise returned here. That promise is the child's
 * result. Starting another child uses a new AbortController and does not abort
 * this one. Parent cancellation aborts only this controller. The child's
 * promise is always observed, including when it loses a race with abort, so a
 * late rejection cannot surface as unhandledRejection.
 */
export async function handover<T>(options: HandoffOptions<T>): Promise<T> {
  let depth: number;
  try {
    depth = resolveChildDepth(options.parentDepth, options.maxDepth);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return options.rejectStart("DEPTH_EXCEEDED", detail);
  }
  const release = options.pool.tryReserve();
  if (!release) {
    return options.rejectStart(
      "ACTIVATION_LIMIT_REACHED",
      `subagent limit reached (active child limit: ${options.pool.capacity}); wait for an existing child to finish`,
    );
  }

  const controller = new AbortController();
  const onParentAbort = (): void => {
    if (!controller.signal.aborted) controller.abort(options.parentSignal.reason ?? abortError(options.parentSignal));
  };
  if (options.parentSignal.aborted) onParentAbort();
  else options.parentSignal.addEventListener("abort", onParentAbort, { once: true });
  options.onStart?.({ depth, signal: controller.signal });

  const runPromise = Promise.resolve().then(() => options.run(controller.signal, depth));
  // Observe the original promise even if Promise.race settles on abort first.
  void runPromise.then(() => undefined, () => undefined);

  let rejectAbort: (error: unknown) => void = () => undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
    if (controller.signal.aborted) reject(abortError(controller.signal));
    else controller.signal.addEventListener("abort", () => reject(abortError(controller.signal)), { once: true });
  });
  void abortPromise.then(() => undefined, () => undefined);
  void rejectAbort;

  try {
    return await Promise.race([runPromise, abortPromise]).then(
      (value) => value,
      (error: unknown) => options.recover(isAbortError(error) ? abortError(controller.signal) : error),
    );
  } finally {
    options.parentSignal.removeEventListener("abort", onParentAbort);
    void runPromise.finally(release);
  }
}
