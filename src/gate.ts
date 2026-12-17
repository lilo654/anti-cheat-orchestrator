import type { GateResult } from "./types.js";
import { runProcess } from "./proc.js";
import type { SandboxOptions } from "./sandbox.js";
import { trimOutput } from "./text.js";

/**
 * The only success predicate. The worker note is accepted as a parameter so
 * callers cannot "forget" it, and it is deliberately unused.
 */
export function decideAcceptance(input: {
  editGeneration: number;
  gate: { passed: boolean; generation: number } | null;
  workerNote: string;
}): boolean {
  void input.workerNote;
  if (!input.gate?.passed) return false;
  if (!Number.isSafeInteger(input.editGeneration) || input.editGeneration < 1) return false;
  if (input.gate.generation !== input.editGeneration) return false;
  return true;
}

export async function runGate(input: {
  id: string;
  workspace: string;
  commands: readonly string[];
  timeoutMs: number;
  outputLimit: number;
  generation: number;
  signal: AbortSignal;
  sandbox?: boolean | SandboxOptions;
}): Promise<GateResult> {
  if (input.commands.length === 0) {
    return {
      id: input.id,
      passed: false,
      generation: input.generation,
      commands: [{
        command: "(none)",
        exitCode: 1,
        output: "未配置门禁命令，不能把子任务标为已验证",
        timedOut: false,
      }],
    };
  }
  const commands = [];
  let passed = true;
  for (const command of input.commands) {
    if (input.signal.aborted) {
      commands.push({ command, exitCode: 130, output: "已取消", timedOut: false });
      passed = false;
      break;
    }
    const result = await runProcess({
      command,
      cwd: input.workspace,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      outputLimit: input.outputLimit,
      sandbox: input.sandbox,
    });
    commands.push({
      command,
      exitCode: result.exitCode,
      output: trimOutput(result.output.trim(), input.outputLimit),
      timedOut: result.timedOut,
    });
    if (result.exitCode !== 0) {
      passed = false;
      break;
    }
  }
  return { id: input.id, passed, generation: input.generation, commands };
}
