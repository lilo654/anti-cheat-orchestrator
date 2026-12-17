import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApprovalBroker, ClientPresence, QuestionBroker, isClientOutcome, type ApprovalPolicy } from "./approval.js";
import type { AppConfig } from "./config.js";
import { conversationView } from "./conversation.js";
import { RunLog, redactSecrets, type LogEntry } from "./logging/run-log.js";
import { run } from "./run.js";
import type { ChatClient } from "./types.js";

/**
 * Phone UI shell. It can start a run, stream events, and relay approval
 * decisions and plan answers. It has no route that marks a subtask verified,
 * edits a gate result, or writes orchestrator config.
 */

export interface ServeOptions {
  host?: string;
  port?: number;
  password: string;
  workspace: string;
  config: AppConfig;
  approvalPolicy?: ApprovalPolicy;
  approvalTimeoutMs?: number;
  orchestratorClient?: ChatClient;
  workerClient?: ChatClient;
  apiKey?: string;
  webRoot?: string;
}

export interface RunningServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

interface LiveRun {
  id: string;
  request: string;
  startedAt: string;
  controller: AbortController;
  events: LogEntry[];
  listeners: Set<() => void>;
  exitCode: number | null;
  report: string | null;
  reply: string;
  worked: boolean;
  showReport: boolean;
  summary: string;
  gates: string;
  diff: string;
  done: boolean;
  logFile: string;
  approval: ApprovalBroker;
  questions: QuestionBroker;
  presence: ClientPresence;
}

interface HistoryItem {
  id: string;
  startedAt: string;
  request: string;
  exitCode: number | null;
  running: boolean;
  reply: string;
  worked: boolean;
  showReport: boolean;
  summary: string;
  report: string | null;
  gates: string;
  diff: string;
}

const COOKIE = "orch_session";
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export async function startServer(options: ServeOptions): Promise<RunningServer> {
  if (!options.password) throw new Error("缺少环境变量 ORCH_UI_PASSWORD，拒绝启动网页服务。");
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8787;
  const sessions = new Set<string>();
  const live = new Map<string, LiveRun>();
  const webRoot = findWebRoot(options.webRoot);
  const secrets = [options.password, options.apiKey ?? ""].filter((item) => item.length >= 4);
  const redact = (text: string): string => redactSecrets(text, secrets);

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (error instanceof SyntaxError) sendJson(res, 400, { error: "请求不是 JSON" });
      else sendJson(res, 500, { error: "服务器错误" });
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/api/login") {
      const body = await readJson(req);
      const given = body && typeof body === "object" && !Array.isArray(body) && typeof (body as { password?: unknown }).password === "string"
        ? (body as { password: string }).password
        : "";
      if (!passwordMatches(given, options.password)) {
        sendJson(res, 401, { error: "口令不正确" });
        return;
      }
      const token = randomBytes(32).toString("hex");
      sessions.add(token);
      res.setHeader("Set-Cookie", `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (!hasSession(req, sessions)) {
      if (req.method === "GET" && !url.pathname.startsWith("/api")) {
        serveStatic(res, webRoot, url.pathname);
        return;
      }
      sendJson(res, 401, { error: "需要登录" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/logout") {
      const token = readCookie(req, COOKIE);
      if (token) sessions.delete(token);
      res.setHeader("Set-Cookie", `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/session") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/runs") {
      sendJson(res, 200, { runs: listRuns(options.workspace, live) });
      return;
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "api" && parts[1] === "runs" && req.method === "POST" && parts.length === 2) {
      await startRun(req, res);
      return;
    }
    if (parts[0] === "api" && parts[1] === "runs" && parts[2] && ID_PATTERN.test(parts[2])) {
      const id = parts[2];
      if (req.method === "GET" && parts.length === 3) {
        const detail = runDetail(options.workspace, live, id);
        if (!detail) sendJson(res, 404, { error: "没有这次运行" });
        else sendJson(res, 200, detail);
        return;
      }
      const current = live.get(id);
      if (req.method === "GET" && parts[3] === "events" && parts.length === 4) {
        if (!current) {
          sendJson(res, 404, { error: "没有这次运行" });
          return;
        }
        attachSse(current, res);
        return;
      }
      if (req.method === "POST" && parts[3] === "cancel" && parts.length === 4) {
        if (!current) sendJson(res, 404, { error: "没有这次运行" });
        else {
          current.controller.abort();
          sendJson(res, 202, { ok: true });
        }
        return;
      }
      if (req.method === "POST" && parts[3] === "approvals" && parts[4] && parts.length === 5) {
        if (!current) {
          sendJson(res, 404, { error: "没有这次运行" });
          return;
        }
        const body = await readJson(req);
        const outcome = body && typeof body === "object" && !Array.isArray(body) ? (body as { outcome?: unknown }).outcome : undefined;
        if (!isClientOutcome(outcome)) {
          sendJson(res, 400, { error: "outcome 只能是 allowed-once 或 rejected" });
          return;
        }
        if (!current.approval.decide(parts[4], outcome)) sendJson(res, 409, { error: "这次批准已经结束" });
        else sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && parts[3] === "questions" && parts[4] && parts.length === 5) {
        if (!current) {
          sendJson(res, 404, { error: "没有这次运行" });
          return;
        }
        const body = await readJson(req);
        const answer = body && typeof body === "object" && !Array.isArray(body) ? (body as { answer?: unknown }).answer : undefined;
        if (typeof answer !== "string" || !answer.trim()) {
          sendJson(res, 400, { error: "需要回答" });
          return;
        }
        if (!current.questions.answer(parts[4], answer)) sendJson(res, 409, { error: "这个问题已经结束" });
        else sendJson(res, 200, { ok: true });
        return;
      }
    }
    if (req.method === "GET" && !url.pathname.startsWith("/api")) {
      serveStatic(res, webRoot, url.pathname);
      return;
    }
    sendJson(res, 404, { error: "没有这个接口" });
  }

  async function startRun(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if ([...live.values()].some((item) => !item.done)) {
      sendJson(res, 409, { error: "已有运行尚未结束" });
      return;
    }
    const body = await readJson(req);
    const requestText = body && typeof body === "object" && !Array.isArray(body) ? (body as { request?: unknown }).request : undefined;
    if (typeof requestText !== "string" || !requestText.trim()) {
      sendJson(res, 400, { error: "需要请求文本" });
      return;
    }
    const id = `${Date.now()}-${randomBytes(4).toString("hex")}`;
    const logFile = path.join(options.workspace, ".orchestrator", "runs", `${id}.jsonl`);
    const controller = new AbortController();
    const presence = new ClientPresence();
    let activeLog: RunLog | null = null;
    const logBridge = {
      write(entry: Record<string, unknown>): void {
        if (!activeLog) throw new Error("运行日志还没准备好");
        activeLog.write(entry);
      },
    };
    const approval = new ApprovalBroker({
      policy: options.approvalPolicy ?? "ask",
      timeoutMs: options.approvalTimeoutMs ?? 120_000,
      log: logBridge,
      presence,
      signal: controller.signal,
    });
    const questions = new QuestionBroker({
      timeoutMs: options.approvalTimeoutMs ?? 120_000,
      log: logBridge,
      presence,
      signal: controller.signal,
    });
    const current: LiveRun = {
      id,
      request: redact(requestText),
      startedAt: new Date().toISOString(),
      controller,
      events: [],
      listeners: new Set(),
      exitCode: null,
      report: null,
      reply: "",
      worked: false,
      showReport: false,
      summary: "",
      gates: "",
      diff: "",
      done: false,
      logFile,
      approval,
      questions,
      presence,
    };
    live.set(id, current);
    const publish = (): void => {
      for (const pump of current.listeners) pump();
    };
    void run({
      request: current.request,
      workspace: options.workspace,
      config: options.config,
      logFile,
      apiKey: options.apiKey,
      secrets,
      signal: controller.signal,
      orchestratorClient: options.orchestratorClient,
      workerClient: options.workerClient,
      onLogReady: (log) => {
        activeLog = log;
      },
      onLog: (entry) => {
        current.events.push(publicEntry(entry));
        applyPresentation(current, entry);
        if (entry.type === "run_end" && typeof entry.exitCode === "number") current.exitCode = entry.exitCode;
        publish();
      },
      askUser: (question) => questions.ask(question),
      askPermission: options.config.permissionMode === "ask"
        ? (prompt, detail) => approval.ask({
          tool: detail?.tool ?? "tool",
          callId: detail?.callId,
          detail: detail?.detail,
          reason: prompt,
        })
        : undefined,
    }).then((result) => {
      const view = conversationView({ reply: result.reply, worked: result.worked, report: result.report });
      current.exitCode = result.exitCode;
      current.report = result.report;
      current.reply = result.reply;
      current.worked = result.worked;
      current.showReport = view.showReport;
      current.summary = view.summary;
      current.gates = result.gates;
      current.diff = result.diff;
    }).catch((error: unknown) => {
      const exitCode = controller.signal.aborted ? 130 : 1;
      const text = redact(error instanceof Error ? error.message : String(error));
      activeLog?.write({ type: "report", text, exitCode, reply: text, worked: false, showReport: false, summary: "", gates: "", diff: "" });
      activeLog?.write({ type: "run_end", exitCode, blocked: false, cancelled: controller.signal.aborted });
      current.exitCode = exitCode;
      current.report = text;
      current.reply = text;
      current.worked = false;
      current.showReport = false;
    }).finally(() => {
      current.done = true;
      publish();
    });
    sendJson(res, 202, { id });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  const actual = typeof address === "object" && address ? address.port : port;
  const shownHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  return {
    url: `http://${shownHost}:${actual}/`,
    port: actual,
    async close() {
      for (const item of live.values()) item.controller.abort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function hasSession(req: http.IncomingMessage, sessions: Set<string>): boolean {
  const token = readCookie(req, COOKIE);
  return Boolean(token && sessions.has(token));
}

function passwordMatches(given: string, expected: string): boolean {
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  if (left.length !== right.length) {
    timingSafeEqual(right, right);
    return false;
  }
  return timingSafeEqual(left, right);
}

function readCookie(req: http.IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function attachSse(run: LiveRun, res: http.ServerResponse): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  let cursor = 0;
  const pump = (): void => {
    while (cursor < run.events.length) {
      const entry = run.events[cursor];
      cursor += 1;
      if (!entry) continue;
      safeWrite(res, `data: ${JSON.stringify(entry)}\n\n`);
    }
    if (run.done) res.end();
  };
  run.listeners.add(pump);
  run.presence.retain();
  const ping = setInterval(() => safeWrite(res, ": ping\n\n"), 15_000);
  pump();
  res.on("close", () => {
    clearInterval(ping);
    run.listeners.delete(pump);
    run.presence.release();
  });
}

function publicEntry(entry: LogEntry): LogEntry {
  if (entry.type !== "model_call") return entry;
  const copy: Record<string, unknown> = { ...entry };
  delete copy.messages;
  return copy as LogEntry;
}

function listRuns(workspace: string, live: Map<string, LiveRun>): HistoryItem[] {
  const items = new Map<string, HistoryItem>();
  const dir = path.join(workspace, ".orchestrator", "runs");
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".jsonl") || !ID_PATTERN.test(name.slice(0, -6))) continue;
      const item = readRunSummary(path.join(dir, name));
      if (item) items.set(item.id, item);
    }
  }
  for (const run of live.values()) items.set(run.id, liveItem(run));
  return [...items.values()].sort((left, right) => right.startedAt.localeCompare(left.startedAt));
}

function liveItem(run: LiveRun): HistoryItem {
  return {
    id: run.id,
    startedAt: run.startedAt,
    request: run.request,
    exitCode: run.exitCode,
    running: !run.done,
    reply: run.reply,
    worked: run.worked,
    showReport: run.showReport,
    summary: run.summary,
    report: run.report,
    gates: run.gates,
    diff: run.diff,
  };
}

function runDetail(workspace: string, live: Map<string, LiveRun>, id: string): HistoryItem | null {
  const current = live.get(id);
  if (current) return liveItem(current);
  const file = path.join(workspace, ".orchestrator", "runs", `${id}.jsonl`);
  if (!fs.existsSync(file)) return null;
  return readRunSummary(file);
}

function readRunSummary(file: string): HistoryItem | null {
  let startedAt = "";
  let request = "";
  let exitCode: number | null = null;
  let reply = "";
  let report: string | null = null;
  let worked = false;
  let showReport: boolean | null = null;
  let summary = "";
  let gates = "";
  let diff = "";
  for (const entry of readEntries(file)) {
    if (entry.type === "run_start") {
      startedAt = typeof entry.ts === "string" ? entry.ts : startedAt;
      if (typeof entry.request === "string") request = entry.request;
    }
    if (entry.type === "run_end" && typeof entry.exitCode === "number") exitCode = entry.exitCode;
    if (entry.type === "tool_call" && entry.tool === "dispatch_subtask" && entry.ok === true) worked = true;
    if (entry.type === "child_started" && entry.rejected !== true) worked = true;
    if (entry.type === "assistant_reply" && typeof entry.text === "string") reply = entry.text;
    if (entry.type === "report" && typeof entry.text === "string") report = entry.text;
    if (typeof entry.reply === "string") reply = entry.reply;
    if (typeof entry.worked === "boolean") worked = entry.worked;
    if (typeof entry.showReport === "boolean") showReport = entry.showReport;
    if (typeof entry.summary === "string") summary = entry.summary;
    if (typeof entry.gates === "string") gates = entry.gates;
    if (typeof entry.diff === "string") diff = entry.diff;
  }
  if (!startedAt && request === "" && exitCode === null) return null;
  const visible = showReport ?? worked;
  return {
    id: path.basename(file, ".jsonl"),
    startedAt,
    request,
    exitCode,
    running: false,
    reply,
    worked,
    showReport: visible,
    summary,
    report,
    gates,
    diff,
  };
}

function applyPresentation(run: LiveRun, entry: LogEntry): void {
  if (entry.type === "assistant_reply" && typeof entry.text === "string") run.reply = entry.text;
  if (entry.type === "report" && typeof entry.text === "string") run.report = entry.text;
  if (typeof entry.reply === "string") run.reply = entry.reply;
  if (typeof entry.worked === "boolean") run.worked = entry.worked;
  if (typeof entry.showReport === "boolean") run.showReport = entry.showReport;
  if (typeof entry.summary === "string") run.summary = entry.summary;
  if (typeof entry.gates === "string") run.gates = entry.gates;
  if (typeof entry.diff === "string") run.diff = entry.diff;
}

function readEntries(file: string): LogEntry[] {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const entries: LogEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as LogEntry);
    } catch {
      continue;
    }
  }
  return entries;
}

function serveStatic(res: http.ServerResponse, webRoot: string | null, urlPath: string): void {
  if (!webRoot) {
    sendText(res, 503, "网页还没构建。在仓库根目录运行 npm run build:web。");
    return;
  }
  const requested = urlPath === "/" ? "/index.html" : urlPath;
  const file = safeFile(webRoot, requested);
  if (file && fs.existsSync(file) && fs.statSync(file).isFile()) {
    res.writeHead(200, { "Content-Type": contentType(file), "Cache-Control": "no-cache" });
    fs.createReadStream(file).pipe(res);
    return;
  }
  if (path.extname(requested) === "") {
    const index = path.join(webRoot, "index.html");
    if (fs.existsSync(index)) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      fs.createReadStream(index).pipe(res);
      return;
    }
  }
  sendText(res, 404, "找不到页面");
}

function safeFile(root: string, urlPath: string): string | null {
  let decoded = urlPath;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const abs = path.resolve(root, `.${decoded}`);
  const rel = path.relative(root, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return abs;
}

function contentType(file: string): string {
  switch (path.extname(file)) {
    case ".html": return "text/html; charset=utf-8";
    case ".js": return "text/javascript; charset=utf-8";
    case ".css": return "text/css; charset=utf-8";
    case ".svg": return "image/svg+xml";
    case ".json": return "application/json; charset=utf-8";
    case ".map": return "application/json; charset=utf-8";
    case ".woff2": return "font/woff2";
    case ".png": return "image/png";
    default: return "application/octet-stream";
  }
}

function findWebRoot(explicit?: string): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [explicit, path.resolve(here, "../../web/dist"), path.resolve(process.cwd(), "web/dist")];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(path.join(candidate, "index.html"))) return candidate;
  }
  return null;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function sendText(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

function safeWrite(res: http.ServerResponse, chunk: string): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(chunk);
  } catch {
    // The browser already went away.
  }
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const text = await readBody(req);
  if (!text.trim()) return {};
  return JSON.parse(text) as unknown;
}

function readBody(req: http.IncomingMessage, limit = 1_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
