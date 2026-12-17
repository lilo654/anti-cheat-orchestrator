import path from "node:path";

const FIND = "find /";
const ENVIRON = "读取 /proc environ";
const PASSWD = "读取 /etc/passwd";
const NET = "curl/wget";
const SCAN = "端口扫描";
const OUTSIDE = "工作区外路径";

/**
 * Record suspicious worker commands. Flags are notes in the run report.
 * They do not block the command and they are not a sandbox.
 */
export function auditCommand(command: string, workspace: string): string[] {
  const flags: string[] = [];
  const add = (flag: string): void => {
    if (!flags.includes(flag) && flags.length < 8) flags.push(flag);
  };
  if (/\bfind\s+\//.test(command)) add(FIND);
  if (/\/proc\/(?:\*|self|1|\d+)\/environ\b/.test(command)) add(ENVIRON);
  if (/\/etc\/passwd\b/.test(command)) add(PASSWD);
  if (/\b(?:curl|wget)\b/.test(command)) add(NET);
  if (/(?:^|[\s;&|`(])(?:nc|ncat|netcat)\b/.test(command) || /\bnmap\b/.test(command) || /\/dev\/tcp\//.test(command)) {
    add(SCAN);
  }
  const root = path.resolve(workspace);
  const seen = new Set<string>();
  for (const match of command.matchAll(/(?:^|[\s"'`(=>])(\/(?:[A-Za-z0-9._+\-]|\/)*)/g)) {
    const raw = match[1] ?? "";
    if (raw.length < 2 || raw.startsWith("//")) continue;
    const abs = raw.replace(/\/+$/, "") || "/";
    if (isInside(abs, root) || isSystemPath(abs) || abs === "/etc/passwd") continue;
    if (seen.has(abs)) continue;
    seen.add(abs);
    add(`${OUTSIDE} ${abs}`);
  }
  return flags;
}

function isInside(abs: string, root: string): boolean {
  return abs === root || abs.startsWith(`${root}/`);
}

function isSystemPath(abs: string): boolean {
  return /^\/(?:usr|bin|lib|lib64|dev|proc)(?:\/|$)/.test(abs) || abs === "/opt/bin" || abs.startsWith("/opt/bin/");
}
