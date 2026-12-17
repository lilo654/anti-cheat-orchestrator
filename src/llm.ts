import { RETRYABLE_LLM_CODES } from "./limits.js";
import type { ChatClient, ChatMessage, ChatRequest, ChatResponse, TokenUsage, ToolCall } from "./types.js";
import { abortError, isAbortError, observe } from "./text.js";

export class LlmError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "LlmError";
  }
}

export function chatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  return `${trimmed}/chat/completions`;
}

export function retryDelayMs(attempt: number, initial: number, max: number, jitterRatio: number, random: () => number): number {
  const base = Math.min(max, initial * (2 ** attempt));
  const swing = (random() * 2 - 1) * jitterRatio;
  return Math.max(0, Math.round(base * (1 + swing)));
}

export async function withLlmRetry<T>(input: {
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
  sleep: (ms: number) => Promise<void>;
  random?: () => number;
  signal: AbortSignal;
  run: () => Promise<T>;
  onRetry?: (info: { attempt: number; code: string; delayMs: number }) => void;
}): Promise<T> {
  const random = input.random ?? Math.random;
  let attempt = 0;
  for (;;) {
    try {
      return await input.run();
    } catch (error) {
      if (isAbortError(error) || input.signal.aborted) throw isAbortError(error) ? error : abortError(input.signal);
      const code = error instanceof LlmError ? error.code : "TRANSPORT";
      if (!RETRYABLE_LLM_CODES.includes(code) || attempt >= input.maxRetries) throw error;
      const delayMs = retryDelayMs(attempt, input.initialDelayMs, input.maxDelayMs, input.jitterRatio, random);
      attempt += 1;
      input.onRetry?.({ attempt, code, delayMs });
      if (input.signal.aborted) throw abortError(input.signal);
      await input.sleep(delayMs);
      if (input.signal.aborted) throw abortError(input.signal);
    }
  }
}

export function createOpenAIClient(options: {
  baseUrl: string;
  apiKey: string;
  limits: {
    llmMaxRetries: number;
    llmInitialDelayMs: number;
    llmMaxDelayMs: number;
    llmJitterRatio: number;
  };
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (info: { attempt: number; code: string; delayMs: number }) => void;
}): ChatClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const url = chatCompletionsUrl(options.baseUrl);
  return {
    async complete(request: ChatRequest, signal: AbortSignal): Promise<ChatResponse> {
      return withLlmRetry({
        maxRetries: options.limits.llmMaxRetries,
        initialDelayMs: options.limits.llmInitialDelayMs,
        maxDelayMs: options.limits.llmMaxDelayMs,
        jitterRatio: options.limits.llmJitterRatio,
        sleep,
        random: options.random,
        signal,
        onRetry: options.onRetry,
        run: () => postChat(url, options.apiKey, request, signal, fetchImpl),
      });
    },
  };
}

async function postChat(
  url: string,
  apiKey: string,
  request: ChatRequest,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<ChatResponse> {
  if (signal.aborted) throw abortError(signal);
  const body: Record<string, unknown> = {
    model: request.model,
    messages: request.messages,
    tools: request.tools,
    tool_choice: request.tool_choice,
    temperature: request.temperature,
    // https://api-docs.deepseek.com/guides/thinking_mode
    // thinking.type selects the mode; reasoning_effort high is the documented default effort.
    thinking: { type: "enabled" },
    reasoning_effort: "high",
  };
  if (request.max_tokens !== undefined) body.max_tokens = request.max_tokens;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (isAbortError(error) || signal.aborted) throw abortError(signal);
    throw new LlmError("TRANSPORT", error instanceof Error ? error.message : String(error));
  }
  const text = await response.text();
  if (response.status === 429) throw new LlmError("RATE_LIMIT", text.slice(0, 500));
  if (response.status === 408) throw new LlmError("TIMEOUT", text.slice(0, 500));
  if (response.status >= 500) throw new LlmError("SERVER", `HTTP ${response.status}`);
  if (response.status === 401 || response.status === 403) throw new LlmError("AUTH", `HTTP ${response.status}`);
  if (!response.ok) throw new LlmError("INVALID_REQUEST", `HTTP ${response.status}: ${text.slice(0, 500)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new LlmError("EMPTY_RESPONSE", "response was not JSON");
  }
  return parseChatResponse(parsed);
}

function readReasoningContent(message: object): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(message, "reasoning_content")) return undefined;
  const value = (message as { reasoning_content?: unknown }).reasoning_content;
  if (typeof value === "string" || value === null) return value;
  return undefined;
}

/** Assistant turn to store and send back. Keeps reasoning_content when the API returned it. */
export function assistantMessage(message: ChatResponse["message"]): ChatMessage {
  return {
    role: "assistant",
    content: message.content,
    ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
    ...(message.reasoning_content !== undefined ? { reasoning_content: message.reasoning_content } : {}),
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Read usage from a Chat Completions body. Missing objects stay null so a log can tell "absent" from zero. */
export function parseTokenUsage(value: unknown): TokenUsage | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const promptDetails = row.prompt_tokens_details;
  const completionDetails = row.completion_tokens_details;
  const cachedFromDetails = promptDetails && typeof promptDetails === "object"
    ? finiteNumber((promptDetails as { cached_tokens?: unknown }).cached_tokens)
    : null;
  const reasoningFromDetails = completionDetails && typeof completionDetails === "object"
    ? finiteNumber((completionDetails as { reasoning_tokens?: unknown }).reasoning_tokens)
    : null;
  const cacheHit = finiteNumber(row.prompt_cache_hit_tokens);
  return {
    promptTokens: finiteNumber(row.prompt_tokens),
    completionTokens: finiteNumber(row.completion_tokens),
    totalTokens: finiteNumber(row.total_tokens),
    promptCacheHitTokens: cacheHit ?? cachedFromDetails,
    promptCacheMissTokens: finiteNumber(row.prompt_cache_miss_tokens),
    reasoningTokens: finiteNumber(row.reasoning_tokens) ?? reasoningFromDetails,
  };
}

/** Fields written on every model_call: the requested name, the name the API actually returned, and usage. */
export function modelCallAudit(requestedModel: string, response: ChatResponse): {
  model: string;
  responseModel: string | null;
  usage: TokenUsage | null;
} {
  const returned = response.model;
  return {
    model: requestedModel,
    responseModel: typeof returned === "string" && returned.length > 0 ? returned : null,
    usage: response.usage ?? null,
  };
}

function parseChatResponse(value: unknown): ChatResponse {
  if (!value || typeof value !== "object") throw new LlmError("EMPTY_RESPONSE", "empty body");
  const body = value as { choices?: unknown; model?: unknown; usage?: unknown };
  const choices = body.choices;
  if (!Array.isArray(choices) || choices.length === 0) throw new LlmError("EMPTY_RESPONSE", "no choices");
  const first = choices[0] as { message?: unknown; finish_reason?: unknown };
  const message = first.message;
  if (!message || typeof message !== "object") throw new LlmError("EMPTY_RESPONSE", "no message");
  const contentValue = (message as { content?: unknown }).content;
  const content = typeof contentValue === "string" ? contentValue : null;
  const reasoningContent = readReasoningContent(message);
  const rawCalls = (message as { tool_calls?: unknown }).tool_calls;
  let toolCalls: ToolCall[] | undefined;
  if (Array.isArray(rawCalls) && rawCalls.length > 0) {
    toolCalls = rawCalls.map((call, index) => {
      if (!call || typeof call !== "object") throw new LlmError("INVALID_TOOL_ARGUMENTS", "tool call was not an object");
      const fn = (call as { function?: unknown }).function;
      if (!fn || typeof fn !== "object") throw new LlmError("INVALID_TOOL_ARGUMENTS", "tool call missing function");
      const name = (fn as { name?: unknown }).name;
      const args = (fn as { arguments?: unknown }).arguments;
      if (typeof name !== "string" || typeof args !== "string") {
        throw new LlmError("INVALID_TOOL_ARGUMENTS", "tool call name or arguments missing");
      }
      try {
        JSON.parse(args);
      } catch {
        throw new LlmError("INVALID_TOOL_ARGUMENTS", `arguments for ${name} are not JSON`);
      }
      const id = (call as { id?: unknown }).id;
      return {
        id: typeof id === "string" && id.length > 0 ? id : `call_${index}`,
        type: "function" as const,
        function: { name, arguments: args },
      };
    });
  }
  if ((content === null || content.length === 0) && !toolCalls) {
    throw new LlmError("EMPTY_RESPONSE", "assistant message was empty");
  }
  const returnedModel = body.model;
  return {
    message: {
      role: "assistant",
      content,
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
      ...(reasoningContent !== undefined ? { reasoning_content: reasoningContent } : {}),
    },
    finishReason: typeof first.finish_reason === "string" ? first.finish_reason : null,
    model: typeof returnedModel === "string" && returnedModel.length > 0 ? returnedModel : null,
    usage: parseTokenUsage(body.usage),
  };
}

export async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw abortError(signal);
  const pending = observe(new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  }));
  await pending;
}
