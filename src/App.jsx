import { useCallback, useEffect, useRef, useState } from "react";
import {
  checkHealth,
  createProject,
  createSession,
  getDefaultApiBase,
  listProjects,
  listSessionMessages,
  listSessionTurns,
  listSessions,
  postChat,
  renameProject,
  renameSession,
  streamChat,
} from "./api.js";
import AgentsPage from "./AgentsPage.jsx";
import LoopPage from "./LoopPage.jsx";
import "./App.css";

const SIDEBAR_COLLAPSED_KEY = "zenith:sidebar-collapsed";
const COLOR_THEME_KEY = "zenith:color-theme";
const COLOR_MODE_KEY = "zenith:color-mode";

const COLOR_THEMES = [
  { id: "teal", label: "Teal", swatchLight: "#0f766e", swatchDark: "#2dd4bf" },
  { id: "cobalt", label: "Cobalt", swatchLight: "#1d4ed8", swatchDark: "#60a5fa" },
  { id: "emerald", label: "Emerald", swatchLight: "#15803d", swatchDark: "#4ade80" },
  { id: "amber", label: "Amber", swatchLight: "#b45309", swatchDark: "#fbbf24" },
  { id: "violet", label: "Violet", swatchLight: "#6d28d9", swatchDark: "#a78bfa" },
];

function readSidebarCollapsed() {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true";
  } catch {
    return false;
  }
}

function readColorTheme() {
  try {
    const saved = window.localStorage.getItem(COLOR_THEME_KEY);
    if (saved && COLOR_THEMES.some((theme) => theme.id === saved)) {
      return saved;
    }
  } catch {
    // Ignore storage failures.
  }
  return "teal";
}

function readColorMode() {
  try {
    const saved = window.localStorage.getItem(COLOR_MODE_KEY);
    if (saved === "light" || saved === "dark") {
      return saved;
    }
  } catch {
    // Ignore storage failures.
  }
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

if (typeof document !== "undefined") {
  document.documentElement.dataset.theme = readColorTheme();
  document.documentElement.dataset.colorMode = readColorMode();
}

function newConversationId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `conv-${Date.now()}`;
}

/**
 * Short label for one SSE stage, kept in the reply timeline. Covers the
 * additive vocabulary: accepted, planned, running, progress, done (completed,
 * result, preview and failed are handled elsewhere).
 */
function stepLabel(event, data) {
  const detail = (data?.detail || data?.message || "").trim();
  switch (event) {
    // The first acknowledgement; the optimistic step already reads Analyzing.
    case "accepted":
    case "status":
      return "Analyzing";
    case "planned":
      if (detail.startsWith("DELEGATE")) {
        const agent = detail.slice("DELEGATE".length).trim();
        return agent ? `Delegating to ${agent}` : "Delegating";
      }
      if (detail.startsWith("REPLY_")) return "Answering directly";
      if (detail === "CONVERSE") return "Generating reply";
      return "Planning";
    case "running":
      if (!detail) return "Working";
      return `${detail.charAt(0).toUpperCase()}${detail.slice(1)}`;
    // Per-agent lines such as "IosQaAgent is working".
    case "progress": {
      const line = (data?.detail || "").trim();
      if (line) return line;
      const working = agentName(data);
      return working ? `${working} is working` : "Working";
    }
    case "done": {
      const line = (data?.detail || "").trim();
      if (line) return line;
      const finished = agentName(data);
      return finished ? `${finished} is done` : "Finishing";
    }
    default:
      return "";
  }
}

/** Best-effort agent name on an event, for servers that send it separately. */
function agentName(data) {
  const name =
    typeof data?.agent === "string"
      ? data.agent
      : typeof data?.agentName === "string"
        ? data.agentName
        : "";
  return name.trim();
}

/** Compact duration, such as "0.8s", "12s", or "1m 5s". */
function elapsedLabel(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${rest}s`;
}

/** Appends a milestone unless it repeats the previous one. */
function appendStep(steps, label, at) {
  if (!label) return steps;
  const last = steps[steps.length - 1];
  if (last && last.label.toLowerCase() === label.toLowerCase()) return steps;
  return [...steps, { label, at }];
}

/** Marks the middle of a "<Agent> completed the task: …" progress line. */
const COMPLETED_MARKER = "completed the task:";

/** Agent named by a completed detail, or "" when the line has no marker. */
function completedAgent(detail) {
  const index = detail.indexOf(COMPLETED_MARKER);
  return index > 0 ? detail.slice(0, index).trim() : "";
}

/**
 * Applies a `completed` stage: rewrites the agent's most recent working line
 * in place so its elapsed time keeps covering the work, or appends the line
 * when nothing is waiting. The final reply is a separate message and is never
 * touched here.
 */
function applyCompleted(steps, detail, at) {
  const text = (detail || "").trim();
  if (!text) return steps;
  const agent = completedAgent(text);
  if (agent) {
    const prefix = `${agent} is working`;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const step = steps[i];
      if (!step || step.final || !step.label.startsWith(prefix)) continue;
      const next = steps.slice();
      next[i] = { ...step, label: text };
      return next;
    }
  }
  return appendStep(steps, text, at);
}

/** Time spent in one milestone: from its start to the next (or the end). */
function stageElapsedMs(steps, index, totalMs) {
  const start = steps[index]?.at ?? 0;
  const end = steps[index + 1] ? steps[index + 1].at : totalMs;
  return Math.max(0, end - start);
}

/** Turns a turn's milestones into standalone progress bubbles. */
function progressMessages(steps, totalMs) {
  return steps.map((step, index) => ({
    role: "assistant",
    progress: true,
    content: step.label,
    durationMs: stageElapsedMs(steps, index, totalMs),
  }));
}

/** How much streamed model text the preview keeps before dropping the head. */
const PREVIEW_LIMIT = 1200;

/** Keeps only the tail of streamed text so the preview never grows unbounded. */
function trimPreview(text) {
  if (text.length <= PREVIEW_LIMIT) return text;
  return `…${text.slice(text.length - PREVIEW_LIMIT)}`;
}

/** Label for a persisted progress row, whose body is the raw plan detail. */
function progressBodyLabel(body) {
  const detail = (body || "").trim();
  if (!detail) return "Working";
  if (detail.startsWith("DELEGATE")) {
    const agent = detail.slice("DELEGATE".length).trim();
    return agent ? `Delegating to ${agent}` : "Delegating";
  }
  if (detail.startsWith("REPLY_")) return "Answering directly";
  if (detail === "CONVERSE") return "Generating reply";
  return `${detail.charAt(0).toUpperCase()}${detail.slice(1)}`;
}

/** True when the backend does not expose the streaming endpoint. */
function isStreamUnavailable(error) {
  return (
    error.streamUnsupported === true ||
    error.status === 404 ||
    error.status === 405 ||
    error.status === 501
  );
}

/** True when the backend lacks the turn-history endpoint. */
function isHistoryUnavailable(error) {
  return (
    error.status === 404 || error.status === 405 || error.status === 501
  );
}

/** Replays stored turns as alternating user/assistant chat bubbles. */
function turnsToMessages(turns) {
  const messages = [];
  for (const turn of turns) {
    if (!turn || typeof turn !== "object") continue;
    if (typeof turn.message === "string") {
      messages.push({ role: "user", content: turn.message });
    }
    messages.push({
      role: "assistant",
      content: turn.reply || "(empty reply)",
      actions: Array.isArray(turn.actions)
        ? turn.actions.filter((action) => action && typeof action === "object")
        : [],
      provider: turn.provider || "",
      model: turn.model || "",
    });
  }
  return messages;
}

/** True when a history row is a persisted progress milestone, not a reply. */
function isProgressRow(row) {
  if (row.provider || row.model) return false;
  const body = (row.body || "").trim();
  return (
    /^DELEGATE(\s|$)/.test(body) ||
    /^REPLY_[A-Z_]+$/.test(body) ||
    /^delegating to \S+/i.test(body) ||
    body === "CONVERSE" ||
    body === "generating reply" ||
    body === "answering directly"
  );
}

/** Reply phases a reloaded row keeps as progress lines, like the live stream. */
const PROGRESS_KINDS = new Set(["accepted", "planned", "running", "progress"]);

/** Lower-cased reply phase of a history row, or "" when the server omits it. */
function rowKind(row) {
  return typeof row.kind === "string" ? row.kind.trim().toLowerCase() : "";
}

/** One Zenith history row as a reply bubble, with its stored timing. */
function replyMessage(row, body, elapsedMs) {
  return {
    role: "assistant",
    content: body || "(empty reply)",
    actions: Array.isArray(row.actions)
      ? row.actions.filter((action) => action && typeof action === "object")
      : [],
    provider: row.provider || "",
    model: row.model || "",
    ...(elapsedMs != null ? { durationMs: elapsedMs } : {}),
  };
}

/**
 * Replays the flat message list the chat backend stores (author/body rows)
 * as chat bubbles. Progress phases become their own bubbles, each showing the
 * time spent in that stage. Completed rows (a working line the backend
 * rewrote when the agent finished) and any unknown kind render as plain
 * Zenith replies, so newer phases keep showing their text.
 */
function sessionMessagesToChat(rows) {
  const messages = [];
  let pendingSteps = [];

  const flushSteps = (totalMs) => {
    if (pendingSteps.length === 0) return;
    let steps = [{ label: "Analyzing", at: 0 }];
    for (const step of pendingSteps) {
      steps = appendStep(steps, step.label, step.at);
    }
    const end = totalMs ?? steps[steps.length - 1]?.at ?? 0;
    messages.push(...progressMessages(steps, end));
    pendingSteps = [];
  };

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const body = typeof row.body === "string" ? row.body : "";
    const elapsedMs = Number.isFinite(row.elapsedMs) ? row.elapsedMs : null;
    if ((row.author || "").toLowerCase() === "user") {
      messages.push({ role: "user", content: body || "(empty message)" });
      continue;
    }

    const kind = rowKind(row);
    const progress = kind
      ? PROGRESS_KINDS.has(kind)
      : isProgressRow(row);
    if (progress) {
      // The accepted phase is the opening Analyzing bubble, as it is live.
      const label = kind === "accepted" ? "Analyzing" : progressBodyLabel(body);
      pendingSteps = appendStep(pendingSteps, label, elapsedMs ?? 0);
      continue;
    }

    // Final, completed, and unknown kinds are all plain Zenith replies.
    // Only turn-ending rows know when the pending stage ended.
    const endsTurn = kind === "" || kind === "final";
    flushSteps(endsTurn ? elapsedMs : undefined);
    messages.push(replyMessage(row, body, elapsedMs));
  }
  flushSteps(undefined);
  return messages;
}

/** True when a history row holds a turn's final Zenith reply. */
function isFinalReplyRow(row) {
  if (!row || (row.author || "").toLowerCase() !== "zenith") return false;
  const kind = rowKind(row);
  if (kind) return kind === "final";
  // Rows written before `kind` existed: skip the milestone shapes.
  if (isProgressRow(row)) return false;
  const body = (row.body || "").trim();
  return !body.endsWith(" is working") && !body.includes(COMPLETED_MARKER);
}

/** Waits `ms`, waking early when the turn is cancelled. */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** How long a closed stream is given to produce its saved reply. */
const RECOVER_MAX_MS = 30 * 60 * 1000;
const RECOVER_POLL_MS = 5_000;

/**
 * Recovers a turn whose live stream closed before `result` arrived. The server
 * emitter has a fixed lifetime that heartbeats do not extend, so a long turn
 * can outlive its stream while the worker keeps running and persists the final
 * reply. Polls the stored transcript until that reply lands and returns the
 * rows through it, or null when the turn is cancelled or still unfinished.
 */
async function awaitStoredReply(base, sessionId, message, startedAt, signal) {
  const deadline = startedAt + RECOVER_MAX_MS;
  while (!signal?.aborted) {
    const rows = await listSessionMessages(base, sessionId, 200);
    const list = Array.isArray(rows) ? rows : [];
    // The current turn is the latest user row with this exact text.
    let userIndex = -1;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const row = list[i];
      if ((row?.author || "").toLowerCase() === "user" && row.body === message) {
        userIndex = i;
        break;
      }
    }
    if (userIndex >= 0) {
      const replyIndex = list.findIndex(
        (row, i) => i > userIndex && isFinalReplyRow(row),
      );
      if (replyIndex >= 0) return list.slice(0, replyIndex + 1);
    }
    if (Date.now() >= deadline) return null;
    await sleep(RECOVER_POLL_MS, signal);
  }
  return null;
}

/** Remembers the open conversation so a page reload returns to it. */
const SELECTION_KEY = "zenith:selection";

function baseKey(base) {
  return (base || "").trim().replace(/\/$/, "");
}

function readSavedSelection(base) {
  try {
    const raw = window.localStorage.getItem(SELECTION_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (!saved || saved.base !== baseKey(base)) return null;
    return saved;
  } catch {
    return null;
  }
}

function saveSelection(base, projectId, sessionId) {
  try {
    window.localStorage.setItem(
      SELECTION_KEY,
      JSON.stringify({ base: baseKey(base), projectId, sessionId }),
    );
  } catch {
    // Private mode or a full quota: selection persistence is best-effort.
  }
}

function App() {
  const [view, setView] = useState("chat");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarCollapsed);
  const [colorTheme, setColorTheme] = useState(readColorTheme);
  const [colorMode, setColorMode] = useState(readColorMode);
  const [apiBase, setApiBase] = useState(getDefaultApiBase());
  const [health, setHealth] = useState({ state: "checking", agent: "" });
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [conversationId, setConversationId] = useState(newConversationId());
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [error, setError] = useState("");
  const [libStatus, setLibStatus] = useState("unknown");
  const [projects, setProjects] = useState([]);
  const [sessionsByProject, setSessionsByProject] = useState({});
  const [activeProjectId, setActiveProjectId] = useState(null);
  const [activeSessionId, setActiveSessionId] = useState(null);
  const [editing, setEditing] = useState(null);
  const [progress, setProgress] = useState(null);
  const [preview, setPreview] = useState(null);
  const [now, setNow] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);
  const listRef = useRef(null);
  const previewRef = useRef(null);
  const transcripts = useRef({});
  const messagesRef = useRef([]);
  const apiBaseRef = useRef(apiBase);
  const activeProjectIdRef = useRef(activeProjectId);
  const activeSessionIdRef = useRef(activeSessionId);
  const abortRef = useRef(null);
  const historyRequestRef = useRef(0);
  const selectionRef = useRef(0);
  const loadedBaseRef = useRef(null);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        SIDEBAR_COLLAPSED_KEY,
        sidebarCollapsed ? "true" : "false",
      );
    } catch {
      // Best-effort persistence.
    }
  }, [sidebarCollapsed]);

  useEffect(() => {
    document.documentElement.dataset.theme = colorTheme;
    try {
      window.localStorage.setItem(COLOR_THEME_KEY, colorTheme);
    } catch {
      // Best-effort persistence.
    }
  }, [colorTheme]);

  useEffect(() => {
    document.documentElement.dataset.colorMode = colorMode;
    try {
      window.localStorage.setItem(COLOR_MODE_KEY, colorMode);
    } catch {
      // Best-effort persistence.
    }
  }, [colorMode]);

  useEffect(() => {
    apiBaseRef.current = apiBase;
    activeProjectIdRef.current = activeProjectId;
    activeSessionIdRef.current = activeSessionId;
  });

  const refreshHealth = useCallback(async (base) => {
    setHealth({ state: "checking", agent: "" });
    try {
      const data = await checkHealth(base);
      setHealth({ state: "ok", agent: data.agent || "" });
    } catch {
      setHealth({ state: "down", agent: "" });
    }
  }, []);

  useEffect(() => {
    refreshHealth(apiBase);
  }, [refreshHealth, apiBase]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages, sending]);

  // Keep the live elapsed timer ticking while a reply is in flight.
  useEffect(() => {
    if (!sending) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [sending]);

  // Follow the newest streamed text so the preview reads like a ticker.
  useEffect(() => {
    const el = previewRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [preview]);

  function stashTranscript(sessionId) {
    if (sessionId) {
      transcripts.current[sessionId] = messagesRef.current;
    }
  }

  /** True when this conversation owns the stream that is still running. */
  function isStreamingSession(sessionId) {
    return Boolean(sessionId && sending && progress?.sessionId === sessionId);
  }

  /**
   * Shows a conversation that is still streaming without asking the server
   * for history: the stored rows would not include the reply in flight, and
   * replacing the list would hide the live progress bubbles.
   */
  function showStreamingTranscript(sessionId) {
    historyRequestRef.current += 1;
    setHistoryLoading(false);
    const cached = transcripts.current[sessionId] || [];
    messagesRef.current = cached;
    setMessages(cached);
  }

  async function loadSessionsInto(projectId, base) {
    const items = await listSessions(base, projectId);
    setSessionsByProject((prev) => ({ ...prev, [projectId]: items }));
    return items;
  }

  /**
   * Reloads one session's history from the server, replacing the in-memory
   * copy. The message list is the stored chat transcript; older backends that
   * predate it fall back to the turn endpoint. The cached transcript renders
   * immediately while the request runs.
   */
  async function loadHistory(base, sessionId) {
    const requestId = ++historyRequestRef.current;
    if (!sessionId) {
      messagesRef.current = [];
      setMessages([]);
      setHistoryLoading(false);
      return;
    }
    const cached = transcripts.current[sessionId] || [];
    messagesRef.current = cached;
    setMessages(cached);
    setHistoryLoading(true);
    try {
      let history;
      try {
        const rows = await listSessionMessages(base, sessionId);
        history = sessionMessagesToChat(Array.isArray(rows) ? rows : []);
      } catch (err) {
        if (!isHistoryUnavailable(err)) throw err;
        const turns = await listSessionTurns(base, sessionId);
        history = turnsToMessages(Array.isArray(turns) ? turns : []);
      }
      if (requestId !== historyRequestRef.current) return;
      transcripts.current[sessionId] = history;
      messagesRef.current = history;
      setMessages(history);
    } catch (err) {
      if (requestId !== historyRequestRef.current) return;
      if (!isHistoryUnavailable(err)) {
        setError(err.message || "Could not load this conversation's history.");
      }
    } finally {
      if (requestId === historyRequestRef.current) {
        setHistoryLoading(false);
      }
    }
  }

  async function selectProject(projectId, base) {
    const selectionId = ++selectionRef.current;
    stashTranscript(activeSessionId);
    historyRequestRef.current += 1;
    setHistoryLoading(false);
    setActiveProjectId(projectId);
    setActiveSessionId(null);
    activeProjectIdRef.current = projectId;
    activeSessionIdRef.current = null;
    setMessages([]);
    messagesRef.current = [];
    setEditing(null);
    setError("");
    try {
      const items = await loadSessionsInto(projectId, base);
      if (selectionId !== selectionRef.current) return;
      const first = items[0];
      if (first) {
        setActiveSessionId(first.id);
        activeSessionIdRef.current = first.id;
        if (isStreamingSession(first.id)) {
          showStreamingTranscript(first.id);
        } else {
          await loadHistory(base, first.id);
        }
      }
    } catch (err) {
      if (selectionId === selectionRef.current) {
        setError(err.message || "Could not load sessions.");
      }
    }
  }

  function selectSession(projectId, sessionId) {
    if (sessionId === activeSessionId) return;
    selectionRef.current += 1;
    stashTranscript(activeSessionId);
    setActiveProjectId(projectId);
    setActiveSessionId(sessionId);
    activeProjectIdRef.current = projectId;
    activeSessionIdRef.current = sessionId;
    setEditing(null);
    setError("");
    if (isStreamingSession(sessionId)) {
      showStreamingTranscript(sessionId);
      return;
    }
    void loadHistory(apiBaseRef.current, sessionId);
  }

  async function refreshLibrary(base, projectId) {
    try {
      setProjects(await listProjects(base));
      if (projectId) {
        await loadSessionsInto(projectId, base);
      }
    } catch {
      // Keep the names we have; the next turn retries the refresh.
    }
  }

  useEffect(() => {
    // A new backend means a new library: drop everything cached.
    selectionRef.current += 1;
    historyRequestRef.current += 1;
    setHistoryLoading(false);
    setLibStatus("unknown");
    setProjects([]);
    setSessionsByProject({});
    setActiveProjectId(null);
    setActiveSessionId(null);
    activeProjectIdRef.current = null;
    activeSessionIdRef.current = null;
    setEditing(null);
    setMessages([]);
    messagesRef.current = [];
    transcripts.current = {};
    loadedBaseRef.current = null;
  }, [apiBase]);

  // Remember the open conversation so a reload returns to the same one.
  useEffect(() => {
    // Ignore the transient render while a new API base is still loading.
    if (loadedBaseRef.current !== baseKey(apiBase)) return;
    if (activeProjectId && activeSessionId) {
      saveSelection(apiBase, activeProjectId, activeSessionId);
    }
  }, [apiBase, activeProjectId, activeSessionId]);

  useEffect(() => {
    if (health.state !== "ok") return;
    let cancelled = false;
    const base = apiBase;
    const selectionId = ++selectionRef.current;
    const stillWanted = () => !cancelled && selectionId === selectionRef.current;
    (async () => {
      try {
        const items = await listProjects(base);
        if (!stillWanted()) return;
        setProjects(items);
        loadedBaseRef.current = baseKey(base);
        setLibStatus("ready");
        if (items.length === 0) {
          historyRequestRef.current += 1;
          setHistoryLoading(false);
          setActiveProjectId(null);
          setActiveSessionId(null);
          activeProjectIdRef.current = null;
          activeSessionIdRef.current = null;
          messagesRef.current = [];
          setMessages([]);
          return;
        }

        // Keep an in-memory selection, else restore the one saved across
        // reloads; otherwise open the most recently updated conversation.
        const saved = readSavedSelection(base);
        let targetProjectId = activeProjectIdRef.current;
        let targetSessionId = activeSessionIdRef.current;
        if (
          !targetProjectId &&
          saved &&
          items.some((item) => item.id === saved.projectId)
        ) {
          targetProjectId = saved.projectId;
          targetSessionId = targetSessionId || saved.sessionId || null;
        }
        const projectId =
          targetProjectId && items.some((item) => item.id === targetProjectId)
            ? targetProjectId
            : items[0].id;
        setActiveProjectId(projectId);
        activeProjectIdRef.current = projectId;
        try {
          const sessions = await listSessions(base, projectId);
          if (!stillWanted()) return;
          setSessionsByProject((prev) => ({
            ...prev,
            [projectId]: sessions,
          }));
          const session =
            (targetSessionId &&
              sessions.find((item) => item.id === targetSessionId)) ||
            sessions[0] ||
            null;
          if (session) {
            setActiveSessionId(session.id);
            activeSessionIdRef.current = session.id;
            // Reconnecting with a live transcript keeps it; a reload reloads.
            if (messagesRef.current.length === 0) {
              await loadHistory(base, session.id);
            }
          } else {
            historyRequestRef.current += 1;
            setHistoryLoading(false);
            setActiveSessionId(null);
            activeSessionIdRef.current = null;
            messagesRef.current = [];
            setMessages([]);
          }
        } catch (err) {
          if (stillWanted()) {
            setError(err.message || "Could not load sessions.");
          }
        }
      } catch {
        if (stillWanted()) setLibStatus("unavailable");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [health.state, apiBase]);

  // Creates the project/session the next turn belongs to, activating it.
  async function ensureTarget(base) {
    selectionRef.current += 1;
    let pid = activeProjectId;
    let sid = activeSessionId;
    let created = false;
    if (!pid) {
      const project = await createProject(base, "");
      pid = project.id;
      setProjects((prev) => [project, ...prev]);
      setSessionsByProject((prev) => ({ ...prev, [pid]: [] }));
      setActiveProjectId(pid);
      activeProjectIdRef.current = pid;
      created = true;
    }
    if (!sid) {
      const session = await createSession(base, pid, "");
      sid = session.id;
      setSessionsByProject((prev) => ({
        ...prev,
        [pid]: [...(prev[pid] || []), session],
      }));
      setActiveSessionId(sid);
      activeSessionIdRef.current = sid;
      created = true;
    }
    if (created) {
      // A fresh conversation starts empty; an existing one keeps its history.
      stashTranscript(activeSessionId);
      historyRequestRef.current += 1;
      setHistoryLoading(false);
      messagesRef.current = [];
      setMessages([]);
    }
    return { projectId: pid, sessionId: sid };
  }

  function cancelSend() {
    abortRef.current?.abort();
  }

  async function send(e) {
    e.preventDefault();
    const text = input.trim();
    if (!text || sending || historyLoading) return;
    setError("");
    setInput("");
    const startedAt = Date.now();
    let steps = appendStep([], "Analyzing", 0);
    let streamSessionId = null;
    let previewText = "";
    let previewPaintedAt = 0;
    setNow(startedAt);
    setPreview(null);
    setProgress({
      startedAt,
      steps,
      sessionId: activeSessionIdRef.current ?? null,
    });
    setSending(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const base = apiBaseRef.current;
      const payload = { message: text };
      if (provider.trim()) payload.provider = provider.trim();
      if (model.trim()) payload.model = model.trim();
      let target = null;
      if (libStatus === "ready") {
        target = await ensureTarget(base);
        payload.projectId = target.projectId;
        payload.sessionId = target.sessionId;
        payload.conversationId = target.sessionId;
      } else {
        payload.conversationId = conversationId;
      }
      // Tag the in-flight stream with its session so live progress bubbles
      // only show on that conversation, wherever the user navigates.
      streamSessionId = target?.sessionId ?? null;
      setProgress({ startedAt, steps, sessionId: streamSessionId });

      // If the user moved elsewhere while the target was being created, keep
      // the user bubble with its own session instead of the visible one.
      const ownedByVisible =
        !streamSessionId || activeSessionIdRef.current === streamSessionId;
      const prior = ownedByVisible
        ? messagesRef.current
        : transcripts.current[streamSessionId] || [];
      const withUser = [...prior, { role: "user", content: text }];
      if (streamSessionId) transcripts.current[streamSessionId] = withUser;
      if (ownedByVisible) {
        messagesRef.current = withUser;
        setMessages(withUser);
      }

      let data;
      try {
        data = await streamChat(base, payload, {
          signal: controller.signal,
          onEvent: (event, eventData) => {
            // Model text arrives as deltas; a reset replaces the preview.
            if (event === "preview" || event === "preview-reset") {
              const chunk =
                typeof eventData?.detail === "string" ? eventData.detail : "";
              previewText = trimPreview(
                event === "preview-reset" ? chunk : previewText + chunk,
              );
              // Tokens can arrive very fast; repaint at most every ~80ms.
              const nowMs = Date.now();
              if (event === "preview-reset" || nowMs - previewPaintedAt > 80) {
                previewPaintedAt = nowMs;
                setPreview({ text: previewText, sessionId: streamSessionId });
              }
              return;
            }
            // A finished agent rewrites its own working line; the reply row
            // is separate, so this can never remove it.
            if (event === "completed") {
              const detail =
                typeof eventData?.detail === "string"
                  ? eventData.detail
                  : typeof eventData?.message === "string"
                    ? eventData.message
                    : "";
              steps = applyCompleted(
                steps,
                detail,
                Date.now() - startedAt,
              );
              setProgress({ startedAt, steps, sessionId: streamSessionId });
              return;
            }
            // Milestones accumulate so the final reply keeps the full trail.
            steps = appendStep(
              steps,
              stepLabel(event, eventData),
              Date.now() - startedAt,
            );
            setProgress({ startedAt, steps, sessionId: streamSessionId });
          },
        });
        if (!data) {
          // The stream outlived the server's emitter timeout (or was closed
          // early) while the turn kept running. Recover the persisted reply
          // instead of reporting a failure the backend never raised.
          if (target) {
            const rows = await awaitStoredReply(
              base,
              target.sessionId,
              text,
              startedAt,
              controller.signal,
            );
            if (rows) {
              const history = sessionMessagesToChat(rows);
              transcripts.current[target.sessionId] = history;
              if (activeSessionIdRef.current === target.sessionId) {
                messagesRef.current = history;
                setMessages(history);
              }
              await refreshLibrary(base, target.projectId);
              return;
            }
          }
          throw new Error("The chat stream ended without a reply.");
        }
      } catch (err) {
        if (controller.signal.aborted) throw err;
        // Older backends may not expose the streaming twin; the blocking
        // endpoint returns the same payload, so keep the app usable there.
        if (!isStreamUnavailable(err)) throw err;
        data = await postChat(base, payload);
      }
      setProgress(null);
      setPreview(null);

      const durationMs = Date.now() - startedAt;
      const withReply = [
        ...withUser,
        ...progressMessages(steps, durationMs),
        {
          role: "assistant",
          content: data.reply || "(empty reply)",
          actions: data.actions || [],
          provider: data.provider || "",
          model: data.model || "",
          durationMs,
        },
      ];
      if (target) {
        transcripts.current[target.sessionId] = withReply;
        // Keep the reply off the screen if the user moved to another session.
        if (activeSessionIdRef.current === target.sessionId) {
          messagesRef.current = withReply;
          setMessages(withReply);
        }
        // Picks up the agent's auto-naming and the bumped activity order.
        await refreshLibrary(base, target.projectId);
      } else {
        messagesRef.current = withReply;
        setMessages(withReply);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        setError("Cancelled before the reply finished.");
      } else {
        setError(err.message || "Chat failed.");
      }
    } finally {
      abortRef.current = null;
      setProgress(null);
      setPreview(null);
      setSending(false);
    }
  }

  async function startNewChat() {
    setError("");
    selectionRef.current += 1;
    if (libStatus !== "ready") {
      historyRequestRef.current += 1;
      setHistoryLoading(false);
      setActiveSessionId(null);
      activeProjectIdRef.current = null;
      activeSessionIdRef.current = null;
      setMessages([]);
      messagesRef.current = [];
      setConversationId(newConversationId());
      return;
    }
    try {
      const base = apiBaseRef.current;
      let pid = activeProjectId;
      if (!pid) {
        const project = await createProject(base, "");
        pid = project.id;
        setProjects((prev) => [project, ...prev]);
        setSessionsByProject((prev) => ({ ...prev, [pid]: [] }));
      }
      const session = await createSession(base, pid, "");
      setSessionsByProject((prev) => ({
        ...prev,
        [pid]: [...(prev[pid] || []), session],
      }));
      stashTranscript(activeSessionId);
      historyRequestRef.current += 1;
      setHistoryLoading(false);
      setActiveProjectId(pid);
      setActiveSessionId(session.id);
      activeProjectIdRef.current = pid;
      activeSessionIdRef.current = session.id;
      transcripts.current[session.id] = [];
      setMessages([]);
      messagesRef.current = [];
      setEditing(null);
    } catch (err) {
      setError(err.message || "Could not start a chat.");
    }
  }

  async function startNewProject() {
    setError("");
    selectionRef.current += 1;
    try {
      const base = apiBaseRef.current;
      const project = await createProject(base, "");
      const session = await createSession(base, project.id, "");
      stashTranscript(activeSessionId);
      historyRequestRef.current += 1;
      setHistoryLoading(false);
      setProjects((prev) => [project, ...prev]);
      setSessionsByProject((prev) => ({ ...prev, [project.id]: [session] }));
      setActiveProjectId(project.id);
      setActiveSessionId(session.id);
      activeProjectIdRef.current = project.id;
      activeSessionIdRef.current = session.id;
      transcripts.current[session.id] = [];
      setMessages([]);
      messagesRef.current = [];
      // Invite a real name right away; the id is only temporary.
      setEditing({ kind: "project", id: project.id, value: project.name });
    } catch (err) {
      setError(err.message || "Could not create a project.");
    }
  }

  function retryLibrary() {
    setLibStatus("unknown");
    refreshHealth(apiBaseRef.current);
  }

  async function commitRename() {
    if (!editing) return;
    if (!editing.value.trim()) {
      setError("A name is required.");
      return;
    }
    try {
      const base = apiBaseRef.current;
      if (editing.kind === "project") {
        const updated = await renameProject(base, editing.id, editing.value.trim());
        setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      } else {
        const updated = await renameSession(base, editing.id, editing.value.trim());
        setSessionsByProject((prev) => ({
          ...prev,
          [updated.projectId]: (prev[updated.projectId] || []).map((s) =>
            s.id === updated.id ? updated : s,
          ),
        }));
      }
      setEditing(null);
    } catch (err) {
      setError(err.message || "Could not rename.");
    }
  }

  const activeProject = projects.find((p) => p.id === activeProjectId) || null;
  const activeSessions = activeProjectId
    ? sessionsByProject[activeProjectId] || []
    : [];
  const activeSession = activeSessions.find((s) => s.id === activeSessionId) || null;

  function renameForm(kind, id, currentName) {
    return (
      <form
        className="rename-form"
        onSubmit={(e) => {
          e.preventDefault();
          void commitRename();
        }}
      >
        <input
          autoFocus
          value={editing.value}
          onChange={(e) => setEditing({ kind, id, value: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Escape") setEditing(null);
          }}
          aria-label={`New name for ${currentName}`}
          spellCheck={false}
        />
        <button type="submit">Save</button>
        <button type="button" className="link" onClick={() => setEditing(null)}>
          Cancel
        </button>
      </form>
    );
  }

  function projectRow(project) {
    const isActive = project.id === activeProjectId;
    const isEditing = editing?.kind === "project" && editing.id === project.id;
    return (
      <li key={project.id} className={isActive ? "is-active" : ""}>
        {isEditing ? (
          renameForm("project", project.id, project.name)
        ) : (
          <div className="row">
            <button
              type="button"
              className="row-name"
              title={project.name}
              onClick={() => void selectProject(project.id, apiBaseRef.current)}
            >
              {project.name}
            </button>
            <button
              type="button"
              className="row-edit"
              aria-label={`Rename project ${project.name}`}
              onClick={() =>
                setEditing({ kind: "project", id: project.id, value: project.name })
              }
            >
              Rename
            </button>
          </div>
        )}
        {isActive && (
          <ul className="session-list">
            {(sessionsByProject[project.id] || []).map((session) => {
              const editingSession =
                editing?.kind === "session" && editing.id === session.id;
              return (
                <li
                  key={session.id}
                  className={session.id === activeSessionId ? "is-active" : ""}
                >
                  {editingSession ? (
                    renameForm("session", session.id, session.name)
                  ) : (
                    <div className="row">
                      <button
                        type="button"
                        className="row-name"
                        title={session.name}
                        onClick={() => selectSession(project.id, session.id)}
                      >
                        {session.name}
                      </button>
                      <button
                        type="button"
                        className="row-edit"
                        aria-label={`Rename session ${session.name}`}
                        onClick={() =>
                          setEditing({
                            kind: "session",
                            id: session.id,
                            value: session.name,
                          })
                        }
                      >
                        Rename
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </li>
    );
  }

  return (
    <div className="app-root">
      <nav className="app-nav" aria-label="Sections">
        <button
          type="button"
          className={`nav-panel-toggle ${sidebarCollapsed ? "is-collapsed" : ""}`}
          onClick={() => setSidebarCollapsed((value) => !value)}
          aria-expanded={!sidebarCollapsed}
          aria-label={sidebarCollapsed ? "Show left panel" : "Hide left panel"}
          title={sidebarCollapsed ? "Show left panel" : "Hide left panel"}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="1.75" y="2.5" width="12.5" height="11" rx="2" />
            <line x1="6" y1="2.5" x2="6" y2="13.5" />
          </svg>
        </button>
        <span className="app-brand">Zenith</span>
        <div className="nav-tabs" aria-label="Pages">
          <button
            type="button"
            aria-current={view === "chat" ? "page" : undefined}
            className={`nav-tab ${view === "chat" ? "is-active" : ""}`}
            onClick={() => setView("chat")}
          >
            Chat
          </button>
          <button
            type="button"
            aria-current={view === "agents" ? "page" : undefined}
            className={`nav-tab ${view === "agents" ? "is-active" : ""}`}
            onClick={() => setView("agents")}
          >
            Agents
          </button>
          <button
            type="button"
            aria-current={view === "loops" ? "page" : undefined}
            className={`nav-tab ${view === "loops" ? "is-active" : ""}`}
            onClick={() => setView("loops")}
          >
            Loops
          </button>
        </div>
        <div className="nav-utilities">
          <div
            className="theme-swatch-group"
            role="radiogroup"
            aria-label="Color theme"
          >
            {COLOR_THEMES.map((theme) => {
              const active = colorTheme === theme.id;
              const swatch =
                colorMode === "dark" ? theme.swatchDark : theme.swatchLight;
              return (
                <button
                  key={theme.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={`${theme.label} theme`}
                  title={`${theme.label} theme`}
                  className={`theme-swatch-btn ${active ? "is-active" : ""}`}
                  style={{ "--swatch": swatch }}
                  onClick={() => setColorTheme(theme.id)}
                />
              );
            })}
          </div>

          <div
            className="mode-toggle"
            role="group"
            aria-label="Color mode"
          >
            <button
              type="button"
              className={`mode-toggle-btn ${colorMode === "light" ? "is-active" : ""}`}
              aria-pressed={colorMode === "light"}
              title="Light mode"
              aria-label="Light mode"
              onClick={() => setColorMode("light")}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="8" cy="8" r="3" />
                <line x1="8" y1="1.5" x2="8" y2="3" />
                <line x1="8" y1="13" x2="8" y2="14.5" />
                <line x1="1.5" y1="8" x2="3" y2="8" />
                <line x1="13" y1="8" x2="14.5" y2="8" />
                <line x1="3.4" y1="3.4" x2="4.5" y2="4.5" />
                <line x1="11.5" y1="11.5" x2="12.6" y2="12.6" />
                <line x1="3.4" y1="12.6" x2="4.5" y2="11.5" />
                <line x1="11.5" y1="4.5" x2="12.6" y2="3.4" />
              </svg>
              <span>Light</span>
            </button>
            <button
              type="button"
              className={`mode-toggle-btn ${colorMode === "dark" ? "is-active" : ""}`}
              aria-pressed={colorMode === "dark"}
              title="Dark mode"
              aria-label="Dark mode"
              onClick={() => setColorMode("dark")}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M13.5 9.8A5.6 5.6 0 0 1 6.2 2.5a5.8 5.8 0 1 0 7.3 7.3Z" />
              </svg>
              <span>Dark</span>
            </button>
          </div>

          <span className="nav-status">
            <span
              className={`dot dot-${health.state}`}
              aria-label={`API ${health.state}`}
            />
            <span className="nav-status-label">
              {health.state === "ok"
                ? "API connected"
                : health.state === "checking"
                  ? "Checking API…"
                  : "API unreachable"}
            </span>
          </span>
        </div>
      </nav>

      {view === "agents" ? (
        <AgentsPage
          apiBase={apiBase}
          health={health}
          sidebarCollapsed={sidebarCollapsed}
        />
      ) : view === "loops" ? (
        <LoopPage
          apiBase={apiBase}
          health={health}
          sidebarCollapsed={sidebarCollapsed}
        />
      ) : (
        <div className={`app-shell ${sidebarCollapsed ? "is-sidebar-collapsed" : ""}`}>
          <aside className="sidebar" aria-label="Projects and sessions">
            <div className="sidebar-head">
              <h2>Library</h2>
              {libStatus === "ready" && (
                <button type="button" className="mini" onClick={startNewProject}>
                  New project
                </button>
              )}
            </div>
            {libStatus === "unknown" && (
              <p className="side-note">Connect the API to load projects.</p>
            )}
            {libStatus === "unavailable" && (
              <div className="side-note">
                <p>Project library unavailable on this backend.</p>
                <button type="button" className="mini" onClick={retryLibrary}>
                  Retry
                </button>
              </div>
            )}
            {libStatus === "ready" && projects.length === 0 && (
              <div className="side-note">
                <p>No projects yet.</p>
                <button type="button" className="mini" onClick={startNewProject}>
                  New project
                </button>
              </div>
            )}
            {libStatus === "ready" && projects.length > 0 && (
              <ul className="project-list">{projects.map(projectRow)}</ul>
            )}
          </aside>
    
          <div className="chat-shell">
            <header className="chat-header">
              <div>
                <h1>Zenith Chat</h1>
                <p className="subtitle">
                  <span
                    className={`dot dot-${health.state}`}
                    aria-label={`API ${health.state}`}
                  />
                  {health.state === "ok"
                    ? `Connected${health.agent ? ` · ${health.agent}` : ""}`
                    : health.state === "checking"
                      ? "Checking API…"
                      : "API unreachable"}
                </p>
                {libStatus === "ready" && activeProject && (
                  <p className="context" title="Current project and session">
                    {activeProject.name}
                    {activeSession ? ` / ${activeSession.name}` : " / no session yet"}
                  </p>
                )}
              </div>
              <button type="button" className="ghost" onClick={startNewChat}>
                New chat
              </button>
            </header>
    
            <section className="settings">
              <label>
                API base
                <input
                  value={apiBase}
                  onChange={(e) => setApiBase(e.target.value)}
                  onBlur={(e) => refreshHealth(e.target.value)}
                  placeholder="http://localhost:8081"
                  spellCheck={false}
                />
              </label>
              <details>
                <summary>Model overrides (optional)</summary>
                <div className="overrides">
                  <label>
                    Provider
                    <input
                      value={provider}
                      onChange={(e) => setProvider(e.target.value)}
                      placeholder="e.g. ollama"
                      spellCheck={false}
                    />
                  </label>
                  <label>
                    Model
                    <input
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="e.g. qwen3-coder:30b"
                      spellCheck={false}
                    />
                  </label>
                </div>
              </details>
            </section>
    
            <main ref={listRef} className="messages" aria-live="polite">
              {historyLoading && (
                <p className="history-note" role="status">
                  Loading conversation history…
                </p>
              )}
              {messages.length === 0 && !historyLoading && (
                <p className="empty">
                  {libStatus === "ready" && !activeProject ? (
                    "No projects yet — type below to start your first one."
                  ) : libStatus === "ready" && !activeSession ? (
                    "No sessions yet — type below to start one in this project."
                  ) : (
                    <>
                      Ask anything to start. Try <code>help</code> to see what
                      Zenith can do.
                    </>
                  )}
                </p>
              )}
              {messages.map((m, i) => (
                <article
                  key={i}
                  className={`msg msg-${m.role}${m.progress ? " msg-progress" : ""}`}
                >
                  {m.progress ? (
                    <div className="bubble progress">
                      <span>{m.content}</span>
                      {m.durationMs != null && (
                        <span className="elapsed">
                          {elapsedLabel(m.durationMs)}
                        </span>
                      )}
                    </div>
                  ) : (
                    <div className="bubble">
                      <p className="body">{m.content}</p>
                      {m.role === "assistant" &&
                        (m.provider || m.model || m.durationMs != null) && (
                          <p className="meta">
                            {[
                              m.durationMs != null
                                ? elapsedLabel(m.durationMs)
                                : null,
                              m.provider,
                              m.model,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </p>
                        )}
                      {m.actions && m.actions.length > 0 && (
                        <ul className="actions">
                          {m.actions.map((a, j) => (
                            <li key={j}>
                              <strong>{a.agent}</strong> — {a.status}
                              {a.detail ? `: ${a.detail}` : ""}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </article>
              ))}
              {sending &&
                progress &&
                (progress.sessionId == null ||
                  progress.sessionId === activeSessionId) &&
                progress.steps.map((step, j) => {
                  const isCurrent = j === progress.steps.length - 1;
                  return (
                    <article
                      key={`progress-${j}`}
                      className="msg msg-assistant msg-progress"
                    >
                      <div
                        className={`bubble progress${isCurrent ? " is-current" : ""}`}
                      >
                        {isCurrent && (
                          <span className="pulse-dot" aria-hidden="true" />
                        )}
                        <span>{step.label}</span>
                        <span className="elapsed" aria-live="off">
                          {elapsedLabel(
                            stageElapsedMs(
                              progress.steps,
                              j,
                              now - progress.startedAt,
                            ),
                          )}
                        </span>
                      </div>
                    </article>
                  );
                })}
              {sending &&
                preview?.text?.trim() &&
                (preview.sessionId == null ||
                  preview.sessionId === activeSessionId) && (
                  <article className="msg msg-assistant msg-preview">
                    <div className="bubble preview">
                      <div className="preview-head">
                        <span className="pulse-dot" aria-hidden="true" />
                        <span>Model response</span>
                        <span className="preview-hint">
                          {preview.text.startsWith("…")
                            ? "showing tail"
                            : "live preview"}
                        </span>
                      </div>
                      <pre
                        className="preview-text"
                        ref={previewRef}
                        tabIndex={0}
                        data-truncated={
                          preview.text.startsWith("…") ? "true" : undefined
                        }
                      >
                        {preview.text}
                      </pre>
                    </div>
                  </article>
                )}
            </main>
    
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
    
            <form className="composer" onSubmit={send}>
              <textarea
                rows={3}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    !e.ctrlKey &&
                    !e.metaKey &&
                    !e.altKey &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    if (!sending && input.trim() && !historyLoading) {
                      void send(e);
                    }
                  }
                }}
                placeholder={
                  historyLoading
                    ? "Loading history…"
                    : "Type a message… (Enter to send, Shift+Enter for new line)"
                }
                aria-label="Chat message"
              />
              {sending ? (
                <button
                  type="button"
                  className="stop"
                  onClick={cancelSend}
                  title="Stop waiting for this reply"
                >
                  Stop
                </button>
              ) : (
                <button type="submit" disabled={!input.trim() || historyLoading}>
                  Send
                </button>
              )}
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
