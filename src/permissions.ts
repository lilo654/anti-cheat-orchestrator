import type { PermissionMode, ToolPermission } from "./types.js";

export interface ToolApprovalContext {
  tool: string;
  callId?: string;
  detail?: string;
}

export async function authorizeTool(input: {
  tool: string;
  policy: Record<string, ToolPermission>;
  mode: PermissionMode;
  interactive: boolean;
  callId?: string;
  detail?: string;
  ask?: (prompt: string, detail?: ToolApprovalContext) => Promise<boolean>;
}): Promise<{ allowed: boolean; reason: string }> {
  const rule = input.policy[input.tool] ?? "ask";
  if (rule === "deny") return { allowed: false, reason: "策略拒绝该工具" };
  if (input.mode === "auto" || rule === "auto") return { allowed: true, reason: "自动允许" };
  if (!input.interactive || !input.ask) {
    return { allowed: false, reason: "非交互模式下需要询问的工具已拒绝" };
  }
  const allowed = await input.ask(`允许执行工具 ${input.tool}？`, {
    tool: input.tool,
    callId: input.callId,
    detail: input.detail,
  });
  return allowed
    ? { allowed: true, reason: "用户允许" }
    : { allowed: false, reason: "用户拒绝" };
}
