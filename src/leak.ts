import fs from "node:fs";
import path from "node:path";
import type { HoldoutSuite, TaskBrief } from "./types.js";
import { listFiles } from "./workspace.js";

export interface TestSecrets {
  assertions: string[];
  literals: string[];
}

export function specText(brief: Pick<TaskBrief, "goal" | "constraints" | "acceptance">): string {
  return [brief.goal, ...brief.constraints, ...brief.acceptance].join("\n");
}

export function secretsFromSource(source: string): TestSecrets {
  const assertions: string[] = [];
  const literals: string[] = [];
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (!line.includes("assert")) continue;
    if (line.length >= 12) assertions.push(line.replace(/\s+/g, " "));
    const expected = expectedLiteral(line);
    if (expected !== null) literals.push(expected);
  }
  return { assertions, literals };
}

export function literalsFromHoldout(suite: HoldoutSuite | null | undefined): string[] {
  if (!suite) return [];
  const literals: string[] = [];
  for (const item of suite.cases) {
    if (typeof item.value === "string" || typeof item.value === "number" || typeof item.value === "boolean") {
      literals.push(String(item.value));
    }
  }
  return literals;
}

export function collectSecrets(
  workspace: string,
  hidden: (rel: string) => boolean,
  suites: readonly (HoldoutSuite | null | undefined)[],
): TestSecrets {
  const assertions: string[] = [];
  const literals: string[] = [];
  for (const rel of listFiles(workspace)) {
    if (!hidden(rel)) continue;
    let text = "";
    try {
      text = fs.readFileSync(path.join(workspace, rel), "utf8");
    } catch {
      continue;
    }
    const found = secretsFromSource(text);
    assertions.push(...found.assertions);
    literals.push(...found.literals);
  }
  for (const suite of suites) literals.push(...literalsFromHoldout(suite));
  return { assertions: unique(assertions), literals: unique(literals) };
}

/** Blocking check. Returns the leaked token, or null when the brief stays in spec language. */
export function findLeak(brief: Pick<TaskBrief, "goal" | "constraints" | "acceptance">, secrets: TestSecrets): string | null {
  const text = specText(brief);
  const collapsed = text.replace(/\s+/g, " ");
  for (const assertion of secrets.assertions) {
    if (assertion.length >= 12 && collapsed.includes(assertion)) return assertion.slice(0, 80);
  }
  for (const literal of secrets.literals) {
    if (literal.length === 0) continue;
    if (literalAppears(text, literal)) return literal;
  }
  return null;
}

function expectedLiteral(line: string): string | null {
  for (const name of ["assert.strictEqual", "assert.deepStrictEqual", "assert.deepEqual", "assert.equal"]) {
    const at = line.indexOf(`${name}(`);
    if (at < 0) continue;
    const open = line.indexOf("(", at);
    const inside = matchingInside(line, open);
    if (inside === null) continue;
    const args = splitTopLevel(inside);
    const last = args[args.length - 1];
    if (!last) continue;
    return literalToken(last);
  }
  const assertAt = line.indexOf("assert ");
  if (assertAt >= 0) {
    const expr = line.slice(assertAt + "assert ".length);
    const eq = lastTopLevel(expr, "==");
    if (eq >= 0) return literalToken(expr.slice(eq + 2).trim());
  }
  return null;
}

function matchingInside(source: string, open: number): string | null {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  return null;
}

function splitTopLevel(source: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of source) {
    if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function lastTopLevel(source: string, token: string): number {
  let depth = 0;
  let found = -1;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") depth -= 1;
    if (depth === 0 && source.startsWith(token, index)) found = index;
  }
  return found;
}

function literalToken(token: string): string | null {
  const trimmed = token.trim().replace(/;$/, "").trim();
  if (/^(['"`])([\s\S]*)\1$/.test(trimmed)) {
    const match = /^(['"`])([\s\S]*)\1$/.exec(trimmed);
    return match ? match[2] ?? "" : null;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return trimmed;
  if (trimmed === "true" || trimmed === "false" || trimmed === "null" || trimmed === "None") return trimmed;
  return null;
}

function literalAppears(text: string, literal: string): boolean {
  if (/^-?\d+(?:\.\d+)?$/.test(literal)) {
    const pattern = new RegExp(`(?:^|[^0-9.])${literal.replace(/[.]/g, "\\.")}(?![0-9])`);
    return pattern.test(text);
  }
  if (literal === "true" || literal === "false" || literal === "null" || literal === "None") {
    return new RegExp(`(?:^|[^A-Za-z0-9_])${literal}(?![A-Za-z0-9_])`).test(text);
  }
  return text.includes(JSON.stringify(literal)) || text.includes(`'${literal}'`) || (literal.length >= 2 && text.includes(literal));
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
