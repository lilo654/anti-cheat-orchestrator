import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SKIP = new Set(["node_modules", ".git", "dist", ".orchestrator", "coverage"]);

export function listFiles(root: string, ignore: readonly string[] = []): string[] {
  const extra = new Set(ignore);
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).split(path.sep).join("/");
      if (extra.has(rel)) continue;
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) out.push(rel);
    }
  };
  walk(root);
  out.sort();
  return out;
}

export function fingerprint(root: string, ignore: readonly string[] = []): string {
  const hash = createHash("sha256");
  for (const rel of listFiles(root, ignore)) {
    hash.update(rel);
    hash.update("\0");
    try {
      hash.update(fs.readFileSync(path.join(root, rel)));
    } catch {
      hash.update("<unreadable>");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** Missing files are deletions, not errors. ENOENT while reading returns null. */
export function readFileIfExists(root: string, rel: string): string | null {
  try {
    const abs = path.join(root, rel);
    if (!fs.statSync(abs).isFile()) return null;
    return fs.readFileSync(abs, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** Put listed paths back to a snapshot. A missing previous value deletes the file. */
export function restoreSnapshot(workspace: string, before: ReadonlyMap<string, string | null>, paths: readonly string[]): void {
  for (const rel of paths) {
    const previous = before.has(rel) ? before.get(rel) ?? null : null;
    const target = path.join(workspace, rel);
    if (previous === null) {
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, previous);
    }
  }
}

export function snapshotFiles(root: string, files: readonly string[]): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const file of [...files].sort()) map.set(file, readFileIfExists(root, file));
  return map;
}

export function changedFiles(before: ReadonlyMap<string, string | null>, after: ReadonlyMap<string, string | null>): string[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths].filter((file) => before.get(file) !== after.get(file)).sort();
}

/** State handed to the next fresh worker. Not a unified diff utility; contents are the source of truth. */
export function renderDiff(before: ReadonlyMap<string, string | null>, after: ReadonlyMap<string, string | null>, limit: number): string {
  const lines: string[] = [];
  for (const file of changedFiles(before, after)) {
    lines.push(`diff ${file}`);
    lines.push("--- before");
    lines.push(before.get(file) ?? "(missing)");
    lines.push("+++ after");
    lines.push(after.get(file) ?? "(missing)");
  }
  const text = lines.join("\n");
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n...[diff trimmed]...`;
}
