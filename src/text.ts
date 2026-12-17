/** Canonical JSON: object keys sorted, array order preserved. Used for cache-stable tool definitions. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sortValue(item));
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) out[key] = sortValue(source[key]);
    return out;
  }
  return value;
}

export function trimOutput(text: string, limit: number): string {
  if (limit < 32) return text.slice(0, Math.max(0, limit));
  if (text.length <= limit) return text;
  const marker = "\n...[trimmed]...\n";
  const budget = limit - marker.length;
  const head = Math.floor(budget * 0.7);
  const tail = budget - head;
  return text.slice(0, head) + marker + text.slice(text.length - tail);
}

/** Drop fenced blocks' markers so the terminal never prints raw markdown fences. Inner text stays. */
export function stripMarkdownFences(input: string): string {
  return input.replace(/```[^\n`]*\n?([\s\S]*?)```/g, (_match, inner: string) => inner.replace(/^\n|\n$/g, ""));
}

export function sanitizeId(id: string): string {
  const cleaned = id.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return (cleaned || "subtask").slice(0, 64);
}

/** Attach a handler so a promise that loses a race cannot become an unhandledRejection. */
export function observe<T>(promise: Promise<T>): Promise<T> {
  void promise.then(() => undefined, () => undefined);
  return promise;
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error ? String(error.name) : "";
  const code = "code" in error ? String(error.code) : "";
  return name === "AbortError" || code === "ABORT_ERR";
}

export function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("pool limit must be a positive integer");
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T, index);
    }
  }));
  return results;
}
