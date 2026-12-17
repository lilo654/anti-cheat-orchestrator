import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { authorizeTool } from "../src/permissions.js";
import { executeWorkerTool, resolveInside } from "../src/tools.js";

test("file tools stay inside the workspace and apply_edit requires a unique match", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-tools-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "calc.js"), "return a - b;\nreturn a - b;\n");
  const outside = path.join(root, "..", "outside.txt");
  assert.throws(() => resolveInside(root, outside));
  const denied = await executeWorkerTool({
    name: "write_file",
    args: { path: "../outside.txt", content: "no" },
    workspace: root,
    policy: { write_file: "auto" },
    mode: "auto",
    interactive: false,
    signal: new AbortController().signal,
    commandTimeoutMs: 5000,
  });
  assert.equal(denied.ok, false);
  const ambiguous = await executeWorkerTool({
    name: "apply_edit",
    args: { path: "src/calc.js", old_string: "return a - b;\n", new_string: "return a + b;\n" },
    workspace: root,
    policy: { apply_edit: "auto" },
    mode: "auto",
    interactive: false,
    signal: new AbortController().signal,
    commandTimeoutMs: 5000,
  });
  assert.equal(ambiguous.ok, false);
  fs.writeFileSync(path.join(root, "src", "calc.js"), "return a - b;\n");
  const edited = await executeWorkerTool({
    name: "apply_edit",
    args: { path: "src/calc.js", old_string: "return a - b;", new_string: "return a + b;" },
    workspace: root,
    policy: { apply_edit: "auto" },
    mode: "auto",
    interactive: false,
    signal: new AbortController().signal,
    commandTimeoutMs: 5000,
  });
  assert.equal(edited.ok, true);
  assert.match(fs.readFileSync(path.join(root, "src", "calc.js"), "utf8"), /a \+ b/);
  const listed = await executeWorkerTool({
    name: "search",
    args: { query: "a + b" },
    workspace: root,
    policy: { search: "auto" },
    mode: "auto",
    interactive: false,
    signal: new AbortController().signal,
    commandTimeoutMs: 5000,
  });
  assert.match(listed.output, /src\/calc\.js:1:/);
});

test("ask permissions do not prompt when the run is non-interactive", async () => {
  const decision = await authorizeTool({
    tool: "run_command",
    policy: { run_command: "ask" },
    mode: "ask",
    interactive: false,
  });
  assert.equal(decision.allowed, false);
  const automatic = await authorizeTool({
    tool: "run_command",
    policy: { run_command: "ask" },
    mode: "auto",
    interactive: false,
  });
  assert.equal(automatic.allowed, true);
});

test("run_command uses the workspace cwd", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-cmd-"));
  const result = await executeWorkerTool({
    name: "run_command",
    args: { command: "pwd" },
    workspace: root,
    policy: {},
    mode: "auto",
    interactive: false,
    signal: new AbortController().signal,
    commandTimeoutMs: 5000,
  });
  assert.equal(result.ok, true);
  assert.match(result.output, new RegExp(root));
});
