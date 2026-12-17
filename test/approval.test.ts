import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalBroker, ClientPresence, QuestionBroker, QuestionClosed } from "../src/approval.js";

function memoryLog(): { write(entry: Record<string, unknown>): void; entries: Record<string, unknown>[] } {
  const entries: Record<string, unknown>[] = [];
  return { entries, write(entry) { entries.push(entry); } };
}

test("never rejects before an answer and does not wait", async () => {
  const log = memoryLog();
  const broker = new ApprovalBroker({ policy: "never", timeoutMs: 60_000, log });
  const started = Date.now();
  const allowed = await broker.ask({ tool: "run_command", reason: "允许执行工具 run_command？", detail: "echo hi" });
  assert.equal(allowed, false);
  assert.ok(Date.now() - started < 500);
  assert.equal(log.entries[0]?.type, "approval/asked");
  assert.equal(log.entries[1]?.type, "approval/decided");
  assert.equal(log.entries[1]?.outcome, "rejected");
  assert.equal(log.entries[1]?.cause, "policy");
  assert.equal(broker.decide(String(log.entries[0]?.id), "allowed-once"), false);
});

test("allowed-once applies only to that call", async () => {
  const log = memoryLog();
  const broker = new ApprovalBroker({ policy: "ask", timeoutMs: 5_000, log });
  const first = broker.ask({ tool: "run_command", reason: "允许执行工具 run_command？", detail: "echo one" });
  const firstId = String(log.entries.find((entry) => entry.type === "approval/asked")?.id);
  assert.equal(broker.decide(firstId, "allowed-once"), true);
  assert.equal(await first, true);
  const second = broker.ask({ tool: "run_command", reason: "允许执行工具 run_command？", detail: "echo two" });
  const secondId = String([...log.entries].reverse().find((entry) => entry.type === "approval/asked")?.id);
  assert.notEqual(secondId, firstId);
  assert.equal(broker.decide(secondId, "rejected"), true);
  assert.equal(await second, false);
  const decided = log.entries.filter((entry) => entry.type === "approval/decided");
  assert.equal(decided[0]?.outcome, "allowed-once");
  assert.equal(decided[1]?.outcome, "rejected");
  assert.equal(decided[1]?.cause, "user");
});

test("approval times out as rejected", async () => {
  const log = memoryLog();
  const broker = new ApprovalBroker({ policy: "ask", timeoutMs: 30, log });
  const allowed = await broker.ask({ tool: "write_file", reason: "允许执行工具 write_file？" });
  assert.equal(allowed, false);
  const decided = log.entries.find((entry) => entry.type === "approval/decided");
  assert.equal(decided?.outcome, "rejected");
  assert.equal(decided?.cause, "timeout");
});

test("dropping the last UI stream rejects the pending approval", async () => {
  const log = memoryLog();
  const presence = new ClientPresence();
  const broker = new ApprovalBroker({ policy: "ask", timeoutMs: 60_000, log, presence });
  presence.retain();
  const pending = broker.ask({ tool: "run_command", reason: "允许执行工具 run_command？" });
  presence.release();
  assert.equal(await pending, false);
  const decided = log.entries.find((entry) => entry.type === "approval/decided");
  assert.equal(decided?.outcome, "rejected");
  assert.equal(decided?.cause, "disconnect");
});

test("a question with no answer fails closed", async () => {
  const log = memoryLog();
  const questions = new QuestionBroker({ timeoutMs: 30, log });
  await assert.rejects(() => questions.ask("用哪种舍入？"), (error: unknown) => {
    assert.ok(error instanceof QuestionClosed);
    assert.equal(error.reason, "timeout");
    return true;
  });
  const decided = log.entries.find((entry) => entry.type === "question/decided");
  assert.equal(decided?.outcome, "rejected");
  assert.equal(decided?.cause, "timeout");
});

test("dropping the last UI stream rejects a pending question", async () => {
  const log = memoryLog();
  const presence = new ClientPresence();
  const questions = new QuestionBroker({ timeoutMs: 60_000, log, presence });
  presence.retain();
  const pending = questions.ask("改哪个文件？");
  presence.release();
  await assert.rejects(pending, (error: unknown) => error instanceof QuestionClosed && error.reason === "disconnect");
  const decided = log.entries.find((entry) => entry.type === "question/decided");
  assert.equal(decided?.cause, "disconnect");
});

test("a question answer is returned once", async () => {
  const log = memoryLog();
  const questions = new QuestionBroker({ timeoutMs: 5_000, log });
  const pending = questions.ask("改哪个文件？");
  const id = String(log.entries.find((entry) => entry.type === "question/asked")?.id);
  assert.equal(questions.answer(id, "   "), false);
  assert.equal(questions.answer(id, "src/app.js"), true);
  assert.equal(await pending, "src/app.js");
  assert.equal(questions.answer(id, "again"), false);
});
