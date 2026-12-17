import fs from "node:fs";
import path from "node:path";
import { isInsideWorkspace } from "./config-guard.js";
import { DEFAULT_HIDDEN_GLOBS } from "./hidden.js";
import { DEFAULT_LIMITS, assertLimits } from "./limits.js";
import { defaultSandboxOptions, sandboxEnabledFrom, type SandboxOptions } from "./sandbox.js";
import type { HoldoutSuite, Limits, PermissionMode, ToolPermission } from "./types.js";

export interface ProviderConfig {
  baseUrl: string;
  apiKeyEnv: string;
  orchestratorModel: string;
  workerModel: string;
}

export interface GateConfig {
  commands: string[];
  timeoutMs: number;
  outputLimit: number;
  hidden: string[];
  holdout: HoldoutSuite | null;
  holdouts: Record<string, HoldoutSuite>;
}

export interface AppConfig {
  provider: ProviderConfig;
  gate: GateConfig;
  limits: Limits;
  sandbox: SandboxOptions;
  permissions: Record<string, ToolPermission>;
  permissionMode: PermissionMode;
}

export const DEFAULT_PERMISSIONS: Record<string, ToolPermission> = {
  read_file: "auto",
  list_files: "auto",
  search: "auto",
  write_file: "ask",
  apply_edit: "ask",
  run_command: "ask",
};

export function defaultConfig(): AppConfig {
  return {
    provider: {
      baseUrl: "https://api.deepseek.com",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      orchestratorModel: "deepseek-flash",
      workerModel: "deepseek-flash",
    },
    gate: {
      commands: [],
      timeoutMs: 120_000,
      outputLimit: 4000,
      hidden: [...DEFAULT_HIDDEN_GLOBS],
      holdout: null,
      holdouts: {},
    },
    limits: { ...DEFAULT_LIMITS },
    sandbox: defaultSandboxOptions(),
    permissions: { ...DEFAULT_PERMISSIONS },
    permissionMode: "auto",
  };
}

export interface LaunchConfig {
  config: AppConfig;
  /** A config file outside the workspace supplied sandbox, gate, permission, and limit settings. */
  trustedFile: boolean;
  /** A file inside the workspace was read, and its security settings were ignored. */
  ignoredWorkspaceSecurity: boolean;
}

/**
 * Load a config file. Security settings in the file apply only when
 * `trustSecurity` is true. Callers that launch a run must use `loadLaunchConfig`,
 * which trusts a file only when it sits outside the workspace. Model names may
 * still come from an in-workspace file. `baseUrl` and `apiKeyEnv` may not:
 * they choose where the API key is sent.
 */
export function loadConfig(file?: string, options?: { trustSecurity?: boolean }): AppConfig {
  const config = defaultConfig();
  const trustSecurity = options?.trustSecurity !== false;
  if (file) {
    if (!fs.existsSync(file)) throw new Error(`找不到配置文件 ${file}`);
    applyFile(config, JSON.parse(fs.readFileSync(file, "utf8")) as unknown, trustSecurity);
  }
  applyProcessEnv(config, process.env);
  assertLimits(config.limits);
  return config;
}

/** Environment of the launching process. This overrides both trusted and untrusted files. */
export function applyProcessEnv(config: AppConfig, env: NodeJS.ProcessEnv): void {
  if (env.ORCH_BASE_URL) config.provider.baseUrl = env.ORCH_BASE_URL;
  if (env.ORCH_ORCHESTRATOR_MODEL) config.provider.orchestratorModel = env.ORCH_ORCHESTRATOR_MODEL;
  if (env.ORCH_WORKER_MODEL) config.provider.workerModel = env.ORCH_WORKER_MODEL;
  if (env.ORCH_SANDBOX !== undefined && env.ORCH_SANDBOX !== "") {
    config.sandbox.enabled = sandboxEnabledFrom(env.ORCH_SANDBOX);
  }
  if (env.ORCH_PERMISSION_MODE !== undefined && env.ORCH_PERMISSION_MODE !== "") {
    if (env.ORCH_PERMISSION_MODE !== "auto" && env.ORCH_PERMISSION_MODE !== "ask") {
      throw new Error("ORCH_PERMISSION_MODE 必须是 auto 或 ask");
    }
    config.permissionMode = env.ORCH_PERMISSION_MODE;
  }
}

/**
 * CLI and serve entry. A file inside the workspace cannot set the sandbox,
 * permission mode, gate commands, hidden globs, holdout, or limits.
 */
export function loadLaunchConfig(workspace: string, configPath?: string): LaunchConfig {
  const resolvedWorkspace = path.resolve(workspace);
  const file = path.resolve(configPath ?? path.join(resolvedWorkspace, "orchestrator.config.json"));
  const exists = fs.existsSync(file);
  const inside = exists && isInsideWorkspace(resolvedWorkspace, file);
  const config = loadConfig(exists ? file : undefined, { trustSecurity: exists && !inside });
  return {
    config,
    trustedFile: exists && !inside,
    ignoredWorkspaceSecurity: inside,
  };
}

/** Load holdout cases from a file that is not part of the worker workspace. */
export function applyHoldoutFile(config: AppConfig, file: string): void {
  if (!fs.existsSync(file)) throw new Error(`找不到隐藏验收文件 ${file}`);
  const root = record(JSON.parse(fs.readFileSync(file, "utf8")) as unknown, "holdout file");
  if (root.holdout !== undefined) {
    config.gate.holdout = root.holdout === null ? null : parseSuite(root.holdout, "holdout");
  }
  if (root.holdouts !== undefined) {
    const table = record(root.holdouts, "holdouts");
    const parsed: Record<string, HoldoutSuite> = {};
    for (const [id, suite] of Object.entries(table)) parsed[id] = parseSuite(suite, `holdouts.${id}`);
    config.gate.holdouts = parsed;
  }
}

function applyFile(config: AppConfig, value: unknown, trustSecurity: boolean): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("配置文件必须是 JSON 对象");
  const root = value as Record<string, unknown>;
  if (root.provider !== undefined) {
    const provider = record(root.provider, "provider");
    if (trustSecurity && typeof provider.baseUrl === "string") config.provider.baseUrl = provider.baseUrl;
    if (trustSecurity && typeof provider.apiKeyEnv === "string") config.provider.apiKeyEnv = provider.apiKeyEnv;
    if (typeof provider.orchestratorModel === "string") config.provider.orchestratorModel = provider.orchestratorModel;
    if (typeof provider.workerModel === "string") config.provider.workerModel = provider.workerModel;
  }
  if (!trustSecurity) return;
  if (root.gate !== undefined) {
    const gate = record(root.gate, "gate");
    if (gate.commands !== undefined) {
      if (!Array.isArray(gate.commands) || !gate.commands.every((item) => typeof item === "string")) {
        throw new Error("gate.commands 必须是字符串数组");
      }
      config.gate.commands = gate.commands;
    }
    if (gate.timeoutMs !== undefined) config.gate.timeoutMs = positive(gate.timeoutMs, "gate.timeoutMs");
    if (gate.outputLimit !== undefined) config.gate.outputLimit = positive(gate.outputLimit, "gate.outputLimit");
    if (gate.hidden !== undefined) {
      if (!Array.isArray(gate.hidden) || !gate.hidden.every((item) => typeof item === "string")) {
        throw new Error("gate.hidden 必须是字符串数组");
      }
      config.gate.hidden = gate.hidden;
    }
    if (gate.holdout !== undefined) config.gate.holdout = gate.holdout === null ? null : parseSuite(gate.holdout, "gate.holdout");
    if (gate.holdouts !== undefined) {
      const table = record(gate.holdouts, "gate.holdouts");
      const parsed: Record<string, HoldoutSuite> = {};
      for (const [id, suite] of Object.entries(table)) parsed[id] = parseSuite(suite, `gate.holdouts.${id}`);
      config.gate.holdouts = parsed;
    }
  }
  if (root.limits !== undefined) {
    const limits = record(root.limits, "limits");
    const keys = [
      "maxActiveSubagents",
      "maxDepth",
      "maxParallelToolCalls",
      "workerMaxTurns",
      "maxWorkerAttempts",
      "orchestratorMaxTurns",
      "llmMaxRetries",
      "llmInitialDelayMs",
      "llmMaxDelayMs",
    ] as const;
    for (const key of keys) {
      if (limits[key] !== undefined) config.limits[key] = nonNegative(limits[key], `limits.${key}`);
    }
    if (limits.llmJitterRatio !== undefined) {
      const ratio = limits.llmJitterRatio;
      if (typeof ratio !== "number" || ratio < 0 || ratio > 1) throw new Error("limits.llmJitterRatio 必须在 0 到 1 之间");
      config.limits.llmJitterRatio = ratio;
    }
    if (limits.workerTimeoutMs !== undefined) {
      config.limits.workerTimeoutMs = limits.workerTimeoutMs === null ? null : positive(limits.workerTimeoutMs, "limits.workerTimeoutMs");
    }
    if (limits.maxTokens !== undefined) {
      config.limits.maxTokens = limits.maxTokens === null ? null : positive(limits.maxTokens, "limits.maxTokens");
    }
  }
  if (root.permissions !== undefined) {
    const permissions = record(root.permissions, "permissions");
    for (const [name, rule] of Object.entries(permissions)) {
      if (rule !== "auto" && rule !== "ask" && rule !== "deny") throw new Error(`permissions.${name} 必须是 auto、ask 或 deny`);
      config.permissions[name] = rule;
    }
  }
  if (root.permissionMode !== undefined) {
    if (root.permissionMode !== "auto" && root.permissionMode !== "ask") throw new Error("permissionMode 必须是 auto 或 ask");
    config.permissionMode = root.permissionMode;
  }
  if (root.sandbox !== undefined) {
    const sandbox = record(root.sandbox, "sandbox");
    if (sandbox.enabled !== undefined) {
      if (typeof sandbox.enabled !== "boolean") throw new Error("sandbox.enabled 必须是布尔值");
      config.sandbox.enabled = sandbox.enabled;
    }
    if (sandbox.memoryBytes !== undefined) config.sandbox.memoryBytes = positive(sandbox.memoryBytes, "sandbox.memoryBytes");
    if (sandbox.maxProcesses !== undefined) config.sandbox.maxProcesses = positive(sandbox.maxProcesses, "sandbox.maxProcesses");
  }
}

function parseSuite(value: unknown, label: string): HoldoutSuite {
  const suite = record(value, label);
  if (suite.language !== "javascript" && suite.language !== "python") {
    throw new Error(`${label}.language 必须是 javascript 或 python`);
  }
  if (typeof suite.entry !== "string" || suite.entry.length === 0) throw new Error(`${label}.entry 必须是字符串`);
  if (!Array.isArray(suite.cases)) throw new Error(`${label}.cases 必须是数组`);
  const cases = suite.cases.map((item, index) => {
    const row = record(item, `${label}.cases[${index}]`);
    if (typeof row.fn !== "string" || !Array.isArray(row.args) || !("value" in row)) {
      throw new Error(`${label}.cases[${index}] 需要 fn、args 和 value`);
    }
    return { fn: row.fn, args: row.args, value: row.value };
  });
  return { language: suite.language, entry: suite.entry, cases };
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} 必须是对象`);
  return value as Record<string, unknown>;
}

function positive(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`${label} 必须是正整数`);
  return value;
}

function nonNegative(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`${label} 必须是非负整数`);
  return value;
}
