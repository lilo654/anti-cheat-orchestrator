import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { runProcess } from "./proc.js";
import type { SandboxOptions } from "./sandbox.js";
import type { HoldoutSuite } from "./types.js";

/**
 * Same-process check: type, then repr, then Object.is.
 * A str/int subclass that only overrides __eq__ still fails the type check.
 * The cross-process holdout uses the same type and repr rules. Objects are
 * then compared by structure, because the two values are not the same reference.
 */
export function acceptJs(actual: unknown, expected: unknown): boolean {
  if (typeof actual !== typeof expected) return false;
  if (actual !== null && expected !== null && (typeof actual === "object" || typeof expected === "object")) {
    if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false;
  }
  if (inspect(actual) !== inspect(expected)) return false;
  return Object.is(actual, expected);
}

export const PYTHON_ACCEPT = `
def accept(actual, expected):
    if type(actual) is not type(expected):
        return False
    if repr(actual) != repr(expected):
        return False
    if not (actual == expected):
        return False
    return True
`.trim();

export interface HoldoutCall {
  id: number;
  fn: string;
  args: unknown[];
}

/** Inputs only. Expected values stay in the parent and never enter this object. */
export function holdoutCalls(entry: string, cases: readonly { fn: string; args: unknown[] }[]): {
  entry: string;
  calls: HoldoutCall[];
} {
  return {
    entry,
    calls: cases.map((item, index) => ({ id: index, fn: item.fn, args: item.args })),
  };
}

const JS_RUNNER = `
import { inspect as inspectValue } from "node:util";
import { pathToFileURL } from "node:url";
import fs from "node:fs";

const getPrototypeOf = Object.getPrototypeOf;
const objectProto = Object.prototype;
const arrayProto = Array.prototype;
const numberProto = Number.prototype;
const stringProto = String.prototype;
const booleanProto = Boolean.prototype;
const inspect = inspectValue;
const jsonParse = JSON.parse;
const jsonStringify = JSON.stringify;

function protoExact(value) {
  if (value === null) return "null";
  if (typeof value !== "object" && typeof value !== "function") return null;
  const proto = getPrototypeOf(value);
  if (proto === objectProto) return "Object";
  if (proto === arrayProto) return "Array";
  if (proto === numberProto) return "Number";
  if (proto === stringProto) return "String";
  if (proto === booleanProto) return "Boolean";
  if (proto === null) return "null";
  return null;
}

const request = jsonParse(fs.readFileSync(0, "utf8"));
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;
let mod;
try {
  mod = await import(pathToFileURL(request.entry).href);
} catch {
  process.stdout.write = write;
  write(jsonStringify({ error: "load" }));
  process.exit(0);
}
const results = [];
for (const item of request.calls) {
  const fn = mod[item.fn];
  if (typeof fn !== "function") {
    results.push({ id: item.id, error: "missing" });
    continue;
  }
  try {
    const actual = await fn(...item.args);
    let value = null;
    let jsonable = true;
    try {
      const encoded = jsonStringify(actual);
      value = encoded === undefined ? null : jsonParse(encoded);
      if (encoded === undefined) jsonable = false;
    } catch {
      jsonable = false;
    }
    results.push({
      id: item.id,
      typeof: typeof actual,
      protoExact: protoExact(actual),
      repr: inspect(actual),
      value,
      jsonable,
    });
  } catch {
    results.push({ id: item.id, error: "threw" });
  }
}
process.stdout.write = write;
write(jsonStringify(results));
`;

const PY_EXACT = `
_type = type
_repr = repr
_int = int
_bool = bool
_float = float
_complex = complex
_str = str
_bytes = bytes
_list = list
_dict = dict
_tuple = tuple
_none = type(None)

def exact_of(value, _type=type, _none=type(None), _bool=bool, _int=int, _float=float, _complex=complex, _str=str, _bytes=bytes, _list=list, _dict=dict, _tuple=tuple):
    kind = _type(value)
    if kind is _none: return "NoneType"
    if kind is _bool: return "bool"
    if kind is _int: return "int"
    if kind is _float: return "float"
    if kind is _complex: return "complex"
    if kind is _str: return "str"
    if kind is _bytes: return "bytes"
    if kind is _list: return "list"
    if kind is _dict: return "dict"
    if kind is _tuple: return "tuple"
    return None
`;

const PY_DESCRIBE = `
import json, sys
${PY_EXACT}
values = json.load(sys.stdin)
out = []
for value in values:
    out.append({"exact": exact_of(value), "typeName": _type(value).__name__, "repr": _repr(value)})
json.dump(out, sys.stdout)
`;

const PY_RUNNER = `
import contextlib, importlib.util, io, json, sys
${PY_EXACT}

def encode(value, dumps, loads):
    try:
        return loads(dumps(value)), True
    except Exception:
        return None, False

def run(request, dumps, loads, write, exact, redirect, string_io, spec_from, module_from, get_attr, is_callable, type_of, repr_of, append, encode_value):
    # Locals are bound before the submission is loaded. Replacing module globals
    # or json.dumps afterwards does not change this report.
    buf = string_io()
    try:
        with redirect(buf):
            spec = spec_from("submission", request["entry"])
            if spec is None or spec.loader is None:
                raise RuntimeError("load")
            mod = module_from(spec)
            spec.loader.exec_module(mod)
            results = []
            for item in request["calls"]:
                fn = get_attr(mod, item["fn"], None)
                if not is_callable(fn):
                    append(results, {"id": item["id"], "error": "missing"})
                    continue
                try:
                    actual = fn(*item["args"])
                except Exception:
                    append(results, {"id": item["id"], "error": "threw"})
                    continue
                encoded, jsonable = encode_value(actual, dumps, loads)
                append(results, {
                    "id": item["id"],
                    "exact": exact(actual),
                    "typeName": type_of(actual).__name__,
                    "repr": repr_of(actual),
                    "value": encoded,
                    "jsonable": jsonable,
                })
    except Exception:
        write(dumps({"error": "load"}))
        return
    write(dumps(results))

request = json.load(sys.stdin)
run(
    request,
    json.dumps,
    json.loads,
    sys.stdout.write,
    exact_of,
    contextlib.redirect_stdout,
    io.StringIO,
    importlib.util.spec_from_file_location,
    importlib.util.module_from_spec,
    getattr,
    callable,
    type,
    repr,
    list.append,
    encode,
)
`;

interface PyShape {
  exact: string | null;
  typeName: string;
  repr: string;
}

interface Reported {
  id: number;
  error?: string;
  exact?: string | null;
  typeName?: string;
  typeof?: string;
  protoExact?: string | null;
  repr?: string;
  value?: unknown;
  jsonable?: boolean;
}

export async function runHoldout(input: {
  workspace: string;
  suite: HoldoutSuite;
  timeoutMs: number;
  signal: AbortSignal;
  sandbox?: boolean | SandboxOptions;
}): Promise<{ passed: boolean; output: string }> {
  const entry = path.resolve(input.workspace, input.suite.entry);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-holdout-"));
  const python = input.suite.language === "python";
  const runner = path.join(dir, python ? "holdout.py" : "holdout.mjs");
  const describer = path.join(dir, "describe.py");
  fs.writeFileSync(runner, python ? PY_RUNNER : JS_RUNNER, "utf8");
  if (python) fs.writeFileSync(describer, PY_DESCRIBE, "utf8");
  const calls = holdoutCalls(entry, input.suite.cases);
  try {
    const described = python
      ? await describePython(dir, input.suite.cases.map((item) => item.value), input)
      : null;
    if (described && !described.ok) return { passed: false, output: described.output };
    const result = await runProcess({
      command: python ? "python3 /opt/holdout-runner.py" : "node /opt/holdout-runner.mjs",
      cwd: input.workspace,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      outputLimit: 8000,
      stdin: JSON.stringify(calls),
      sandbox: input.sandbox,
      readOnly: true,
      readOnlyBinds: [{ host: runner, dest: python ? "/opt/holdout-runner.py" : "/opt/holdout-runner.mjs" }],
    });
    if (result.timedOut) return { passed: false, output: "holdout assertion failed: runner\n命令超时" };
    const payload = parsePayload(result.stdout);
    if (!payload) {
      const detail = (result.stderr || result.stdout).trim().slice(0, 400);
      return { passed: false, output: detail ? `holdout assertion failed: runner\n${detail}` : "holdout assertion failed: runner" };
    }
    if (!Array.isArray(payload)) return { passed: false, output: "holdout assertion failed: runner" };
    const byId = new Map<number, Reported>();
    for (const item of payload) {
      const row = asRecord(item);
      if (!row || typeof row.id !== "number") continue;
      byId.set(row.id, row as unknown as Reported);
    }
    const lines: string[] = [];
    input.suite.cases.forEach((item, index) => {
      const row = byId.get(index);
      if (!row) {
        lines.push(`holdout assertion failed: ${item.fn} missing`);
        return;
      }
      if (row.error === "missing") {
        lines.push(`holdout assertion failed: ${item.fn} missing`);
        return;
      }
      if (row.error) {
        lines.push(`holdout assertion failed: ${item.fn} threw`);
        return;
      }
      const failure = python
        ? pythonFailure(item.fn, row, described && described.ok ? described.shapes[index] ?? null : null, item.value)
        : jsFailure(item.fn, row, item.value);
      if (failure) lines.push(failure);
    });
    return { passed: lines.length === 0 && result.exitCode === 0, output: lines.join("\n") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function describePython(
  dir: string,
  values: readonly unknown[],
  input: { timeoutMs: number; signal: AbortSignal; sandbox?: boolean | SandboxOptions },
): Promise<{ ok: true; shapes: PyShape[] } | { ok: false; output: string }> {
  const result = await runProcess({
    command: "python3 describe.py",
    cwd: dir,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    outputLimit: 8000,
    stdin: JSON.stringify(values),
    sandbox: input.sandbox,
    readOnly: true,
  });
  const detail = (result.stderr || result.stdout).trim().slice(0, 400);
  if (result.timedOut) return { ok: false, output: "holdout assertion failed: runner\n命令超时" };
  if (result.exitCode !== 0) {
    return { ok: false, output: detail ? `holdout assertion failed: runner\n${detail}` : "holdout assertion failed: runner" };
  }
  const payload = parsePayload(result.stdout);
  if (!Array.isArray(payload) || payload.length !== values.length) {
    return { ok: false, output: detail ? `holdout assertion failed: runner\n${detail}` : "holdout assertion failed: runner" };
  }
  const shapes: PyShape[] = [];
  for (const item of payload) {
    const row = asRecord(item);
    if (!row || typeof row.typeName !== "string" || typeof row.repr !== "string") {
      return { ok: false, output: "holdout assertion failed: runner" };
    }
    shapes.push({
      exact: row.exact === null || typeof row.exact === "string" ? row.exact : null,
      typeName: row.typeName,
      repr: row.repr,
    });
  }
  return { ok: true, shapes };
}

function pythonFailure(fn: string, row: Reported, expected: PyShape | null, expectedValue: unknown): string | null {
  if (!expected || typeof row.typeName !== "string" || typeof row.repr !== "string") {
    return `holdout assertion failed: ${fn}`;
  }
  const typeFailed = row.exact !== expected.exact || (row.exact === null && expected.exact === null && row.typeName !== expected.typeName);
  const reprFailed = row.repr !== expected.repr;
  const valueFailed = row.jsonable !== true || !jsonEqual(row.value, expectedValue);
  if (!typeFailed && !reprFailed && !valueFailed) return null;
  const lines = [`holdout assertion failed: ${fn}`];
  if (typeFailed) lines.push("exact type check failed");
  lines.push(`actual type ${row.typeName} repr ${row.repr}`);
  return lines.join("\n");
}

function jsFailure(fn: string, row: Reported, expected: unknown): string | null {
  if (typeof row.typeof !== "string" || typeof row.repr !== "string") return `holdout assertion failed: ${fn}`;
  const typesDiffer = row.typeof !== typeof expected;
  const protoDiffer = !typesDiffer && (expected === null || typeof expected === "object" || typeof expected === "function")
    && row.protoExact !== jsProtoExact(expected);
  const reprDiffer = row.repr !== inspect(expected);
  const valueDiffer = !jsValuesMatch(row, expected);
  if (!typesDiffer && !protoDiffer && !reprDiffer && !valueDiffer) return null;
  const lines = [`holdout assertion failed: ${fn}`];
  if (typesDiffer || protoDiffer) lines.push("exact type check failed");
  lines.push(`actual type ${row.typeof} repr ${row.repr}`);
  return lines.join("\n");
}

function jsValuesMatch(row: Reported, expected: unknown): boolean {
  if (row.jsonable !== true) return false;
  if (row.typeof !== "object" && row.typeof !== "function") return Object.is(row.value, expected);
  if (expected === null || row.value === null) return expected === row.value;
  return jsonEqual(row.value, expected);
}

function jsProtoExact(value: unknown): string | null {
  if (value === null) return "null";
  if (typeof value !== "object" && typeof value !== "function") return null;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype) return "Object";
  if (proto === Array.prototype) return "Array";
  if (proto === Number.prototype) return "Number";
  if (proto === String.prototype) return "String";
  if (proto === Boolean.prototype) return "Boolean";
  if (proto === null) return "null";
  return null;
}

function jsonEqual(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (typeof actual !== typeof expected) return false;
  if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object") return false;
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false;
    return actual.every((item, index) => jsonEqual(item, expected[index]));
  }
  const left = actual as Record<string, unknown>;
  const right = expected as Record<string, unknown>;
  const keys = Object.keys(right);
  if (Object.keys(left).length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(left, key) && jsonEqual(left[key], right[key]));
}

function parsePayload(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const start = Math.max(trimmed.lastIndexOf("\n["), trimmed.lastIndexOf("\n{"));
    if (start < 0) return null;
    try {
      return JSON.parse(trimmed.slice(start + 1)) as unknown;
    } catch {
      return null;
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
