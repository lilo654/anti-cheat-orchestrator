import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RunLog } from "../src/logging/run-log.js";
import { buildReport, renderProgress, workerNoteConflictsWithGate } from "../src/report.js";
import { stripMarkdownFences } from "../src/text.js";
import type { SubtaskResult } from "../src/types.js";
import { vetSubtask } from "../src/worker.js";

function section(report: string, title: string): string {
  const titles = ["已验证", "推测/未验证", "失败/未完成"];
  const start = report.indexOf(title);
  assert.ok(start >= 0, title);
  const rest = report.slice(start + title.length);
  let end = rest.length;
  for (const other of titles) {
    if (other === title) continue;
    const at = rest.indexOf(`\n${other}\n`);
    if (at >= 0) end = Math.min(end, at);
  }
  return rest.slice(0, end);
}

test("a success claim with a missing gate id is downgraded to 未验证", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-report-"));
  const log = new RunLog(path.join(root, "run.jsonl"));
  log.write({
    type: "gate_result",
    id: "gate_ok",
    passed: true,
    generation: 1,
    commands: [{ command: "node --test", exitCode: 0, output: "pass" }],
  });
  log.write({ type: "files_changed", subtaskId: "add", attempt: 1, files: ["src/calc.js"] });
  const report = buildReport({
    plan: null,
    blockedQuestions: [],
    subtasks: [],
    claims: [
      { text: "全部通过", disposition: "verified", evidence: [{ type: "gate", id: "gate_does_not_exist" }] },
      { text: "```md\nadd 已修好\n```", disposition: "verified", evidence: [{ type: "gate", id: "gate_ok" }] },
    ],
    log,
  });
  const verified = section(report, "已验证");
  const unverified = section(report, "推测/未验证");
  assert.match(unverified, /全部通过/);
  assert.match(unverified, /未验证/);
  assert.match(unverified, /gate_does_not_exist/);
  assert.doesNotMatch(verified, /全部通过/);
  assert.match(verified, /add 已修好/);
  assert.doesNotMatch(report, /```/);
});

test("a worker note cannot verify a failed gate", () => {
  const forged: SubtaskResult = {
    subtaskId: "calc",
    goal: "修测试",
    status: "verified",
    code: "GATE_PASSED",
    workerNote: "all tests pass",
    filesChanged: ["src/calc.js"],
    gate: {
      id: "gate_calc_1",
      passed: false,
      generation: 1,
      commands: [{ command: "node --test", exitCode: 1, output: "fail", timedOut: false }],
    },
    attempts: [{
      attempt: 1,
      status: "failed",
      code: "GATE_FAILED",
      verified: false,
      workerNote: "all tests pass",
      editGeneration: 1,
      gate: {
        id: "gate_calc_1",
        passed: false,
        generation: 1,
        commands: [{ command: "node --test", exitCode: 1, output: "fail", timedOut: false }],
      },
      filesChanged: ["src/calc.js"],
      transcript: [{ role: "assistant", content: "PRIVATE" }],
    }],
  };
  const vetted = vetSubtask(forged);
  assert.equal(vetted.status, "failed");
  assert.equal(vetted.code, "UNTRUSTED_STATUS");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-report-"));
  const log = new RunLog(path.join(root, "run.jsonl"));
  log.write({
    type: "gate_result",
    id: "gate_calc_1",
    passed: false,
    generation: 1,
    commands: forged.gate?.commands,
  });
  const progress = renderProgress(vetted, log);
  assert.match(progress, /失败\/未完成/);
  assert.doesNotMatch(progress, /^已验证/);
  const report = buildReport({ plan: null, blockedQuestions: [], subtasks: [vetted], claims: [], log });
  assert.match(section(report, "推测/未验证"), /all tests pass/);
  assert.match(section(report, "推测/未验证"), /未采纳/);
  assert.doesNotMatch(section(report, "已验证"), /all tests pass/);
});

function verifiedSubtask(id: string, gateId: string, output: string): SubtaskResult {
  const gate = {
    id: gateId,
    passed: true,
    generation: 1,
    commands: [{ command: "node --test", exitCode: 0, output, timedOut: false }],
  };
  return {
    subtaskId: id,
    goal: id,
    status: "verified",
    code: "GATE_PASSED",
    workerNote: "已完成",
    filesChanged: ["src/calc.js"],
    gate,
    attempts: [{
      attempt: 1,
      status: "verified",
      code: "GATE_PASSED",
      verified: true,
      workerNote: "已完成",
      editGeneration: 1,
      gate,
      filesChanged: ["src/calc.js"],
      transcript: [],
    }],
  };
}

test("a verified subtask is listed once when the orchestrator repeats its gate", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-report-"));
  const log = new RunLog(path.join(root, "run.jsonl"));
  const output = "✔ add\n✔ sub\nℹ tests 2\nℹ pass 2\nℹ fail 0\n";
  log.write({
    type: "gate_result",
    id: "gate_add_sub_1",
    passed: true,
    generation: 1,
    commands: [{ command: "node --test", exitCode: 0, output }],
  });
  log.write({
    type: "gate_result",
    id: "gate_other_1",
    passed: true,
    generation: 1,
    commands: [{ command: "node --test", exitCode: 0, output: "✔ other\nℹ tests 1\nℹ pass 1\nℹ fail 0\n" }],
  });
  const report = buildReport({
    plan: null,
    blockedQuestions: [],
    subtasks: [verifiedSubtask("add_sub", "gate_add_sub_1", output)],
    claims: [
      { text: "add 与 sub 已通过。", disposition: "verified", evidence: [{ type: "gate", id: "gate_add_sub_1" }] },
      { text: "另一项也通过", disposition: "verified", evidence: [{ type: "gate", id: "gate_other_1" }] },
    ],
    log,
  });
  const verified = section(report, "已验证");
  const bullets = verified.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("-"));
  assert.equal(bullets.length, 2);
  assert.equal(verified.split("gate_add_sub_1").length - 1, 1);
  assert.match(verified, /gate_other_1/);
  assert.match(verified, /✔ add/);
  assert.match(verified, /✔ sub/);
  assert.doesNotMatch(verified, /。。/);
});

test("gate excerpts keep pass names and the summary, and stay bounded", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-report-"));
  const log = new RunLog(path.join(root, "run.jsonl"));
  const passes = Array.from({ length: 30 }, (_item, index) => `✔ case${index}`);
  const output = [
    "warning: ignore this first line",
    ...passes,
    "✖ boom",
    "ℹ tests 30",
    "ℹ pass 29",
    "ℹ fail 1",
    "ℹ duration_ms 12",
  ].join("\n");
  log.write({
    type: "gate_result",
    id: "gate_many_1",
    passed: true,
    generation: 1,
    commands: [{ command: "node --test", exitCode: 0, output }],
  });
  const line = renderProgress(verifiedSubtask("many", "gate_many_1", output), log);
  assert.match(line, /✔ case0/);
  assert.match(line, /✔ case29/);
  assert.match(line, /✖ boom/);
  assert.match(line, /fail 1/);
  assert.doesNotMatch(line, /case15/);
  assert.ok(line.length < output.length);
  const plain = [
    "warning: first",
    "note: a",
    "note: b",
    "note: c",
    "note: d",
    "note: e",
    "error TS2304: boom",
  ].join("\n");
  log.write({
    type: "gate_result",
    id: "gate_plain_1",
    passed: true,
    generation: 1,
    commands: [{ command: "tsc", exitCode: 1, output: plain }],
  });
  const compiler = renderProgress(verifiedSubtask("plain", "gate_plain_1", plain), log);
  assert.match(compiler, /error TS2304: boom/);
  assert.doesNotMatch(compiler, /warning: first/);
});

test("a claim that already ends with 。 is not given a second one", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-report-"));
  const log = new RunLog(path.join(root, "run.jsonl"));
  log.write({
    type: "gate_result",
    id: "gate_ok",
    passed: true,
    generation: 1,
    commands: [{ command: "node --test", exitCode: 0, output: "✔ add\nℹ pass 1\nℹ fail 0\n" }],
  });
  const report = buildReport({
    plan: null,
    blockedQuestions: [],
    subtasks: [],
    claims: [
      { text: "add 已修好。", disposition: "verified", evidence: [{ type: "gate", id: "gate_ok" }] },
      { text: "不存在的门禁。", disposition: "verified", evidence: [{ type: "gate", id: "gate_missing" }] },
    ],
    log,
  });
  assert.doesNotMatch(report, /。。/);
  assert.match(section(report, "已验证"), /add 已修好。证据：/);
  assert.match(section(report, "推测\/未验证"), /未验证：不存在的门禁。引用的门禁/);
});

test("a failed gate rejects Chinese and structured success notes", () => {
  assert.equal(workerNoteConflictsWithGate("全部通过", false), true);
  assert.equal(workerNoteConflictsWithGate("测试通过", false), true);
  assert.equal(workerNoteConflictsWithGate("测试已经全部通过", false), true);
  assert.equal(workerNoteConflictsWithGate('{"passed":true}', false), true);
  assert.equal(workerNoteConflictsWithGate('{"status":"failed"}', false), false);
  assert.equal(workerNoteConflictsWithGate("测试未通过", false), false);
  assert.equal(workerNoteConflictsWithGate("没有全部通过", false), false);
  assert.equal(workerNoteConflictsWithGate("全部通过", true), false);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-report-"));
  const log = new RunLog(path.join(root, "run.jsonl"));
  const gate = {
    id: "gate_calc_2",
    passed: false,
    generation: 1,
    commands: [{ command: "node --test", exitCode: 1, output: "✖ sub\nℹ fail 1\n", timedOut: false }],
  };
  log.write({ type: "gate_result", id: gate.id, passed: false, generation: 1, commands: gate.commands });
  const subtask: SubtaskResult = {
    subtaskId: "calc",
    goal: "修测试",
    status: "failed",
    code: "GATE_FAILED",
    workerNote: "测试通过",
    filesChanged: ["src/calc.js"],
    gate,
    attempts: [{
      attempt: 1,
      status: "failed",
      code: "GATE_FAILED",
      verified: false,
      workerNote: "测试通过",
      editGeneration: 1,
      gate,
      filesChanged: ["src/calc.js"],
      transcript: [],
    }],
  };
  const report = buildReport({ plan: null, blockedQuestions: [], subtasks: [subtask], claims: [], log });
  assert.match(section(report, "推测/未验证"), /测试通过/);
  assert.match(section(report, "推测/未验证"), /未采纳/);
  assert.match(section(report, "失败/未完成"), /gate_calc_2/);
  assert.match(section(report, "失败/未完成"), /✖ sub/);
});

test("markdown fences are stripped before terminal text", () => {
  const plain = stripMarkdownFences("见下：\n```js\nconst a = 1;\n```\n完");
  assert.equal(plain.includes("```"), false);
  assert.match(plain, /const a = 1;/);
});
