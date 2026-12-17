import path from "node:path";
import type { ChatMessage, ToolDefinition } from "../types.js";
import { canonicalJson } from "../text.js";

/**
 * Context parts in the only order we send them.
 * Time is last so the preceding bytes stay stable for prompt caching.
 * Workers pass an empty history: conversation history belongs to the orchestrator.
 */
export type ContextPart =
  | { kind: "system_prompt"; text: string }
  | { kind: "tool_definitions"; canonicalJson: string; tools: ToolDefinition[] }
  | { kind: "workspace"; path: string }
  | { kind: "history"; messages: ChatMessage[] }
  | { kind: "current_turn"; messages: ChatMessage[] }
  | { kind: "current_time"; iso: string };

export interface AssembledContext {
  parts: ContextPart[];
  messages: ChatMessage[];
  tools: ToolDefinition[];
  /** Bytes of every part except current time. */
  prefixBytes: string;
  now: string;
}

export function normalizeWorkspacePath(workspace: string): string {
  const resolved = path.resolve(workspace);
  const root = path.parse(resolved).root;
  if (resolved !== root && resolved.endsWith(path.sep)) return resolved.slice(0, -1);
  return resolved;
}

export function assembleContext(input: {
  systemPrompt: string;
  tools: readonly ToolDefinition[];
  workspacePath: string;
  history: readonly ChatMessage[];
  currentTurn: readonly ChatMessage[];
  now: string;
}): AssembledContext {
  const tools = canonicalizeTools(input.tools);
  const toolJson = canonicalJson(tools);
  const workspace = normalizeWorkspacePath(input.workspacePath);
  const parts: ContextPart[] = [
    { kind: "system_prompt", text: input.systemPrompt },
    { kind: "tool_definitions", canonicalJson: toolJson, tools },
    { kind: "workspace", path: workspace },
    { kind: "history", messages: input.history.map(cloneMessage) },
    { kind: "current_turn", messages: input.currentTurn.map(cloneMessage) },
    { kind: "current_time", iso: input.now },
  ];
  const messages: ChatMessage[] = [
    { role: "system", content: input.systemPrompt },
    { role: "system", content: toolJson },
    { role: "system", content: workspace },
    ...input.history.map(cloneMessage),
    ...input.currentTurn.map(cloneMessage),
    { role: "system", content: input.now },
  ];
  const prefixBytes = parts
    .filter((part) => part.kind !== "current_time")
    .map(encodePart)
    .join("\n---\n");
  return { parts, messages, tools, prefixBytes, now: input.now };
}

export function canonicalizeTools(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return [...tools]
    .map((tool) => JSON.parse(canonicalJson(tool)) as ToolDefinition)
    .sort((a, b) => a.function.name.localeCompare(b.function.name));
}

function encodePart(part: ContextPart): string {
  switch (part.kind) {
    case "system_prompt":
      return `system_prompt\n${part.text}`;
    case "tool_definitions":
      return `tool_definitions\n${part.canonicalJson}`;
    case "workspace":
      return `workspace\n${part.path}`;
    case "history":
      return `history\n${canonicalJson(part.messages)}`;
    case "current_turn":
      return `current_turn\n${canonicalJson(part.messages)}`;
    case "current_time":
      return `current_time\n${part.iso}`;
    default: {
      const neverPart: never = part;
      return neverPart;
    }
  }
}

function cloneMessage(message: ChatMessage): ChatMessage {
  return JSON.parse(JSON.stringify(message)) as ChatMessage;
}
