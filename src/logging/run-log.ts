import fs from "node:fs";
import path from "node:path";
import type { GateResult } from "../types.js";

export interface LogEntry {
  seq: number;
  ts: string;
  type: string;
  [key: string]: unknown;
}

export class RunLog {
  readonly entries: LogEntry[] = [];
  private seq = 0;

  constructor(
    readonly file: string,
    private readonly now: () => Date = () => new Date(),
    private readonly redact: (text: string) => string = (text) => text,
    private readonly onWrite?: (entry: LogEntry) => void,
  ) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  write(entry: Record<string, unknown>): LogEntry {
    const full = {
      seq: ++this.seq,
      ts: this.now().toISOString(),
      ...entry,
    };
    const line = this.redact(JSON.stringify(full));
    fs.appendFileSync(this.file, `${line}\n`, "utf8");
    const parsed = JSON.parse(line) as LogEntry;
    this.entries.push(parsed);
    this.onWrite?.(parsed);
    return parsed;
  }

  findGate(id: string): GateResult | undefined {
    const entry = [...this.entries].reverse().find((item) => item.type === "gate_result" && item.id === id);
    if (!entry) return undefined;
    return {
      id: String(entry.id),
      passed: entry.passed === true,
      generation: Number(entry.generation),
      commands: Array.isArray(entry.commands) ? entry.commands as GateResult["commands"] : [],
    };
  }

  changedFiles(): Set<string> {
    const files = new Set<string>();
    for (const entry of this.entries) {
      if (entry.type === "files_changed" && Array.isArray(entry.files)) {
        for (const file of entry.files) files.add(String(file));
      }
      if (entry.type === "tool_call" && (entry.tool === "write_file" || entry.tool === "apply_edit") && entry.ok === true) {
        const args = entry.args as { path?: unknown } | undefined;
        if (args && typeof args.path === "string") files.add(args.path);
      }
    }
    return files;
  }
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}
