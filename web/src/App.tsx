import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApprovalCard } from "./ApprovalCard";

interface LogEntry {
  type?: string;
  id?: string;
  seq?: number;
  ts?: string;
  toolName?: string;
  reason?: string;
  detail?: string | null;
  outcome?: string;
  cause?: string;
  question?: string;
  text?: string;
  exitCode?: number;
  tool?: string;
  agent?: string;
  ok?: boolean;
  passed?: boolean;
  request?: string;
  reply?: string;
  worked?: boolean;
  showReport?: boolean;
  summary?: string;
  gates?: string;
  diff?: string;
  [key: string]: unknown;
}

interface Turn {
  id: string;
  startedAt: string;
  request: string;
  reply: string;
  report: string | null;
  worked: boolean;
  showReport: boolean;
  summary: string;
  gates: string;
  diff: string;
  exitCode: number | null;
  running: boolean;
  progress: string[];
}

async function api(path: string, init?: RequestInit): Promise<Response> {
  return fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...init?.headers,
    },
  });
}

function summarize(entry: LogEntry): string | null {
  switch (entry.type) {
    case "run_start":
      return "运行已开始";
    case "tool_call":
      if (entry.tool === "submit_plan") return "计划已提交";
      if (entry.tool === "dispatch_subtask") return "已派发子任务";
      if (entry.agent === "worker") return `工人 ${entry.tool ?? "工具"}：${entry.ok ? "完成" : "未执行"}`;
      return null;
    case "gate_result":
      return entry.passed ? "门禁通过" : "门禁未通过";
    case "cheat_scan":
      return "静态扫描有发现";
    case "config_rejected":
      return "提交改动了编排器配置，已拒绝合并";
    case "approval/decided":
      return `决定：${entry.outcome ?? ""}${entry.cause ? `（${entry.cause}）` : ""}`;
    case "child_settled":
      return `子任务结束：${String(entry.code ?? entry.status ?? "")}`;
    default:
      return null;
  }
}

function pendingOf(events: LogEntry[], asked: string, decided: string): LogEntry | null {
  const settled = new Set(events.filter((entry) => entry.type === decided).map((entry) => entry.id));
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const entry = events[i];
    if (entry?.type === asked && entry.id && !settled.has(entry.id)) return entry;
  }
  return null;
}

function turnFromSummary(item: Turn): Turn {
  return { ...item, progress: item.progress ?? [] };
}

export function App() {
  const shellRef = useRef<HTMLElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [password, setPassword] = useState("");
  const [loginError, setLoginError] = useState("");
  const [request, setRequest] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [events, setEvents] = useState<LogEntry[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");

  const loadRuns = useCallback(async () => {
    const res = await api("/api/runs");
    if (res.status === 401) {
      setAuthed(false);
      return;
    }
    const body = await res.json() as { runs?: Turn[] };
    const incoming = [...(body.runs ?? [])].sort((left, right) => left.startedAt.localeCompare(right.startedAt));
    setTurns((current) => {
      const local = new Map(current.map((item) => [item.id, item]));
      const seen = new Set(incoming.map((item) => item.id));
      const merged = incoming.map((item) => {
        const prev = local.get(item.id);
        return turnFromSummary({
          ...item,
          reply: item.reply || prev?.reply || "",
          report: item.report ?? prev?.report ?? null,
          gates: item.gates || prev?.gates || "",
          diff: item.diff || prev?.diff || "",
          summary: item.summary || prev?.summary || "",
          progress: prev?.progress ?? [],
        });
      });
      return [...merged, ...current.filter((item) => !seen.has(item.id))];
    });
  }, []);

  useEffect(() => {
    void api("/api/session").then((res) => {
      setAuthed(res.ok);
      if (res.ok) void loadRuns();
    });
  }, [loadRuns]);

  useEffect(() => {
    if (running) return;
    const live = turns.find((turn) => turn.running);
    if (!live) return;
    setActiveId(live.id);
    setEvents([]);
    setRunning(true);
  }, [turns, running]);

  useEffect(() => {
    const shell = shellRef.current;
    const viewport = window.visualViewport;
    if (!shell || !viewport) return undefined;
    const apply = (): void => {
      shell.style.height = `${viewport.height}px`;
      shell.style.transform = `translateY(${viewport.offsetTop}px)`;
    };
    apply();
    viewport.addEventListener("resize", apply);
    viewport.addEventListener("scroll", apply);
    return () => {
      viewport.removeEventListener("resize", apply);
      viewport.removeEventListener("scroll", apply);
    };
  }, [authed]);

  useEffect(() => {
    if (!activeId || !running) return undefined;
    const source = new EventSource(`/api/runs/${activeId}/events`);
    source.onmessage = (message) => {
      const entry = JSON.parse(message.data) as LogEntry;
      setEvents((current) => {
        if (typeof entry.seq === "number" && current.some((item) => item.seq === entry.seq)) return current;
        return [...current, entry];
      });
      setTurns((current) => current.map((turn) => {
        if (turn.id !== activeId) return turn;
        const line = summarize(entry);
        const next: Turn = {
          ...turn,
          progress: line ? [...turn.progress, line] : turn.progress,
        };
        if (entry.type === "assistant_reply" && typeof entry.text === "string") next.reply = entry.text;
        if (entry.type === "report" && typeof entry.text === "string") next.report = entry.text;
        if (typeof entry.reply === "string") next.reply = entry.reply;
        if (typeof entry.worked === "boolean") next.worked = entry.worked;
        if (typeof entry.showReport === "boolean") next.showReport = entry.showReport;
        if (typeof entry.summary === "string") next.summary = entry.summary;
        if (typeof entry.gates === "string") next.gates = entry.gates;
        if (typeof entry.diff === "string") next.diff = entry.diff;
        if (entry.type === "run_end") {
          next.running = false;
          if (typeof entry.exitCode === "number") next.exitCode = entry.exitCode;
        }
        return next;
      }));
      if (entry.type === "run_end") {
        setRunning(false);
        void loadRuns();
      }
    };
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) setRunning(false);
    };
    return () => source.close();
  }, [activeId, running, loadRuns]);

  useEffect(() => {
    const thread = threadRef.current;
    if (!thread) return;
    thread.scrollTop = thread.scrollHeight;
  }, [turns, events, running]);

  const approval = useMemo(() => pendingOf(events, "approval/asked", "approval/decided"), [events]);
  const question = useMemo(() => pendingOf(events, "question/asked", "question/decided"), [events]);

  async function login(): Promise<void> {
    setLoginError("");
    const res = await api("/api/login", { method: "POST", body: JSON.stringify({ password }) });
    if (!res.ok) {
      setLoginError("口令不正确");
      return;
    }
    setPassword("");
    setAuthed(true);
    await loadRuns();
  }

  async function start(): Promise<void> {
    const text = request.trim();
    if (!text || running) return;
    setError("");
    const res = await api("/api/runs", { method: "POST", body: JSON.stringify({ request: text }) });
    if (res.status === 401) {
      setAuthed(false);
      return;
    }
    const body = await res.json() as { id?: string; error?: string };
    if (!res.ok || !body.id) {
      setError(body.error ?? "没有开始");
      return;
    }
    const id = body.id;
    setTurns((current) => [...current.filter((item) => item.id !== id), {
      id,
      startedAt: new Date().toISOString(),
      request: text,
      reply: "",
      report: null,
      worked: false,
      showReport: false,
      summary: "",
      gates: "",
      diff: "",
      exitCode: null,
      running: true,
      progress: [],
    }]);
    setRequest("");
    setActiveId(id);
    setEvents([]);
    setRunning(true);
    setMenuOpen(false);
  }

  async function decide(outcome: "allowed-once" | "rejected"): Promise<void> {
    if (!activeId || !approval?.id) return;
    await api(`/api/runs/${activeId}/approvals/${approval.id}`, {
      method: "POST",
      body: JSON.stringify({ outcome }),
    });
  }

  async function answerQuestion(answer: string): Promise<void> {
    if (!activeId || !question?.id) return;
    await api(`/api/runs/${activeId}/questions/${question.id}`, {
      method: "POST",
      body: JSON.stringify({ answer }),
    });
  }

  function scrollToTurn(id: string): void {
    const thread = threadRef.current;
    const node = document.getElementById(`turn-${id}`);
    if (!thread || !node) return;
    thread.scrollTop = node.offsetTop;
    setMenuOpen(false);
  }

  if (authed === null) {
    return <main className="app" ref={shellRef}><p className="lede">正在确认登录状态</p></main>;
  }
  if (!authed) {
    return (
      <main className="app" ref={shellRef}>
        <header className="topbar">
          <h1>编排器</h1>
        </header>
        <div className="thread">
          <p className="lede">用口令进入。密钥不会发到这台浏览器。</p>
          <form className="login" onSubmit={(event) => { event.preventDefault(); void login(); }}>
            <label>
              口令
              <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
            </label>
            {loginError ? <p className="error">{loginError}</p> : null}
            <div className="actions">
              <button type="submit" className="allow">登录</button>
            </div>
          </form>
        </div>
      </main>
    );
  }

  return (
    <main className="app" ref={shellRef}>
      <header className="topbar">
        <h1>编排器</h1>
        <button type="button" aria-expanded={menuOpen} aria-controls="history-menu" onClick={() => setMenuOpen((open) => !open)}>记录</button>
      </header>
      {menuOpen ? (
        <div id="history-menu" className="menu">
          <p className="hint">回复不能把结果标成已验证。</p>
          <button type="button" onClick={() => { void api("/api/logout", { method: "POST" }).then(() => setAuthed(false)); }}>退出</button>
          {turns.length === 0 ? <p className="hint">还没有运行</p> : null}
          {[...turns].reverse().map((item) => (
            <button key={item.id} type="button" onClick={() => scrollToTurn(item.id)}>
              {item.running ? "进行中" : `退出码 ${item.exitCode ?? "-"}`} · {item.request || item.id}
            </button>
          ))}
        </div>
      ) : null}
      <div className="thread" ref={threadRef}>
        {turns.length === 0 ? <p className="hint">发一条消息。打招呼会直接回复；改代码会派发，报告折在回复下面。</p> : null}
        {turns.map((turn) => (
          <article className="turn" id={`turn-${turn.id}`} key={turn.id}>
            <div className="bubble user">{turn.request}</div>
            {turn.running && turn.progress.length > 0 ? (
              <ul className="progress">
                {turn.progress.map((line, index) => <li key={`${turn.id}-${index}`}>{line}</li>)}
              </ul>
            ) : null}
            {turn.running && activeId === turn.id && approval ? (
              <ApprovalCard
                key={approval.id}
                title={approval.toolName ?? "需要批准"}
                description={approval.reason ?? "允许这一次操作吗？"}
                detail={approval.detail ?? null}
                onAllow={() => void decide("allowed-once")}
                onReject={() => void decide("rejected")}
              />
            ) : null}
            {turn.running && activeId === turn.id && question ? (
              <QuestionCard
                key={question.id}
                question={question.question ?? ""}
                onAnswer={(text) => void answerQuestion(text)}
              />
            ) : null}
            {turn.reply ? <div className="bubble assistant">{turn.reply}</div> : null}
            {turn.running && !turn.reply ? <p className="hint">正在回复…</p> : null}
            {turn.showReport && turn.report ? (
              <details className="report-fold">
                <summary>{turn.summary || "报告"}</summary>
                <div className="fold-body">
                  <pre className="report">{turn.report}</pre>
                  {turn.gates ? (
                    <>
                      <h3 className="fold-label">门禁输出</h3>
                      <pre className="report">{turn.gates}</pre>
                    </>
                  ) : null}
                  {turn.diff ? (
                    <>
                      <h3 className="fold-label">差异</h3>
                      <pre className="report">{turn.diff}</pre>
                    </>
                  ) : null}
                </div>
              </details>
            ) : null}
          </article>
        ))}
      </div>
      <form className="composer" onSubmit={(event) => { event.preventDefault(); void start(); }}>
        <textarea
          aria-label="消息"
          rows={2}
          value={request}
          placeholder="说点什么，或描述要改的代码"
          onChange={(event) => setRequest(event.target.value)}
        />
        {error ? <p className="error">{error}</p> : null}
        <div className="actions">
          <button type="submit" className="allow" disabled={running || !request.trim()}>发送</button>
          <button
            type="button"
            className="reject"
            disabled={!running || !activeId}
            onClick={() => { if (activeId) void api(`/api/runs/${activeId}/cancel`, { method: "POST" }); }}
          >
            取消
          </button>
        </div>
      </form>
    </main>
  );
}

function QuestionCard(props: { question: string; onAnswer: (answer: string) => void }) {
  const [text, setText] = useState("");
  return (
    <form className="approval" onSubmit={(event) => { event.preventDefault(); if (text.trim()) props.onAnswer(text); }}>
      <div className="strip">需要回答</div>
      <div className="card-body">
        <h2>计划里的问题</h2>
        <p>{props.question}</p>
        <label>
          回答
          <input value={text} onChange={(event) => setText(event.target.value)} />
        </label>
        <div className="actions">
          <button type="submit" className="allow" disabled={!text.trim()}>提交回答</button>
        </div>
      </div>
    </form>
  );
}
