import fs from "node:fs";
import path from "node:path";

/** Files that must not supply sandbox, permission, gate, holdout, or limit settings. */
export function isOrchestratorConfigPath(rel: string): boolean {
  const base = rel.split(/[/\\]/).filter(Boolean).pop() ?? "";
  return base === "orchestrator.config.json" || base === "orchestrator.config.jsonc";
}

/** True when `file` is the workspace itself or a path inside it. */
export function isInsideWorkspace(workspace: string, file: string): boolean {
  const root = existingReal(path.resolve(workspace));
  const target = existingReal(path.resolve(file));
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

function existingReal(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    const parent = path.dirname(target);
    try {
      return path.join(fs.realpathSync(parent), path.basename(target));
    } catch {
      return target;
    }
  }
}
