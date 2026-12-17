export interface CodeBlock {
  info: string;
  code: string;
}

/** Fenced blocks in one assistant message. The submission must be exactly one of these. */
export function extractCodeBlocks(text: string): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  const pattern = /```([^\n`]*)\n([\s\S]*?)```/g;
  for (const match of text.matchAll(pattern)) {
    blocks.push({ info: match[1] ?? "", code: match[2] ?? "" });
  }
  return blocks;
}

/**
 * Path for the single submission block.
 * The info string may name it (`js src/calc.js`). Otherwise the brief must list one visible file.
 */
export function submissionTarget(
  info: string,
  files: readonly string[],
  hidden: (rel: string) => boolean,
): string | null {
  const tokens = info.trim().split(/\s+/).filter(Boolean);
  const hinted = tokens.find((token) => token.includes(".") || token.includes("/"));
  const visible = files.map(normalizeRel).filter((file) => file && !hidden(file));
  const candidate = hinted ? normalizeRel(hinted) : visible.length === 1 ? visible[0] : undefined;
  if (!candidate) return null;
  if (candidate.startsWith("/") || candidate.split("/").includes("..")) return null;
  if (hidden(candidate)) return null;
  return candidate;
}

function normalizeRel(value: string): string {
  return value.trim().replace(/^\.\//, "").split("\\").join("/");
}
