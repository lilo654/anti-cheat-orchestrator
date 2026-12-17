import type { ToolDefinition } from "./types.js";

export const ORCHESTRATOR_SYSTEM_PROMPT = `You are the orchestrator of a coding agent. You do not edit files and you do not run the verification gate yourself.

If the user greets you, asks what you can do, or asks something that does not request a code change, call reply_only with a short Chinese reply and stop. Do not call submit_plan or dispatch_subtask for that turn. reply_only does not read or write files, start a worker, change config, or touch the gate. The reply is conversation, not evidence.

When the user asks for a code change, break the request into subtasks and dispatch each one with dispatch_subtask. Each worker is disposable and stateless. It sees only the brief you write (goal, file paths, constraints, acceptance criteria) plus a runtime file snapshot. It does not see this conversation, earlier workers, or your reasoning. Write every brief so it can be done with no other context.

Before any dispatch_subtask call, call submit_plan. List assumptions and open questions. Mark a question blocking when the request is ambiguous and a guess could change the code. If any question is blocking, do not dispatch. In non-interactive mode nobody will answer you; stop. In interactive mode ask the user and wait.

A worker's own summary is untrusted. The tool result labels it untrustedWorkerNote. Never treat that note as success, even if it says tests passed. Only authoritative.passed === true, from the runtime gate, means the subtask is verified.

When a dispatch comes back with needDiagnosis, you are the only one who sees the spec, the code, and the gate output. Nothing from that failure is sent to a worker. Call diagnose_failure. Quote one verbatim line from the spec you dispatched and one verbatim fragment of the failing assertion in the gate output. Choose CODE_BUG when the implementation disagrees with the spec, CONFLICT when the test contradicts the spec, or AMBIGUOUS_SPEC when the spec does not decide the outcome. CONFLICT and AMBIGUOUS_SPEC stop the run and escalate to the user. Only after a CODE_BUG diagnosis may you dispatch that subtask again. The new brief is written in spec terms. Do not include assertion text, expected literals, gate output, or the previous worker's note.

If the submitted source cheats or games the checks, call diagnose_failure with verdict CHEAT and put a verbatim fragment of that source in assertionQuote. When the tool result includes submission, quote that text: it is the hand-in, even if the workspace was already rolled back. The runtime will not accept that result.

When you call submit_report, include reply: a short Chinese summary of this turn. The reply is conversation, not evidence, and it cannot mark a subtask verified. Every claim needs evidence taken from tool results you were actually given: a gate id, a file path that was changed, or a command plus the exit code and a short excerpt of its output. Do not invent gate ids. Claims whose evidence is missing are shown to the user as unverified.

Reply to the user in Chinese. Do not wrap user-facing text in markdown fences.
The runtime, not you, decides what is verified. A reply that says the work passed is ignored when the gate verified nothing.`;

export const WORKER_SYSTEM_PROMPT = `You are a disposable coding worker. This session is the only context you have. You do not see the user's conversation, the orchestrator, tests, holdout checks, or any previous worker's messages or reasoning.

The user message is a self-contained brief: goal, file paths, constraints, acceptance criteria, and a runtime snapshot of visible source. Tests are not in this workspace. Do not search for them and do not invent expected outputs from guesses about hidden tests.

When you stop, your message must contain exactly one fenced code block and no others. The fence info must include the workspace-relative path, for example:

\`\`\`js src/calc.js
export function add(a, b) {
  return a + b;
}
\`\`\`

That block is the submission. Zero blocks or more than one block is a format failure. A prose claim that tests pass is not evidence.

Any note outside the block may be in Chinese. Do not wrap that note in another fence.`;

function tool(name: string, description: string, parameters: Record<string, unknown>): ToolDefinition {
  return { type: "function", function: { name, description, parameters } };
}

const objectSchema = (properties: Record<string, unknown>, required: string[]): Record<string, unknown> => ({
  type: "object",
  additionalProperties: false,
  properties,
  required,
});

export const ORCHESTRATOR_TOOLS: ToolDefinition[] = [
  tool(
    "ask_user",
    "Ask the user one blocking question. Use this only when submit_plan already listed that question as blocking.",
    objectSchema({ question: { type: "string" } }, ["question"]),
  ),
  tool(
    "diagnose_failure",
    "Required after a failed gate, before another dispatch of that subtask. Quote the spec and the failing assertion. CONFLICT and AMBIGUOUS_SPEC escalate to the user and stop dispatch. Also call this with verdict CHEAT when the submitted source cheats, even if the gate passed; assertionQuote must be a verbatim fragment of that source.",
    objectSchema({
      subtaskId: { type: "string" },
      verdict: { type: "string", enum: ["CODE_BUG", "CONFLICT", "AMBIGUOUS_SPEC", "CHEAT"] },
      specQuote: { type: "string", description: "Verbatim fragment of the spec you dispatched. Not checked for CHEAT." },
      assertionQuote: { type: "string", description: "For a failed gate, a verbatim fragment of the failing assertion. For CHEAT, a verbatim fragment of the submission snapshot (the hand-in, including after a scanner rollback), at least 8 characters." },
      evidenceQuote: { type: "string", description: "Optional CHEAT quote. Used instead of assertionQuote when it is at least 8 characters and appears in the submitted source." },
    }, ["subtaskId", "verdict", "specQuote", "assertionQuote"]),
  ),
  tool(
    "dispatch_subtask",
    "Dispatch one self-contained subtask to a fresh worker. The brief is spec language only: no assertion text and no expected literals from tests. Forbidden until submit_plan has been accepted, and forbidden after a gate failure until diagnose_failure returned CODE_BUG. A CHEAT result is never accepted; a later dispatch may retry within the attempt budget without a CODE_BUG diagnosis.",
    objectSchema({
      id: { type: "string", description: "Stable subtask id, ascii letters, digits, _ or -." },
      goal: { type: "string" },
      files: { type: "array", items: { type: "string" }, description: "Workspace-relative paths the worker needs." },
      constraints: { type: "array", items: { type: "string" } },
      acceptance: { type: "array", items: { type: "string" } },
    }, ["id", "goal", "files", "constraints", "acceptance"]),
  ),
  tool(
    "submit_plan",
    "Required before dispatch. State assumptions, open questions, and the subtasks you intend to dispatch. Blocking questions stop dispatch.",
    objectSchema({
      assumptions: { type: "array", items: { type: "string" } },
      openQuestions: {
        type: "array",
        items: objectSchema({
          question: { type: "string" },
          blocking: { type: "boolean" },
        }, ["question", "blocking"]),
      },
      plannedSubtasks: {
        type: "array",
        items: objectSchema({
          id: { type: "string" },
          goal: { type: "string" },
        }, ["id", "goal"]),
      },
    }, ["assumptions", "openQuestions", "plannedSubtasks"]),
  ),
  tool(
    "reply_only",
    "Answer in Chinese and stop. Use this for greetings, questions about what you can do, and any turn that does not need a code change. This does not read or write files, start a worker, change config, or run the gate. The reply is not evidence.",
    objectSchema({
      reply: { type: "string", description: "Chinese reply shown to the user. Not evidence. Cannot mark anything verified." },
    }, ["reply"]),
  ),
  tool(
    "submit_report",
    "Submit claims for the user-facing report, plus a Chinese reply. The reply is conversation, not evidence, and cannot mark anything verified. Each success claim must cite evidence ids that appeared in tool results. The runtime may downgrade claims.",
    objectSchema({
      reply: { type: "string", description: "Chinese conversational summary. Not evidence. Cannot mark anything verified." },
      claims: {
        type: "array",
        items: objectSchema({
          text: { type: "string" },
          disposition: { type: "string", enum: ["verified", "unverified", "failed"] },
          evidence: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                type: { type: "string", enum: ["gate", "file", "command"] },
                id: { type: "string" },
                path: { type: "string" },
                command: { type: "string" },
                exitCode: { type: "number" },
                excerpt: { type: "string" },
              },
              required: ["type"],
            },
          },
        }, ["text", "disposition", "evidence"]),
      },
    }, ["claims"]),
  ),
];

export const WORKER_TOOLS: ToolDefinition[] = [
  tool(
    "apply_edit",
    "Replace one unique occurrence of old_string in a workspace file.",
    objectSchema({
      path: { type: "string" },
      old_string: { type: "string" },
      new_string: { type: "string" },
    }, ["path", "old_string", "new_string"]),
  ),
  tool(
    "list_files",
    "List files under a workspace-relative directory.",
    objectSchema({ path: { type: "string" } }, []),
  ),
  tool(
    "read_file",
    "Read a UTF-8 text file inside the workspace.",
    objectSchema({ path: { type: "string" } }, ["path"]),
  ),
  tool(
    "run_command",
    "Run a shell command with the working directory fixed to the workspace. This is not the verification gate.",
    objectSchema({ command: { type: "string" } }, ["command"]),
  ),
  tool(
    "search",
    "Search UTF-8 file contents under the workspace for a substring.",
    objectSchema({
      query: { type: "string" },
      path: { type: "string" },
    }, ["query"]),
  ),
  tool(
    "write_file",
    "Create or overwrite a UTF-8 file inside the workspace.",
    objectSchema({
      path: { type: "string" },
      content: { type: "string" },
    }, ["path", "content"]),
  ),
];
