import fs from "node:fs";
import path from "node:path";
import type { PermissionMode, ToolPermission } from "./types.js";
import { isOrchestratorConfigPath } from "./config-guard.js";
import { authorizeTool, type ToolApprovalContext } from "./permissions.js";
import { runProcess } from "./proc.js";
import { SandboxError, type SandboxOptions } from "./sandbox.js";
import { trimOutput } from "./text.js";
import { listFiles } from "./workspace.js";

export interface ToolOutcome {
  ok: boolean;
  output: string;
  exitCode?: number;
}

export async function executeWorkerTool(input: {
  name: string;
  args: Record<string, unknown>;
  workspace: string;
  policy: Record<string, ToolPermission>;
  mode: PermissionMode;
  interactive: boolean;
  ask?: (prompt: string, detail?: ToolApprovalContext) => Promise<boolean>;
  callId?: string;
  configTouch?: string[];
  signal: AbortSignal;
  commandTimeoutMs: number;
  hidden?: (rel: string) => boolean;
  sandbox?: boolean | SandboxOptions;
}): Promise<ToolOutcome> {
  const auth = await authorizeTool({
    tool: input.name,
    policy: input.policy,
    mode: input.mode,
    interactive: input.interactive,
    ask: input.ask,
    callId: input.callId,
    detail: input.name === "run_command" && typeof input.args.command === "string" ? input.args.command : undefined,
  });
  if (!auth.allowed) return { ok: false, output: auth.reason };
  if ((input.name === "write_file" || input.name === "apply_edit") && typeof input.args.path === "string") {
    const rel = path.relative(path.resolve(input.workspace), path.resolve(input.workspace, input.args.path)).split(path.sep).join("/");
    if (isOrchestratorConfigPath(rel)) {
      input.configTouch?.push(rel);
      return { ok: false, output: "拒绝修改编排器配置" };
    }
  }

  try {
    switch (input.name) {
      case "read_file":
        return readFile(input.workspace, requiredString(input.args, "path"), input.hidden);
      case "list_files":
        return listDir(input.workspace, optionalString(input.args, "path") ?? ".", input.hidden);
      case "search":
        return search(input.workspace, requiredString(input.args, "query"), optionalString(input.args, "path") ?? ".", input.hidden);
      case "write_file":
        return writeFile(input.workspace, requiredString(input.args, "path"), requiredString(input.args, "content"), input.hidden);
      case "apply_edit":
        return applyEdit(
          input.workspace,
          requiredString(input.args, "path"),
          requiredString(input.args, "old_string"),
          requiredString(input.args, "new_string"),
          input.hidden,
        );
      case "run_command": {
        const command = requiredString(input.args, "command");
        const result = await runProcess({
          command,
          cwd: input.workspace,
          timeoutMs: input.commandTimeoutMs,
          signal: input.signal,
          outputLimit: 8000,
          sandbox: input.sandbox,
        });
        const output = trimOutput(result.output.trim(), 8000);
        const timed = result.timedOut ? "\n命令超时" : "";
        return {
          ok: result.exitCode === 0,
          exitCode: result.exitCode,
          output: `exit ${result.exitCode}${timed}\n${output}`,
        };
      }
      default:
        return { ok: false, output: `未知工具 ${input.name}` };
    }
  } catch (error) {
    if (error instanceof SandboxError) throw error;
    return { ok: false, output: error instanceof Error ? error.message : String(error) };
  }
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string") throw new Error(`参数 ${key} 必须是字符串`);
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`参数 ${key} 必须是字符串`);
  return value;
}

export function resolveInside(workspace: string, userPath: string): string {
  const root = fs.realpathSync(path.resolve(workspace));
  const abs = path.resolve(root, userPath);
  const relative = path.relative(root, abs);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("路径超出工作区");
  if (fs.existsSync(abs)) {
    const real = fs.realpathSync(abs);
    const relReal = path.relative(root, real);
    if (relReal.startsWith("..") || path.isAbsolute(relReal)) throw new Error("路径超出工作区");
    return real;
  }
  const parent = path.dirname(abs);
  if (fs.existsSync(parent)) {
    const realParent = fs.realpathSync(parent);
    const relParent = path.relative(root, realParent);
    if (relParent.startsWith("..") || path.isAbsolute(relParent)) throw new Error("路径超出工作区");
  }
  return abs;
}

function hiddenPath(workspace: string, userPath: string, hidden: ((rel: string) => boolean) | undefined): boolean {
  if (!hidden) return false;
  const rel = path.relative(path.resolve(workspace), path.resolve(workspace, userPath)).split(path.sep).join("/");
  return hidden(rel);
}

function readFile(workspace: string, userPath: string, hidden?: (rel: string) => boolean): ToolOutcome {
  if (hiddenPath(workspace, userPath, hidden)) return { ok: false, output: "文件不存在" };
  const abs = resolveInside(workspace, userPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return { ok: false, output: "文件不存在" };
  const stat = fs.statSync(abs);
  if (stat.size > 200_000) return { ok: false, output: "文件超过 200000 字节，拒绝读取" };
  return { ok: true, output: fs.readFileSync(abs, "utf8") };
}

function listDir(workspace: string, userPath: string, hidden?: (rel: string) => boolean): ToolOutcome {
  if (hiddenPath(workspace, userPath, hidden)) return { ok: false, output: "目录不存在" };
  const abs = resolveInside(workspace, userPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return { ok: false, output: "目录不存在" };
  const root = fs.realpathSync(path.resolve(workspace));
  const prefix = path.relative(root, abs);
  const files = listFiles(abs)
    .map((rel) => (prefix ? path.join(prefix, rel) : rel).split(path.sep).join("/"))
    .filter((rel) => !hidden?.(rel));
  return { ok: true, output: files.join("\n") };
}

function search(workspace: string, query: string, userPath: string, hidden?: (rel: string) => boolean): ToolOutcome {
  if (!query) return { ok: false, output: "query 为空" };
  const abs = resolveInside(workspace, userPath);
  const root = fs.realpathSync(path.resolve(workspace));
  const files = fs.statSync(abs).isDirectory() ? listFiles(abs).map((rel) => path.join(abs, rel)) : [abs];
  const visible = files.filter((file) => {
    const rel = path.relative(root, file).split(path.sep).join("/");
    return !hidden?.(rel);
  });
  const hits: string[] = [];
  for (const file of visible) {
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i]?.includes(query)) continue;
      const rel = path.relative(root, file).split(path.sep).join("/");
      hits.push(`${rel}:${i + 1}:${lines[i]}`);
      if (hits.length >= 50) return { ok: true, output: hits.join("\n") };
    }
  }
  return { ok: true, output: hits.join("\n") };
}

function writeFile(workspace: string, userPath: string, content: string, hidden?: (rel: string) => boolean): ToolOutcome {
  if (hiddenPath(workspace, userPath, hidden)) return { ok: false, output: "文件不存在" };
  const abs = resolveInside(workspace, userPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return { ok: true, output: `已写入 ${userPath}` };
}

function applyEdit(
  workspace: string,
  userPath: string,
  oldString: string,
  newString: string,
  hidden?: (rel: string) => boolean,
): ToolOutcome {
  if (!oldString) return { ok: false, output: "old_string 为空" };
  if (hiddenPath(workspace, userPath, hidden)) return { ok: false, output: "文件不存在" };
  const abs = resolveInside(workspace, userPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return { ok: false, output: "文件不存在" };
  const text = fs.readFileSync(abs, "utf8");
  const count = text.split(oldString).length - 1;
  if (count !== 1) return { ok: false, output: `old_string 需要唯一匹配，实际 ${count} 处` };
  fs.writeFileSync(abs, text.replace(oldString, newString), "utf8");
  return { ok: true, output: `已修改 ${userPath}` };
}
