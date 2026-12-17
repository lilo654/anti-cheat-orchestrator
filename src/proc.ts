import { spawn } from "node:child_process";
import { prepareLaunch, type ReadOnlyBind, type SandboxOptions } from "./sandbox.js";
import { abortError } from "./text.js";

export interface ProcessResult {
  exitCode: number;
  output: string;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Run a command. The default is a network-off bubblewrap with a minimal
 * environment, so the command does not inherit API keys or the caller's
 * filesystem. Pass sandbox: false only when the operator turned the sandbox off.
 * Extra env from the caller is ignored on purpose: nothing here may forward
 * holdout cases or a secret.
 */
export function runProcess(options: {
  command: string;
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
  outputLimit: number;
  stdin?: string;
  sandbox?: boolean | SandboxOptions;
  readOnly?: boolean;
  readOnlyBinds?: readonly ReadOnlyBind[];
}): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      resolve({ exitCode: 130, output: abortError(options.signal).message, stdout: "", stderr: "", timedOut: false });
      return;
    }
    let launch;
    try {
      launch = prepareLaunch({
        command: options.command,
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        sandbox: options.sandbox,
        readOnly: options.readOnly,
        readOnlyBinds: options.readOnlyBinds,
      });
    } catch (error) {
      reject(error);
      return;
    }
    const child = spawn(launch.file, launch.args, {
      cwd: launch.cwd,
      detached: launch.detached,
      env: launch.env,
      stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.stdin);
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const hardCap = Math.max(options.outputLimit * 4, options.outputLimit + 1024);
    const append = (which: "stdout" | "stderr", chunk: Buffer): void => {
      const used = stdout.length + stderr.length;
      if (used >= hardCap) return;
      const text = chunk.toString("utf8");
      const slice = text.length > hardCap - used ? text.slice(0, hardCap - used) : text;
      if (which === "stdout") stdout += slice;
      else stderr += slice;
    };
    child.stdout?.on("data", (chunk: Buffer) => append("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => append("stderr", chunk));

    const finish = (exitCode: number, timedOut: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      resolve({ exitCode, output: stdout + stderr, stdout, stderr, timedOut });
    };
    const kill = (): void => {
      if (child.pid === undefined) {
        child.kill("SIGKILL");
        return;
      }
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // The pid is not a process-group leader yet, or the group is already gone.
      }
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const onAbort = (): void => {
      kill();
      finish(130, false);
    };
    const timer = setTimeout(() => {
      kill();
      finish(124, true);
    }, options.timeoutMs);
    options.signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      stderr += error.message;
      finish(127, false);
    });
    child.on("close", (code) => {
      finish(code ?? 1, false);
    });
  });
}
