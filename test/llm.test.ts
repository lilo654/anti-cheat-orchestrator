import assert from "node:assert/strict";
import test from "node:test";
import { LlmError, chatCompletionsUrl, createOpenAIClient, modelCallAudit, retryDelayMs } from "../src/llm.js";
import type { ChatRequest } from "../src/types.js";

const request: ChatRequest = {
  model: "deepseek-flash",
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  tool_choice: "auto",
  temperature: 0,
};

test("chat completions URL is used and transient 500s retry", async () => {
  assert.equal(chatCompletionsUrl("https://api.deepseek.com"), "https://api.deepseek.com/chat/completions");
  assert.equal(chatCompletionsUrl("https://api.deepseek.com/chat/completions/"), "https://api.deepseek.com/chat/completions");
  let calls = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    calls += 1;
    assert.match(String(url), /\/chat\/completions$/);
    const body = JSON.parse(String(init?.body)) as {
      messages?: unknown;
      tools?: unknown;
      input?: unknown;
      thinking?: { type?: string };
      reasoning_effort?: string;
    };
    assert.ok(body.messages);
    assert.ok(body.tools);
    assert.equal(body.input, undefined);
    assert.deepEqual(body.thinking, { type: "enabled" });
    assert.equal(body.reasoning_effort, "high");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer secret-key");
    if (calls < 3) return new Response("busy", { status: 500 });
    return new Response(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "好" } }],
    }), { status: 200 });
  };
  const client = createOpenAIClient({
    baseUrl: "https://api.deepseek.com",
    apiKey: "secret-key",
    limits: { llmMaxRetries: 5, llmInitialDelayMs: 0, llmMaxDelayMs: 0, llmJitterRatio: 0 },
    fetchImpl,
    sleep: async () => undefined,
    random: () => 0.5,
  });
  const response = await client.complete(request, new AbortController().signal);
  assert.equal(response.message.content, "好");
  assert.equal(calls, 3);
});

test("the API model name and token usage are kept apart from the requested model", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    model: "deepseek-v4-pro",
    usage: {
      prompt_tokens: 11,
      completion_tokens: 7,
      total_tokens: 18,
      prompt_cache_hit_tokens: 4,
      prompt_cache_miss_tokens: 7,
      completion_tokens_details: { reasoning_tokens: 3 },
    },
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: "好" } }],
  }), { status: 200 });
  const client = createOpenAIClient({
    baseUrl: "https://api.deepseek.com",
    apiKey: "secret-key",
    limits: { llmMaxRetries: 0, llmInitialDelayMs: 0, llmMaxDelayMs: 0, llmJitterRatio: 0 },
    fetchImpl,
    sleep: async () => undefined,
  });
  const response = await client.complete(request, new AbortController().signal);
  assert.equal(response.model, "deepseek-v4-pro");
  assert.deepEqual(response.usage, {
    promptTokens: 11,
    completionTokens: 7,
    totalTokens: 18,
    promptCacheHitTokens: 4,
    promptCacheMissTokens: 7,
    reasoningTokens: 3,
  });
  assert.deepEqual(modelCallAudit("deepseek-flash", response), {
    model: "deepseek-flash",
    responseModel: "deepseek-v4-pro",
    usage: response.usage,
  });
  assert.equal(modelCallAudit("deepseek-flash", {
    message: { role: "assistant", content: "好" },
    finishReason: "stop",
  }).usage, null);
});

test("thinking stays enabled and reasoning_content is sent on the next request", async () => {
  const bodies: Array<{ thinking?: { type?: string }; reasoning_effort?: string; messages?: Array<{ reasoning_content?: string | null }> }> = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as typeof bodies[number]);
    const turn = bodies.length;
    return new Response(JSON.stringify({
      model: "deepseek-flash",
      choices: [{
        finish_reason: turn === 1 ? "tool_calls" : "stop",
        message: turn === 1
          ? {
            role: "assistant",
            content: null,
            reasoning_content: "先看规格",
            tool_calls: [{ id: "c1", type: "function", function: { name: "submit_plan", arguments: "{}" } }],
          }
          : { role: "assistant", content: "好", reasoning_content: null },
      }],
    }), { status: 200 });
  };
  const client = createOpenAIClient({
    baseUrl: "https://api.deepseek.com",
    apiKey: "secret-key",
    limits: { llmMaxRetries: 0, llmInitialDelayMs: 0, llmMaxDelayMs: 0, llmJitterRatio: 0 },
    fetchImpl,
    sleep: async () => undefined,
  });
  const first = await client.complete(request, new AbortController().signal);
  assert.deepEqual(bodies[0]?.thinking, { type: "enabled" });
  assert.equal(bodies[0]?.reasoning_effort, "high");
  assert.equal(first.message.reasoning_content, "先看规格");
  assert.equal(first.message.content, null);
  assert.equal(first.message.tool_calls?.length, 1);
  const second = await client.complete({
    ...request,
    messages: [...request.messages, first.message],
  }, new AbortController().signal);
  assert.equal(bodies[1]?.messages?.at(-1)?.reasoning_content, "先看规格");
  assert.equal(second.message.reasoning_content, null);
  const third = await client.complete({
    ...request,
    messages: [...request.messages, second.message],
  }, new AbortController().signal);
  assert.equal(third.message.content, "好");
  assert.equal(bodies[2]?.messages?.at(-1)?.reasoning_content, null);
});

test("auth failures are not retried", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return new Response("no", { status: 401 });
  };
  const client = createOpenAIClient({
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "secret-key",
    limits: { llmMaxRetries: 5, llmInitialDelayMs: 0, llmMaxDelayMs: 0, llmJitterRatio: 0 },
    fetchImpl,
    sleep: async () => undefined,
  });
  await assert.rejects(() => client.complete(request, new AbortController().signal), (error: unknown) => {
    assert.ok(error instanceof LlmError);
    assert.equal(error.code, "AUTH");
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(retryDelayMs(0, 500, 10_000, 0, () => 0.5), 500);
  assert.equal(retryDelayMs(1, 500, 10_000, 0, () => 0.5), 1000);
  assert.equal(retryDelayMs(5, 500, 10_000, 0, () => 0.5), 10_000);
});
