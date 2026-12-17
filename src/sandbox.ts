import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * bubblewrap around worker commands, gate commands, holdout children, and the
 * cheat scanner. The bwrap process itself is started with a minimal environment:
 * inside the sandbox, /proc/1/environ is that environment, and --clearenv does
 * not wipe it. --setenv then builds the inner command's environment.
 */
export const DEFAULT_SANDBOX_MEMORY_BYTES = 4 * 1024 * 1024 * 1024;
export const DEFAULT_SANDBOX_MAX_PROCESSES = 256;
const NOFILE = 1024;
const CPU_FLOOR_SECONDS = 30;

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxError";
  }
}

export interface SandboxOptions {
  enabled: boolean;
  memoryBytes: number;
  maxProcesses: number;
}

export interface ReadOnlyBind {
  host: string;
  dest: string;
}

export interface LaunchRequest {
  command: string;
  cwd: string;
  timeoutMs: number;
  sandbox?: boolean | SandboxOptions;
  readOnly?: boolean;
  readOnlyBinds?: readonly ReadOnlyBind[];
  /** Test seam. Production leaves this unset and looks up bwrap and prlimit on PATH. */
  binaries?: { bwrap?: string | null; prlimit?: string | null };
}

export interface LaunchSpec {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  detached: boolean;
  cwd: string;
}

export function defaultSandboxOptions(): SandboxOptions {
  return {
    enabled: true,
    memoryBytes: DEFAULT_SANDBOX_MEMORY_BYTES,
    maxProcesses: DEFAULT_SANDBOX_MAX_PROCESSES,
  };
}

export function sandboxEnabledFrom(value: string): boolean {
  return !/^(0|false|off|no)$/i.test(value.trim());
}

export function resolveSandbox(sandbox: boolean | SandboxOptions | undefined): SandboxOptions {
  const base = defaultSandboxOptions();
  if (typeof sandbox === "boolean") return { ...base, enabled: sandbox };
  if (sandbox) return sandbox;
  const env = process.env.ORCH_SANDBOX;
  if (env !== undefined && env !== "") base.enabled = sandboxEnabledFrom(env);
  return base;
}

export function findExecutable(name: string, fixed: readonly string[]): string | null {
  const candidates = [...fixed];
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir) candidates.push(path.join(dir, name));
  }
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile() && (stat.mode & 0o111) !== 0) return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

export function findBwrap(): string | null {
  return findExecutable("bwrap", ["/usr/bin/bwrap", "/bin/bwrap"]);
}

export function findPrlimit(): string | null {
  return findExecutable("prlimit", ["/usr/bin/prlimit", "/bin/prlimit"]);
}

export function sandboxAvailable(): boolean {
  return findBwrap() !== null && findPrlimit() !== null;
}

export function sandboxSkipReason(): string | false {
  if (!findBwrap()) return "bwrap 不可用，跳过沙箱测试";
  if (!findPrlimit()) return "prlimit 不可用，跳过沙箱测试";
  return false;
}

export function missingSandboxMessage(kind: "bwrap" | "prlimit"): string {
  if (kind === "bwrap") {
    return "沙箱已开启，但找不到 bwrap（bubblewrap）。安装 bubblewrap，或设置 ORCH_SANDBOX=0，或在配置里把 sandbox.enabled 设为 false。";
  }
  return "沙箱已开启，但找不到 prlimit。安装 util-linux，或设置 ORCH_SANDBOX=0，或在配置里把 sandbox.enabled 设为 false。";
}

export function prepareLaunch(request: LaunchRequest): LaunchSpec {
  const sandbox = resolveSandbox(request.sandbox);
  const cwd = path.resolve(request.cwd);
  if (!sandbox.enabled) {
    return {
      file: "/bin/sh",
      args: ["-c", request.command],
      env: unsandboxedEnv(cwd),
      detached: true,
      cwd,
    };
  }
  const bwrap = request.binaries && "bwrap" in request.binaries ? request.binaries.bwrap ?? null : findBwrap();
  const prlimit = request.binaries && "prlimit" in request.binaries ? request.binaries.prlimit ?? null : findPrlimit();
  if (!bwrap) throw new SandboxError(missingSandboxMessage("bwrap"));
  if (!prlimit) throw new SandboxError(missingSandboxMessage("prlimit"));
  const inner = innerEnv();
  const args = [
    `--as=${sandbox.memoryBytes}:${sandbox.memoryBytes}`,
    `--nproc=${processCeiling(sandbox.maxProcesses)}:${processCeiling(sandbox.maxProcesses)}`,
    `--nofile=${NOFILE}:${NOFILE}`,
    `--cpu=${cpuSeconds(request.timeoutMs)}:${cpuSeconds(request.timeoutMs)}`,
    "--",
    bwrap,
    ...bwrapArgs({
      cwd,
      command: request.command,
      readOnly: request.readOnly === true,
      readOnlyBinds: request.readOnlyBinds ?? [],
      inner,
    }),
  ];
  return {
    file: prlimit,
    args,
    env: bwrapProcessEnv(),
    detached: false,
    cwd: os.tmpdir(),
  };
}

function cpuSeconds(timeoutMs: number): number {
  const fromTimeout = Number.isFinite(timeoutMs) ? Math.ceil(timeoutMs / 1000) + 15 : CPU_FLOOR_SECONDS;
  return Math.max(CPU_FLOOR_SECONDS, fromTimeout);
}

/**
 * RLIMIT_NPROC counts every process of this uid, not just the sandbox.
 * A ceiling below the current count makes the next fork fail, so the
 * configured maxProcesses is how many additional processes the sandbox may create.
 */
function processCeiling(extra: number): number {
  const current = liveProcessCount();
  const room = Number.isSafeInteger(extra) && extra > 0 ? extra : DEFAULT_SANDBOX_MAX_PROCESSES;
  return current + room;
}

function liveProcessCount(): number {
  try {
    return fs.readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name)).length;
  } catch {
    return 1;
  }
}

function bwrapProcessEnv(): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp",
    LANG: "C",
  };
}

function innerEnv(): Record<string, string> {
  return {
    PATH: nodePath(),
    HOME: "/tmp/home",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TMPDIR: "/tmp",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONPYCACHEPREFIX: "/tmp",
    PYTHONUNBUFFERED: "1",
    PYTHONWARNINGS: "ignore",
  };
}

function unsandboxedEnv(cwd: string): NodeJS.ProcessEnv {
  const nodeDir = path.dirname(fs.realpathSync(process.execPath));
  const parts = [nodeDir, "/usr/bin", "/bin"];
  return {
    PATH: parts.filter((dir, index) => parts.indexOf(dir) === index).join(":"),
    HOME: cwd,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TMPDIR: os.tmpdir(),
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
    PYTHONWARNINGS: "ignore",
  };
}

function nodePath(): string {
  return "/opt/bin:/usr/bin:/bin";
}

function bwrapArgs(input: {
  cwd: string;
  command: string;
  readOnly: boolean;
  readOnlyBinds: readonly ReadOnlyBind[];
  inner: Record<string, string>;
}): string[] {
  const args = [
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
  ];
  bindSystem(args);
  args.push("--dir", "/opt", "--dir", "/opt/bin");
  const nodeBinary = fs.realpathSync(process.execPath);
  args.push("--ro-bind", nodeBinary, "/opt/bin/node");
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/tmp/home");
  if (input.readOnly) args.push("--ro-bind", input.cwd, input.cwd);
  else args.push("--bind", input.cwd, input.cwd);
  for (const bind of input.readOnlyBinds) {
    const host = path.resolve(bind.host);
    const dest = bind.dest;
    if (!dest.startsWith("/")) throw new SandboxError(`沙箱绑定目标必须是绝对路径：${dest}`);
    args.push("--ro-bind", host, dest);
  }
  for (const [key, value] of Object.entries(input.inner)) {
    args.push("--setenv", key, value);
  }
  args.push("--chdir", input.cwd, "--", "/bin/sh", "-c", input.command);
  return args;
}

function bindSystem(args: string[]): void {
  if (!fs.existsSync("/usr")) throw new SandboxError("沙箱需要只读绑定 /usr，但这台机器上没有该目录。");
  args.push("--ro-bind", "/usr", "/usr");
  linkOrBind(args, "/bin", "bin");
  linkOrBind(args, "/lib", "lib");
  linkOrBind(args, "/lib64", "lib64");
}

function linkOrBind(args: string[], host: string, name: string): void {
  if (!fs.existsSync(host)) return;
  if (fs.lstatSync(host).isSymbolicLink()) args.push("--symlink", `usr/${name}`, `/${name}`);
  else args.push("--ro-bind", host, `/${name}`);
}
