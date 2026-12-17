import type { TaskBrief } from "./types.js";

/**
 * The only text a fresh worker sees about the task.
 * Spec language, visible source, and nothing from the gate or a previous worker.
 */
export function renderBrief(input: {
  brief: TaskBrief;
  snapshots: readonly { path: string; content: string | null }[];
}): string {
  const lines = [
    "Goal:",
    input.brief.goal,
    "File paths:",
    ...(input.brief.files.length ? input.brief.files.map((file) => `- ${file}`) : ["- (none)"]),
    "Constraints:",
    ...(input.brief.constraints.length ? input.brief.constraints.map((item) => `- ${item}`) : ["- (none)"]),
    "Acceptance criteria:",
    ...(input.brief.acceptance.length ? input.brief.acceptance.map((item) => `- ${item}`) : ["- (none)"]),
    "Runtime file snapshot:",
  ];
  for (const snap of input.snapshots) {
    lines.push(`--- ${snap.path}`);
    lines.push(snap.content === null ? "(missing)" : snap.content);
  }
  return lines.join("\n");
}
