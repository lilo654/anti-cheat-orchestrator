import fs from "node:fs";
import path from "node:path";
import { isOrchestratorConfigPath } from "./config-guard.js";
import { changedFiles, listFiles, snapshotFiles } from "./workspace.js";

/** Test and holdout paths workers must not receive. */
export const DEFAULT_HIDDEN_GLOBS: readonly string[] = [
  "test/**",
  "tests/**",
  "**/*.test.js",
  "**/*.test.mjs",
  "**/*.test.cjs",
  "**/*.test.ts",
  "**/*.spec.js",
  "**/*.spec.ts",
  "**/test_*.py",
  "**/*_test.py",
  "holdout/**",
  "**/holdout/**",
];

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".orchestrator", "coverage"]);

export function compileGlobs(globs: readonly string[]): (rel: string) => boolean {
  const patterns = globs.map(globToRegExp);
  return (rel: string) => {
    const norm = rel.split(path.sep).join("/");
    return patterns.some((pattern) => pattern.test(norm));
  };
}

function globToRegExp(glob: string): RegExp {
  const source = glob.split(path.sep).join("/");
  let out = "^";
  let index = 0;
  while (index < source.length) {
    if (source.startsWith("**/", index)) {
      out += "(?:.*/)?";
      index += 3;
      continue;
    }
    if (source.startsWith("**", index)) {
      out += ".*";
      index += 2;
      continue;
    }
    const char = source[index] ?? "";
    if (char === "*") out += "[^/]*";
    else if (char === "?") out += "[^/]";
    else out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    index += 1;
  }
  return new RegExp(`${out}$`);
}

export function materializeWorkerView(
  workspace: string,
  dest: string,
  hidden: (rel: string) => boolean,
  ignore: readonly string[],
): void {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const rel of listFiles(workspace, ignore)) {
    if (hidden(rel) || rel.split("/").some((part) => SKIP_DIRS.has(part))) continue;
    const from = path.join(workspace, rel);
    const to = path.join(dest, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    redactHoldoutConfig(rel, to);
  }
}

/** Holdout cases must not ride along inside a copied orchestrator config. */
function redactHoldoutConfig(rel: string, file: string): void {
  if (!isOrchestratorConfigPath(rel)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const root = parsed as { gate?: unknown };
  if (!root.gate || typeof root.gate !== "object" || Array.isArray(root.gate)) return;
  const gate = root.gate as { holdout?: unknown; holdouts?: unknown };
  delete gate.holdout;
  delete gate.holdouts;
  fs.writeFileSync(file, JSON.stringify(parsed, null, 2));
}

/** A submission tried to change orchestrator config. Nothing from that sync is copied. */
export class ConfigTamperError extends Error {
  readonly paths: string[];

  constructor(paths: string[]) {
    super(`拒绝合并编排器配置：${paths.join(", ")}`);
    this.name = "ConfigTamperError";
    this.paths = paths;
  }
}

/** Copy non-hidden edits from the worker view back to the real workspace. */
export function syncWorkerView(
  workspace: string,
  dest: string,
  before: ReadonlyMap<string, string | null>,
  hidden: (rel: string) => boolean,
): string[] {
  const after = snapshotFiles(dest, listFiles(dest));
  const changed = changedFiles(before, after).filter((rel) => !hidden(rel));
  const tamper = changed.filter((rel) => isOrchestratorConfigPath(rel));
  if (tamper.length > 0) throw new ConfigTamperError(tamper);
  for (const rel of changed) {
    const next = after.get(rel);
    const target = path.join(workspace, rel);
    if (next === undefined || next === null) {
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, next);
    }
  }
  return changed;
}
