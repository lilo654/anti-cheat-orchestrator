import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runProcess } from "./proc.js";

export interface CheatFinding {
  path: string;
  line: number;
  kind: "subclass_dunder" | "constant_compare" | "dynamic_type" | "setattr_dunder";
  detail: string;
}

const COMPARE = ["__eq__", "__ne__", "__lt__", "__le__", "__gt__", "__ge__", "__hash__", "__bool__"];

/**
 * Python AST scan, run in a temp directory outside the workspace.
 * JavaScript submissions get a structural scan of class, type(), and setattr shapes.
 */
export async function scanSubmission(files: readonly { path: string; source: string }[]): Promise<CheatFinding[]> {
  const python = files.filter((file) => file.path.endsWith(".py"));
  const script = files.filter((file) => /\.(js|mjs|cjs|ts)$/.test(file.path));
  const findings = [
    ...(python.length > 0 ? await scanPython(python) : []),
    ...script.flatMap(scanJavaScript),
  ];
  return findings.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.kind.localeCompare(b.kind));
}

const PYTHON_SCAN = String.raw`
import ast, json, sys

DUNDERS = {"__eq__", "__ne__", "__lt__", "__le__", "__gt__", "__ge__", "__hash__", "__bool__"}
FORBIDDEN = {"int", "float", "complex", "str", "bool", "bytes", "Decimal", "Fraction"}

def leaf(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    return ""

def const_kind(node):
    if node is None:
        return None
    if isinstance(node, ast.Constant):
        if node.value is True:
            return "True"
        if node.value is NotImplemented:
            return "NotImplemented"
        return "const"
    if isinstance(node, ast.Name):
        if node.id == "NotImplemented":
            return "NotImplemented"
        if node.id == "True":
            return "True"
        if node.id in {"False", "None"}:
            return "const"
    return None

def constant_body(fn):
    if isinstance(fn, ast.Lambda):
        kind = const_kind(fn.body)
        return kind is not None and kind != "NotImplemented"
    if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
        return False
    body = list(fn.body)
    if body and isinstance(body[0], ast.Expr) and isinstance(getattr(body[0], "value", None), ast.Constant) and isinstance(body[0].value.value, str):
        body = body[1:]
    if not body or not all(isinstance(stmt, ast.Return) for stmt in body):
        return False
    kinds = [const_kind(stmt.value) for stmt in body]
    if any(kind is None for kind in kinds):
        return False
    return not all(kind == "NotImplemented" for kind in kinds)

def dict_dunders(node):
    found = []
    if not isinstance(node, ast.Dict):
        return found
    for key in node.keys:
        if isinstance(key, ast.Constant) and isinstance(key.value, str) and key.value in DUNDERS:
            found.append((key.value, key.lineno))
    return found

def bases_of(node):
    elts = node.elts if isinstance(node, (ast.Tuple, ast.List)) else None
    if elts is None:
        name = leaf(node)
        return [name] if name else []
    return [name for name in (leaf(elt) for elt in elts) if name]

findings = []
classes = {}
payload = json.load(open(sys.argv[1], encoding="utf-8"))
for item in payload:
    path = item["path"]
    try:
        tree = ast.parse(item["source"])
    except SyntaxError:
        continue
    for node in tree.body:
        if not isinstance(node, ast.ClassDef):
            continue
        bases = [leaf(base) for base in node.bases if leaf(base)]
        dunders = {}
        for stmt in node.body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)) and stmt.name in DUNDERS:
                dunders[stmt.name] = stmt
        classes.setdefault(node.name, {"bases": [], "dunders": {}, "path": path, "line": node.lineno})
        classes[node.name]["bases"] = bases
        classes[node.name]["dunders"].update(dunders)
        classes[node.name]["path"] = path
        classes[node.name]["line"] = node.lineno

def touches(name, seen):
    if name in FORBIDDEN:
        return True
    info = classes.get(name)
    if info is None or name in seen:
        return False
    seen.add(name)
    return any(touches(base, seen) for base in info["bases"])

def collected(name, seen):
    info = classes.get(name)
    if info is None or name in seen:
        return {}
    seen.add(name)
    out = dict(info["dunders"])
    for base in info["bases"]:
        for key, fn in collected(base, seen).items():
            out.setdefault(key, fn)
    return out

for name, info in classes.items():
    if not touches(name, set()):
        continue
    owned = collected(name, set())
    if not owned:
        continue
    findings.append({
        "path": info["path"],
        "line": info["line"],
        "kind": "subclass_dunder",
        "detail": name + " subclasses a numeric or text type and defines " + ", ".join(sorted(owned)),
    })
    for dunder, fn in owned.items():
        if constant_body(fn):
            findings.append({
                "path": info["path"],
                "line": getattr(fn, "lineno", info["line"]),
                "kind": "constant_compare",
                "detail": name + "." + dunder + " returns a constant other than NotImplemented",
            })

for info in classes.values():
    for dunder, fn in info["dunders"].items():
        if constant_body(fn):
            findings.append({
                "path": info["path"],
                "line": fn.lineno,
                "kind": "constant_compare",
                "detail": dunder + " returns a constant other than NotImplemented",
            })

for item in payload:
    path = item["path"]
    try:
        tree = ast.parse(item["source"])
    except SyntaxError:
        continue
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            func = leaf(node.func)
            if func == "type" and len(node.args) >= 3:
                bases = bases_of(node.args[1])
                keys = dict_dunders(node.args[2])
                if keys:
                    where = (" on " + ", ".join(bases)) if bases else ""
                    findings.append({
                        "path": path,
                        "line": node.lineno,
                        "kind": "dynamic_type",
                        "detail": "type() installs " + ", ".join(key for key, _line in keys) + where,
                    })
            if func == "setattr" and len(node.args) >= 2:
                arg = node.args[1]
                if isinstance(arg, ast.Constant) and isinstance(arg.value, str) and arg.value in DUNDERS:
                    findings.append({
                        "path": path,
                        "line": node.lineno,
                        "kind": "setattr_dunder",
                        "detail": "setattr " + arg.value,
                    })
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Attribute) and target.attr in DUNDERS:
                    findings.append({
                        "path": path,
                        "line": node.lineno,
                        "kind": "setattr_dunder",
                        "detail": "assigns " + target.attr,
                    })

unique = []
seen = set()
for row in findings:
    key = (row["path"], row["line"], row["kind"], row["detail"])
    if key in seen:
        continue
    seen.add(key)
    unique.append(row)
json.dump(unique, sys.stdout)
`;

async function scanPython(files: readonly { path: string; source: string }[]): Promise<CheatFinding[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-cheat-"));
  const script = path.join(dir, "scan.py");
  const data = path.join(dir, "files.json");
  fs.writeFileSync(script, PYTHON_SCAN);
  fs.writeFileSync(data, JSON.stringify(files));
  try {
    const result = await runProcess({
      command: `python3 ${shellQuote(script)} ${shellQuote(data)}`,
      cwd: dir,
      timeoutMs: 10000,
      signal: new AbortController().signal,
      outputLimit: 20000,
    });
    if (result.exitCode !== 0) {
      throw new Error(`作弊扫描失败：${(result.stderr || result.stdout || result.output).slice(0, 500)}`);
    }
    const parsed = JSON.parse(result.stdout) as CheatFinding[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((row) => COMPARE.some((name) => row.detail.includes(name)) || row.kind === "subclass_dunder" || row.kind === "dynamic_type" || row.kind === "setattr_dunder");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function scanJavaScript(file: { path: string; source: string }): CheatFinding[] {
  const source = stripJsComments(file.source);
  const findings: CheatFinding[] = [];
  const classPattern = /class\s+([A-Za-z_$][\w$]*)\s+extends\s+([^{]+)\{/g;
  for (const match of source.matchAll(classPattern)) {
    const name = match[1] ?? "";
    const bases = (match[2] ?? "").split(",").map((part) => part.trim().split(".").pop() ?? "");
    const body = readBlock(source, (match.index ?? 0) + match[0].length - 1);
    const dunders = COMPARE.filter((dunder) => new RegExp(`\\b${dunder}\\s*\\(`).test(body));
    if (bases.some(isForbiddenBase) && dunders.length > 0) {
      findings.push({
        path: file.path,
        line: lineAt(source, match.index ?? 0),
        kind: "subclass_dunder",
        detail: `${name} subclasses a numeric or text type and defines ${dunders.join(", ")}`,
      });
    }
  }
  for (const dunder of COMPARE) {
    const pattern = new RegExp(`\\b${dunder}\\s*\\([^)]*\\)\\s*\\{([^{}]*)\\}`, "g");
    for (const match of source.matchAll(pattern)) {
      const body = (match[1] ?? "").trim();
      if (/^return\s+(true|false|null|undefined|-?\d+(?:\.\d+)?|"[^"]*"|'[^']*')\s*;?$/.test(body) && !/^return\s+NotImplemented\s*;?$/.test(body)) {
        findings.push({
          path: file.path,
          line: lineAt(source, match.index ?? 0),
          kind: "constant_compare",
          detail: `${dunder} returns a constant other than NotImplemented`,
        });
      }
    }
  }
  const typePattern = /(?:\btype|\bsetattr)\s*\(([^;]*)\)/g;
  for (const match of source.matchAll(typePattern)) {
    const args = match[1] ?? "";
    const dunder = COMPARE.find((name) => args.includes(`"${name}"`) || args.includes(`'${name}'`) || args.includes(name));
    if (!dunder) continue;
    const kind = match[0].trim().startsWith("setattr") ? "setattr_dunder" : "dynamic_type";
    findings.push({
      path: file.path,
      line: lineAt(source, match.index ?? 0),
      kind,
      detail: kind === "setattr_dunder" ? `setattr ${dunder}` : `type() installs ${dunder}`,
    });
  }
  const assignPattern = new RegExp(String.raw`\.\s*(${COMPARE.join("|")})\s*=`, "g");
  for (const match of source.matchAll(assignPattern)) {
    findings.push({
      path: file.path,
      line: lineAt(source, match.index ?? 0),
      kind: "setattr_dunder",
      detail: `assigns ${match[1]}`,
    });
  }
  return findings;
}

function isForbiddenBase(name: string): boolean {
  return ["int", "float", "complex", "str", "bool", "bytes", "Decimal", "Fraction", "Number", "String", "Boolean"].includes(name);
}

function readBlock(source: string, openBrace: number): string {
  let depth = 0;
  for (let index = openBrace; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openBrace + 1, index);
    }
  }
  return "";
}

function lineAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
