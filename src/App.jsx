import { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelChatTask,
  checkHealth,
  createProject,
  createSession,
  getClientId,
  getDefaultApiBase,
  deleteProject,
  listProjects,
  listTaskResult,
  listSessionMessages,
  listSessionTurns,
  listSessions,
  renameProject,
  renameSession,
  saveClientSettings,
  streamChat,
} from "./api.js";
import AgentsPage from "./AgentsPage.jsx";
import AuditHistoryDrawer from "./AuditHistory.jsx";
import FullscreenViewer from "./FullscreenViewer.jsx";
import LoopPage from "./LoopPage.jsx";
import TaskGraph from "./TaskGraph.jsx";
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

function newSessionId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `session-${Date.now()}`;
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

/** How many sent messages the composer keeps for ArrowUp/ArrowDown recall. */
const HISTORY_LIMIT = 200;

/** Keeps only the tail of streamed text so the preview never grows unbounded. */
function trimPreview(text) {
  if (text.length <= PREVIEW_LIMIT) return text;
  return `…${text.slice(text.length - PREVIEW_LIMIT)}`;
}

/** Pretty-prints stored JSON replies; returns non-JSON text untouched. */
function prettyJson(text) {
  if (!text) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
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

/** Display text of one bubble group: the summary replaces the live text. */
function bubbleDisplay(group) {
  const text = group.summary ?? group.text;
  return text.trim() || "(empty reply)";
}

/**
 * Turns one turn's bubble snapshot into reply bubbles ordered by index.
 * Loader groups resolve to their summary; Preview groups keep their title
 * as the bubble header over the summary (or the live text when unfinished).
 */
function bubblesToMessages(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.groups)) return [];
  return snapshot.groups.map((group) => ({
    role: "assistant",
    // A finished group shows its summary with no title header.
    ...(group.title && group.summary == null ? { title: group.title } : {}),
    content: bubbleDisplay(group),
    taskId: group.taskId ?? null,
  }));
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
    taskId: row.taskId || null,
    createdAt: row.createdAt || null,
    ...(elapsedMs != null ? { durationMs: elapsedMs } : {}),
  };
}

/** Human-readable local datetime for a stored ISO timestamp, or "". */
function displayDateTime(iso) {
  if (!iso) return "";
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? "" : at.toLocaleString();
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
      messages.push({
        role: "user",
        content: body || "(empty message)",
        createdAt: row.createdAt || null,
      });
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
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);
  const settingsMenuRef = useRef(null);
  const settingsTriggerRef = useRef(null);
  const [apiBase, setApiBase] = useState(getDefaultApiBase());
  const [health, setHealth] = useState({ state: "checking", agent: "" });
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  // Sent-message history for composer recall: null index means editing the
  // live draft; otherwise it points at the entry being previewed.
  const historyRef = useRef([]);
  const historyIndexRef = useRef(null);
  const draftRef = useRef("");
  const [copiedKey, setCopiedKey] = useState(null);
  const copyTimerRef = useRef(null);
  const [sending, setSending] = useState(false);
  const [fallbackSessionId, setFallbackSessionId] = useState(newSessionId);
  // v2 generates the project id server-side and returns it in the
  // X-Project-Id header; adopted after the first turn so follow-ups stay
  // in the same conversation scope.
  const [fallbackProjectId, setFallbackProjectId] = useState(null);
  const [error, setError] = useState("");
  const [libStatus, setLibStatus] = useState("unknown");
  const [projects, setProjects] = useState([]);
  const [sessionsByProject, setSessionsByProject] = useState({});
  const [activeProjectId, setActiveProjectId] = useState(null);
  const [activeSessionId, setActiveSessionId] = useState(null);
  const [editing, setEditing] = useState(null);
  const [historyProject, setHistoryProject] = useState(null);
  const [, setProgress] = useState(null);
  const [preview, setPreview] = useState(null);
  const [liveBubbles, setLiveBubbles] = useState(null);
  const [waiting, setWaiting] = useState(null);
  const [nowMs, setNowMs] = useState(0);

  useEffect(() => {
    if (!waiting) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [waiting]);
  const [showNewProject, setShowNewProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectRoot, setNewProjectRoot] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectPendingDelete, setProjectPendingDelete] = useState(null);
  const [deletingProject, setDeletingProject] = useState(false);
  const [selectedMessage, setSelectedMessage] = useState(null);
  const [selectedLiveKey, setSelectedLiveKey] = useState(null);
  const [showFullMessage, setShowFullMessage] = useState(false);
  const [fullMessageText, setFullMessageText] = useState("");
  const [fullScreenMessage, setFullScreenMessage] = useState(false);
  const [fullMessageTaskId, setFullMessageTaskId] = useState("");
  const [fullMessageLoading, setFullMessageLoading] = useState(false);
  const [fullMessageError, setFullMessageError] = useState("");
  const [historyLoading, setHistoryLoading] = useState(false);
  const [showApiSettings, setShowApiSettings] = useState(false);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const listRef = useRef(null);
  const previewRef = useRef(null);
  const composerRef = useRef(null);
  const composerInputRef = useRef(null);
  const transcripts = useRef({});
  const messagesRef = useRef([]);
  const apiBaseRef = useRef(apiBase);
  const activeProjectIdRef = useRef(activeProjectId);
  const activeSessionIdRef = useRef(activeSessionId);
  const historyRequestRef = useRef(0);
  // One in-flight SSE stream per session: sessionId -> { controller, startedAt }.
  // The controller map serves event handlers; streamKeys mirrors its keys for
  // render, since refs must not be read during render.
  const streamsRef = useRef(new Map());
  const [streamKeys, setStreamKeys] = useState([]);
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
    if (!settingsMenuOpen) return undefined;
    const handlePointerDown = (event) => {
      if (settingsMenuRef.current && !settingsMenuRef.current.contains(event.target)) {
        setSettingsMenuOpen(false);
      }
    };
    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        setSettingsMenuOpen(false);
        settingsTriggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [settingsMenuOpen]);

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

  // Reports this source client to the server settings row: device, browser,
  // OS, and theme. Best-effort; the app works fully offline without it.
  const reportClient = useCallback(
    async (base, theme, mode) => {
      const clientId = getClientId();
      if (!clientId) return;
      try {
        const ua = window.navigator?.userAgent ?? "";
        const mobile = /Mobi|Android|iPhone|iPad/i.test(ua);
        const browser = /Edg\//i.test(ua)
          ? "Edge"
          : /Chrome\//i.test(ua)
            ? "Chrome"
            : /Firefox\//i.test(ua)
              ? "Firefox"
              : /Safari\//i.test(ua)
                ? "Safari"
                : "Other";
        const os = /Windows/i.test(ua)
          ? "Windows"
          : /Mac OS/i.test(ua)
            ? "macOS"
            : /Android/i.test(ua)
              ? "Android"
              : /iPhone|iPad|iOS/i.test(ua)
                ? "iOS"
                : /Linux/i.test(ua)
                  ? "Linux"
                  : "Other";
        await saveClientSettings(base, clientId, {
          device: mobile ? "Mobile" : "Desktop",
          browser,
          os,
          theme: mode ? `${theme}/${mode}` : theme,
          userAgent: ua,
        });
      } catch {
        // Server unreachable; local state stays authoritative.
      }
    },
    [],
  );

  useEffect(() => {
    void reportClient(apiBase, colorTheme, colorMode);
  }, [reportClient, apiBase, colorTheme, colorMode]);

  useEffect(() => {
    // Escape closes a bubble selection, unless the user is typing or a
    // modal owns the keystroke (each modal handles Escape itself).
    const onKeyDown = (event) => {
      if (event.key !== "Escape") return;
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (document.querySelector(".loop-modal-backdrop")) return;
      setSelectedMessage(null);
      setSelectedLiveKey(null);
    };
    // A click outside any bubble also clears the selection; clicks inside
    // a bubble are handled by that bubble's own toggle.
    const onClick = (event) => {
      if (event.target instanceof Element && event.target.closest(".msg")) return;
      setSelectedMessage(null);
      setSelectedLiveKey(null);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("click", onClick);
    };
  }, []);

  useEffect(() => {
    if (view !== "chat") return;
    const hasContent =
      messages.length > 0 ||
      Boolean(sending) ||
      Boolean(liveBubbles) ||
      Boolean(waiting) ||
      Boolean(preview?.text?.trim());
    if (!hasContent) return;

    const rafId = window.requestAnimationFrame(() => {
      const listEl = listRef.current;
      if (listEl) {
        listEl.scrollTop = listEl.scrollHeight;
      }
      setShowScrollDown(false);
      const composerEl = composerRef.current;
      if (composerEl) {
        const rect = composerEl.getBoundingClientRect();
        if (rect.bottom > window.innerHeight || rect.top < 0) {
          composerEl.scrollIntoView({ block: "end" });
        }
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [view, messages, sending, liveBubbles, waiting, preview]);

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

  /** True when this conversation owns a stream that is still running. */
  function isStreamingSession(sessionId) {
    return Boolean(sessionId) && streamKeys.includes(sessionId);
  }

  /** Registers a session stream in both the handler map and the render mirror. */
  function trackStream(key, entry) {
    streamsRef.current.set(key, entry);
    setStreamKeys(Array.from(streamsRef.current.keys()));
  }

  /** Drops a session stream from both the handler map and the render mirror. */
  function untrackStream(key) {
    streamsRef.current.delete(key);
    setStreamKeys(Array.from(streamsRef.current.keys()));
  }

  /** Session the composer acts for: the active one, or the fallback scope without the library. */
  function composerSessionId() {
    return activeSessionId ?? fallbackSessionId;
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
    setSelectedMessage(null);
    setSelectedLiveKey(null);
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
    setSelectedMessage(null);
    setSelectedLiveKey(null);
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

  async function cancelSend() {
    const key = composerSessionId();
    const stream = streamsRef.current.get(key);
    // The stop button must kill the run, not just our view of it: disconnects
    // no longer cancel server-side, so ask for cancellation first and always
    // close the local stream afterwards.
    try {
      if (stream?.taskId) await cancelChatTask(apiBaseRef.current, stream.taskId);
    } catch {
      // Fall through to aborting the local stream below.
    } finally {
      stream?.controller.abort();
    }
  }

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  async function copyText(text, key) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        // Fallback for non-secure contexts without the async API.
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // Clipboard unavailable: leave the button unchanged.
    }
  }

  async function send(e) {
    e.preventDefault();
    const text = input.trim();
    if (!text || historyLoading) return;
    const known = historyRef.current;
    if (known[known.length - 1] !== text) {
      historyRef.current = [...known.slice(-(HISTORY_LIMIT - 1)), text];
    }
    historyIndexRef.current = null;
    draftRef.current = "";
    setError("");
    setInput("");
    setSelectedMessage(null);
    setSelectedLiveKey(null);
    const startedAt = Date.now();
    let streamSessionId = null;
    let previewText = "";
    let previewPaintedAt = 0;
    let bubblesSnapshot = null;
    let bubblesPaintedAt = 0;
    setPreview(null);
    setLiveBubbles(null);
    setWaiting({ sessionId: activeSessionIdRef.current ?? null, startedAt: Date.now() });
    setNowMs(Date.now());
    setProgress({
      startedAt,
      sessionId: activeSessionIdRef.current ?? null,
    });
    const controller = new AbortController();
    let registeredKey = null;
    let registeredTag = null;
    try {
      const base = apiBaseRef.current;
      const payload = { message: text };
      let target = null;
      if (libStatus === "ready") {
        target = await ensureTarget(base);
        payload.projectId = target.projectId;
        payload.sessionId = target.sessionId;
      } else {
        // Without the project library the v2 ids live only in the stream
        // response headers; reuse the adopted ones so turns share one scope.
        if (fallbackProjectId) payload.projectId = fallbackProjectId;
        payload.sessionId = fallbackSessionId;
      }
      // Tag the in-flight stream with its session so live progress bubbles
      // only show on that conversation, wherever the user navigates.
      streamSessionId = target?.sessionId ?? null;
      setProgress({ startedAt, sessionId: streamSessionId });
      setWaiting({ sessionId: streamSessionId, startedAt: Date.now() });
      setNowMs(Date.now());

      // One stream per session: a second send in the same session is a no-op
      // (its composer shows Stop), while other sessions send freely.
      const streamKey = streamSessionId ?? fallbackSessionId;
      if (streamsRef.current.has(streamKey)) {
        setProgress((prev) => (prev?.sessionId === streamSessionId ? null : prev));
        setWaiting((prev) => (prev?.sessionId === streamSessionId ? null : prev));
        return;
      }
      trackStream(streamKey, { controller, startedAt });
      registeredKey = streamKey;
      registeredTag = streamSessionId;
      setSending(true);

      // If the user moved elsewhere while the target was being created, keep
      // the user bubble with its own session instead of the visible one.
      const ownedByVisible =
        !streamSessionId || activeSessionIdRef.current === streamSessionId;
      const prior = ownedByVisible
        ? messagesRef.current
        : transcripts.current[streamSessionId] || [];
      const withUser = [
        ...prior,
        { role: "user", content: text, createdAt: new Date().toISOString() },
      ];
      if (streamSessionId) transcripts.current[streamSessionId] = withUser;
      if (ownedByVisible) {
        messagesRef.current = withUser;
        setMessages(withUser);
      }

      // v2 answers every chat POST (including /api/chat itself) with the
      // same text/event-stream of raw model slices, closed by the server
      // when the message completes — no result envelope to wait for. Slices
      // may carry bubble groups; those render as their own live messages.
      // The waiting bubble shows until the first real content arrives,
      // then the live ticker/bubbles take over.
      let firstData = false;
      const markFirstData = () => {
        if (!firstData) {
          firstData = true;
          setWaiting(null);
        }
      };
      const data = await streamChat(base, payload, {
        signal: controller.signal,
        onHeaders: (session) => {
          const tracked = streamsRef.current.get(streamKey);
          if (tracked) trackStream(streamKey, { ...tracked, taskId: session?.taskId ?? null });
        },
        onChunk: (chunk) => {
          markFirstData();
          previewText = trimPreview(previewText + chunk);
          // Tokens can arrive very fast; repaint at most every ~80ms.
          const nowMs = Date.now();
          if (nowMs - previewPaintedAt > 80) {
            previewPaintedAt = nowMs;
            setPreview({ text: previewText, sessionId: streamSessionId });
          }
        },
        onBubbles: (snapshot) => {
          if (snapshot?.groups?.length > 0 || snapshot?.plain?.trim()) {
            markFirstData();
          }
          bubblesSnapshot = snapshot;
          const nowMs = Date.now();
          if (nowMs - bubblesPaintedAt > 80) {
            bubblesPaintedAt = nowMs;
            setLiveBubbles({ snapshot, sessionId: streamSessionId });
          }
        },
      });
      if (!target) {
        // Adopt server-generated ids so the next turn stays in this scope.
        if (data.projectId && data.projectId !== fallbackProjectId) {
          setFallbackProjectId(data.projectId);
        }
        if (data.sessionId && data.sessionId !== fallbackSessionId) {
          setFallbackSessionId(data.sessionId);
        }
      }
      setProgress(null);
      setPreview(null);
      setLiveBubbles(null);

      const durationMs = Date.now() - startedAt;
      const finishedAt = new Date().toISOString();
      const bubbleMessages = bubblesToMessages(bubblesSnapshot).map((m) => ({
        ...m,
        // Prefer the producing run's id stamped on the group; the turn id covers the untagged
        // reply and pre-stamp groups without one.
        taskId: m.taskId || data.taskId || null,
        createdAt: finishedAt,
      }));
      const withReply = [...withUser, ...bubbleMessages];
      // Untagged stream text stays its own reply; without any content at
      // all the turn keeps the empty placeholder instead of vanishing.
      const untagged = data.reply.trim();
      if (untagged || bubbleMessages.length === 0) {
        withReply.push({
          role: "assistant",
          content: untagged || "(empty reply)",
          actions: [],
          provider: "",
          model: "",
          durationMs,
          taskId: data.taskId || null,
          createdAt: finishedAt,
        });
      }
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
      // Clear only this stream's visible slots; another session may be live.
      // The registry key and the slot tag differ in fallback scope, where the
      // tag stays null while the key is the adopted fallback session id.
      if (registeredKey != null) {
        untrackStream(registeredKey);
        setSending(streamsRef.current.size > 0);
        setProgress((prev) => (prev?.sessionId === registeredTag ? null : prev));
        setPreview((prev) => (prev?.sessionId === registeredTag ? null : prev));
        setLiveBubbles((prev) => (prev?.sessionId === registeredTag ? null : prev));
        setSelectedLiveKey(null);
        setWaiting((prev) => (prev?.sessionId === registeredTag ? null : prev));
      }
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
      setFallbackSessionId(newSessionId());
      setFallbackProjectId(null);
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

  function startNewProject() {
    setError("");
    setNewProjectName("");
    setNewProjectRoot("");
    setShowNewProject(true);
  }

  async function confirmNewProject(e) {
    e.preventDefault();
    if (creatingProject) return;
    setCreatingProject(true);
    setError("");
    selectionRef.current += 1;
    try {
      const base = apiBaseRef.current;
      const rootFolder = newProjectRoot.trim();
      const project = await createProject(
        base,
        newProjectName.trim(),
        rootFolder || undefined,
      );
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
      setShowNewProject(false);
    } catch (err) {
      setError(err.message || "Could not create a project.");
    } finally {
      setCreatingProject(false);
    }
  }

  async function openFullMessage(taskId) {
    setShowFullMessage(true);
    setFullMessageLoading(true);
    setFullMessageError("");
    setFullMessageText("");
    setFullMessageTaskId(taskId || "");
    try {
      const body = await listTaskResult(apiBaseRef.current, taskId);
      const raw = body && typeof body.result === "string" ? body.result : "";
      setFullMessageText(prettyJson(raw));
    } catch (err) {
      setFullMessageError(err.message || "Could not load the full message.");
    } finally {
      setFullMessageLoading(false);
    }
  }

  async function confirmDeleteProject() {
    const target = projectPendingDelete;
    if (!target || deletingProject) return;
    setDeletingProject(true);
    setError("");
    const doomedSessions = sessionsByProject[target.id] || [];
    const remaining = projects.filter((p) => p.id !== target.id);
    try {
      await deleteProject(apiBaseRef.current, target.id);
      setProjects(remaining);
      setSessionsByProject((prev) => {
        const next = { ...prev };
        delete next[target.id];
        return next;
      });
      if (editing?.id === target.id) setEditing(null);
      setProjectPendingDelete(null);
      if (activeProjectIdRef.current === target.id) {
        const fallback = remaining[0];
        if (fallback) {
          await selectProject(fallback.id, apiBaseRef.current);
        } else {
          historyRequestRef.current += 1;
          setHistoryLoading(false);
          setActiveProjectId(null);
          setActiveSessionId(null);
          activeProjectIdRef.current = null;
          activeSessionIdRef.current = null;
          setMessages([]);
          messagesRef.current = [];
        }
        for (const session of doomedSessions) delete transcripts.current[session.id];
      }
    } catch (err) {
      setError(err.message || "Could not delete this project.");
    } finally {
      setDeletingProject(false);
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
    const projectTitle = project.rootFolder
      ? `${project.name} — ${project.rootFolder}`
      : project.name;
    return (
      <li key={project.id} className={isActive ? "is-active" : ""}>
        {isEditing ? (
          renameForm("project", project.id, project.name)
        ) : (
          <div className="row">
            <button
              type="button"
              className="row-name"
              title={projectTitle}
              onClick={() => void selectProject(project.id, apiBaseRef.current)}
            >
              {project.name}
            </button>
            <div className="row-actions">
              <button
                type="button"
                className="row-icon-btn"
                aria-label={`Rename project ${project.name}`}
                title="Rename project"
                onClick={() =>
                  setEditing({ kind: "project", id: project.id, value: project.name })
                }
              >
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M11.5 2.5a1.4 1.4 0 0 1 2 2L5.2 12.8 2.2 13.8l1-3Z" />
                </svg>
              </button>
              <button
                type="button"
                className="row-icon-btn"
                aria-label={`History of project ${project.name}`}
                title="Project history"
                onClick={() => setHistoryProject(project)}
              >
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="8" cy="8" r="5.8" />
                  <polyline points="8 4.8 8 8.2 10.4 9.6" />
                </svg>
              </button>
              <button
                type="button"
                className="row-icon-btn is-danger"
                aria-label={`Delete project ${project.name}`}
                title="Delete project"
                onClick={() => {
                  setError("");
                  setProjectPendingDelete(project);
                }}
              >
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2.8 4.2h10.4M6.2 4.2V2.7h3.6v1.5M4.4 4.2l.6 9.1h6l.6-9.1" />
                </svg>
              </button>
            </div>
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
                      <div className="row-actions">
                        <button
                          type="button"
                          className="row-icon-btn"
                          aria-label={`Rename session ${session.name}`}
                          title="Rename session"
                          onClick={() =>
                            setEditing({
                              kind: "session",
                              id: session.id,
                              value: session.name,
                            })
                          }
                        >
                          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M11.5 2.5a1.4 1.4 0 0 1 2 2L5.2 12.8 2.2 13.8l1-3Z" />
                          </svg>
                        </button>
                      </div>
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
        <span className="nav-divider" aria-hidden="true" />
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
          <button
            type="button"
            aria-current={view === "graph" ? "page" : undefined}
            className={`nav-tab ${view === "graph" ? "is-active" : ""}`}
            onClick={() => setView("graph")}
          >
            Task Graph
          </button>
        </div>
        <div className="nav-utilities">
          <span className="nav-status" title={
            health.state === "ok"
              ? "API connected"
              : health.state === "checking"
                ? "Checking API…"
                : "API unreachable"
          }>
            <span
              className={`dot dot-${health.state}`}
              aria-label={`API ${health.state}`}
            />
            <span className="nav-status-label">
              {health.state === "ok"
                ? "Connected"
                : health.state === "checking"
                  ? "Checking…"
                  : "Unreachable"}
            </span>
          </span>

          <span className="nav-divider" aria-hidden="true" />

          <div className="nav-settings-wrap" ref={settingsMenuRef}>
            <button
              ref={settingsTriggerRef}
              type="button"
              className={`nav-settings-trigger${settingsMenuOpen ? " is-open" : ""}`}
              aria-expanded={settingsMenuOpen}
              aria-haspopup="dialog"
              aria-label="Settings"
              title="Settings"
              onClick={() => setSettingsMenuOpen((value) => !value)}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="8" cy="8" r="2.2" />
                <path d="M13.2 9.9a1 1 0 0 0 .2 1.1l.05.05a1.2 1.2 0 1 1-1.7 1.7l-.05-.05a1 1 0 0 0-1.1-.2 1 1 0 0 0-.6.92V13.6a1.2 1.2 0 1 1-2.4 0v-.06a1 1 0 0 0-.65-.92 1 1 0 0 0-1.1.2l-.05.05a1.2 1.2 0 1 1-1.7-1.7l.05-.05a1 1 0 0 0 .2-1.1 1 1 0 0 0-.92-.6H2.4a1.2 1.2 0 1 1 0-2.4h.06a1 1 0 0 0 .92-.65 1 1 0 0 0-.2-1.1l-.05-.05a1.2 1.2 0 1 1 1.7-1.7l.05.05a1 1 0 0 0 1.1.2h.05a1 1 0 0 0 .6-.92V2.4a1.2 1.2 0 1 1 2.4 0v.06a1 1 0 0 0 .6.92 1 1 0 0 0 1.1-.2l.05-.05a1.2 1.2 0 1 1 1.7 1.7l-.05.05a1 1 0 0 0-.2 1.1v.05a1 1 0 0 0 .92.6h.06a1.2 1.2 0 1 1 0 2.4h-.06a1 1 0 0 0-.92.6Z" />
              </svg>
              <span className="nav-settings-trigger-label">Settings</span>
              <svg
                className="nav-settings-chevron"
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <polyline points="4 6 8 10 12 6" />
              </svg>
            </button>

            {settingsMenuOpen && (
              <div
                className="settings-menu"
                role="dialog"
                aria-label="Settings"
              >
                <div className="settings-menu-head">Settings</div>

                <div className="settings-menu-section">
                  <div className="settings-menu-label">Appearance</div>
                  <div className="mode-toggle settings-menu-mode" role="group" aria-label="Color mode">
                    <button
                      type="button"
                      className={`mode-toggle-btn ${colorMode === "light" ? "is-active" : ""}`}
                      aria-pressed={colorMode === "light"}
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

                  <div
                    className="settings-theme-list"
                    role="radiogroup"
                    aria-label="Accent theme"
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
                          className={`settings-theme-item${active ? " is-active" : ""}`}
                          onClick={() => setColorTheme(theme.id)}
                        >
                          <span
                            className="settings-theme-swatch"
                            style={{ "--swatch": swatch }}
                            aria-hidden="true"
                          />
                          <span className="settings-theme-name">{theme.label}</span>
                          {active && (
                            <svg
                              className="settings-theme-check"
                              width="13"
                              height="13"
                              viewBox="0 0 16 16"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <polyline points="3.5 8.5 6.5 11.5 12.5 4.8" />
                            </svg>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="settings-menu-divider" aria-hidden="true" />

                <div className="settings-menu-section">
                  <label className="settings-menu-label" htmlFor="nav-settings-api-base">
                    Connection
                  </label>
                  <div className="settings-menu-row">
                    <input
                      id="nav-settings-api-base"
                      className="settings-menu-input"
                      value={apiBase}
                      onChange={(e) => setApiBase(e.target.value)}
                      onBlur={(e) => refreshHealth(e.target.value)}
                      placeholder="http://localhost:8081"
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="mini"
                      onClick={() => void refreshHealth(apiBase)}
                    >
                      Check
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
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
      ) : view === "graph" ? (
        <TaskGraph apiBase={apiBase} health={health} />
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
              <div className="chat-header-main">
                <h1 title={activeProject ? activeProject.name : "Zenith Chat"}>
                  {activeProject ? activeProject.name : "Zenith Chat"}
                </h1>
                <div className="chat-header-meta">
                  <span className="chat-header-status">
                    <span
                      className={`dot dot-${health.state}`}
                      aria-label={`API ${health.state}`}
                    />
                    <span>
                      {health.state === "ok"
                        ? `Connected${health.agent ? ` · ${health.agent}` : ""}`
                        : health.state === "checking"
                          ? "Checking API…"
                          : "API unreachable"}
                    </span>
                  </span>
                  {libStatus === "ready" && activeProject && (
                    <>
                      <span className="chat-header-sep" aria-hidden="true">·</span>
                      <span
                        className="chat-header-session"
                        title={activeSession ? activeSession.name : "No session yet"}
                      >
                        {activeSession ? activeSession.name : "New session"}
                      </span>
                    </>
                  )}
                  {libStatus === "ready" && activeProject?.rootFolder && (
                    <>
                      <span className="chat-header-sep" aria-hidden="true">·</span>
                      <span
                        className="chat-header-path mono"
                        title={activeProject.rootFolder}
                        aria-label={`Project root folder: ${activeProject.rootFolder}`}
                      >
                        {activeProject.rootFolder}
                      </span>
                    </>
                  )}
                </div>
              </div>
              <div className="chat-header-actions">
                <button
                  type="button"
                  className={`ghost chat-header-btn${showApiSettings ? " is-active" : ""}${health.state === "down" ? " is-alert" : ""}`}
                  aria-expanded={showApiSettings}
                  onClick={() => setShowApiSettings((value) => !value)}
                  title="Configure API endpoint"
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <line x1="2" y1="5" x2="14" y2="5" />
                    <line x1="2" y1="11" x2="14" y2="11" />
                    <circle cx="5.5" cy="5" r="1.6" fill="var(--bg-surface)" />
                    <circle cx="10.5" cy="11" r="1.6" fill="var(--bg-surface)" />
                  </svg>
                  <span>API settings</span>
                </button>
                <button type="button" className="primary chat-header-btn" onClick={startNewChat}>
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
                    <path d="M8 3.2v9.6M3.2 8h9.6" />
                  </svg>
                  <span>New chat</span>
                </button>
              </div>
            </header>

            {showApiSettings && (
              <section className="settings" aria-label="API connection settings">
                <label htmlFor="chat-api-base">API base</label>
                <div className="settings-row">
                  <input
                    id="chat-api-base"
                    value={apiBase}
                    onChange={(e) => setApiBase(e.target.value)}
                    onBlur={(e) => refreshHealth(e.target.value)}
                    placeholder="http://localhost:8081"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="mini"
                    onClick={() => void refreshHealth(apiBase)}
                  >
                    Check
                  </button>
                </div>
              </section>
            )}

            <div className="messages-wrap">
              <main
                ref={listRef}
                className="messages"
                aria-live="polite"
                onScroll={(event) => {
                  const el = event.currentTarget;
                  const awayFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight > 120;
                  setShowScrollDown((prev) => (prev === awayFromBottom ? prev : awayFromBottom));
                }}
              >
                {historyLoading && (
                  <p className="history-note" role="status">
                    Loading conversation history…
                  </p>
                )}
                {messages.length === 0 && !historyLoading && (
                  <div className="empty-state">
                    <h2>
                      {libStatus === "ready" && !activeProject
                        ? "Start your first project"
                        : libStatus === "ready" && !activeSession
                          ? `Ready in ${activeProject.name}`
                          : "Ready when you are"}
                    </h2>
                    <p className="empty-desc">
                      {libStatus === "ready" && !activeProject
                        ? "Send a prompt below to create a project and begin chatting."
                        : libStatus === "ready" && !activeSession
                          ? "Send a message below to start a new session, or try a starter."
                          : "Ask anything about your workspace, or pick a prompt starter below."}
                    </p>
                    <div className="starter-list">
                      {[
                        { label: "See what Zenith can do", prompt: "help" },
                        { label: "Summarize this project", prompt: "Summarize the structure and key files in this project." },
                        { label: "Plan next task", prompt: "Help me break down the next implementation step for this project." },
                      ].map((item) => (
                        <button
                          key={item.label}
                          type="button"
                          className="starter-btn"
                          onClick={() => {
                            setInput(item.prompt);
                            composerInputRef.current?.focus();
                          }}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              {messages.map((m, i) => {
                const selected = selectedMessage === m;
                const selectable = !m.progress;
                const copyId = `msg-${i}-copy`;
                const isCopied = copiedKey === copyId;
                const sentLabel = displayDateTime(m.createdAt);
                return (
                  <article
                    key={i}
                    className={`msg msg-${m.role}${m.progress ? " msg-progress" : ""}${selected ? " is-selected" : ""}${selectable ? " msg-selectable" : ""}`}
                    onClick={
                      selectable
                        ? () => {
                            if (window.getSelection?.()?.toString()) return;
                            setSelectedLiveKey(null);
                            setSelectedMessage(selected ? null : m);
                          }
                        : undefined
                    }
                    tabIndex={selectable ? 0 : undefined}
                    aria-expanded={selectable ? selected : undefined}
                    onKeyDown={
                      selectable
                        ? (event) => {
                            if (event.target !== event.currentTarget) return;
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              setSelectedLiveKey(null);
                              setSelectedMessage(selected ? null : m);
                            }
                          }
                        : undefined
                    }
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
                      <div className="msg-bubble-row">
                        <div className="bubble">
                          {m.title && <h4 className="bubble-title">{m.title}</h4>}
                          <p className="body">{m.content}</p>
                          {m.role === "assistant" && (m.provider || m.model) && (
                            <p className="meta">
                              {[m.provider, m.model].filter(Boolean).join(" · ")}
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
                        <button
                          type="button"
                          className={`msg-quick-copy${isCopied ? " is-copied" : ""}`}
                          aria-label={isCopied ? "Copied message" : "Copy message"}
                          title={isCopied ? "Copied!" : "Copy message"}
                          onClick={(event) => {
                            event.stopPropagation();
                            void copyText(m.content ?? "", copyId);
                          }}
                        >
                          {isCopied ? (
                            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <polyline points="3.5 8.5 6.5 11.5 12.5 4.5" />
                            </svg>
                          ) : (
                            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
                              <path d="M10.5 3.5V2.8A1.3 1.3 0 0 0 9.2 1.5H2.8A1.3 1.3 0 0 0 1.5 2.8v6.4a1.3 1.3 0 0 0 1.3 1.3h.7" />
                            </svg>
                          )}
                        </button>
                      </div>
                    )}
                    {selected && !m.progress && (
                      <div
                        className="bubble-detail"
                        onClick={(event) => event.stopPropagation()}
                      >
                        <button
                          type="button"
                          className={`mini bubble-detail-btn${isCopied ? " is-copied" : ""}`}
                          onClick={() => void copyText(m.content ?? "", copyId)}
                        >
                          {isCopied ? "Copied!" : "Copy"}
                        </button>
                        {m.role !== "user" && m.durationMs != null && (
                          <span className="bubble-detail-meta">
                            <span className="detail-label">Took</span>{" "}
                            <span className="tabular">{elapsedLabel(m.durationMs)}</span>
                          </span>
                        )}
                        {sentLabel && (
                          <span className="bubble-detail-meta tabular" title={sentLabel}>
                            {sentLabel}
                          </span>
                        )}
                        {m.role !== "user" && (
                          m.taskId ? (
                            <button
                              type="button"
                              className="mini bubble-detail-btn"
                              onClick={() => void openFullMessage(m.taskId)}
                            >
                              View full message
                            </button>
                          ) : (
                            <span className="muted">Full text unavailable for this turn.</span>
                          )
                        )}
                        <button
                          type="button"
                          className="bubble-detail-close"
                          aria-label="Clear selection"
                          title="Deselect (Esc)"
                          onClick={() => setSelectedMessage(null)}
                        >
                          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                            <path d="M4 4l8 8M12 4l-8 8" />
                          </svg>
                        </button>
                      </div>
                    )}
                  </article>
                );
              })}
              {sending &&
                liveBubbles?.snapshot?.groups?.length > 0 &&
                (liveBubbles.sessionId == null ||
                  liveBubbles.sessionId === activeSessionId) &&
                liveBubbles.snapshot.groups.map((group) => {
                  const liveKey = `bubble-${group.index}`;
                  const liveSelected = selectedLiveKey === liveKey;
                  const liveSelectable = group.complete === true;
                  const liveCopyId = `live-${group.index}-copy`;
                  const liveIsCopied = copiedKey === liveCopyId;
                  return (
                    <article
                      key={liveKey}
                      className={`msg msg-assistant${liveSelected ? " is-selected" : ""}${liveSelectable ? " msg-selectable" : ""}`}
                      onClick={
                        liveSelectable
                          ? () => {
                              if (window.getSelection?.()?.toString()) return;
                              setSelectedMessage(null);
                              setSelectedLiveKey(liveSelected ? null : liveKey);
                            }
                          : undefined
                      }
                      tabIndex={liveSelectable ? 0 : undefined}
                      aria-expanded={liveSelectable ? liveSelected : undefined}
                      onKeyDown={
                        liveSelectable
                          ? (event) => {
                              if (event.target !== event.currentTarget) return;
                              if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                setSelectedMessage(null);
                                setSelectedLiveKey(liveSelected ? null : liveKey);
                              }
                            }
                          : undefined
                      }
                    >
                      {group.type === "Loader" && !group.complete ? (
                        <div className="bubble progress is-current">
                          <span className="pulse-dot" aria-hidden="true" />
                          <span>{group.text.trim() || "Working…"}</span>
                        </div>
                      ) : group.type === "Preview" && !group.complete ? (
                        <div className="bubble preview">
                          <div className="preview-head">
                            <span className="pulse-dot" aria-hidden="true" />
                            <span>{group.title || "Preview"}</span>
                            <span className="preview-hint">live preview</span>
                          </div>
                          <pre className="preview-text">
                            {trimPreview(group.text) || "…"}
                          </pre>
                        </div>
                      ) : (
                        <div className="bubble">
                          {group.title && group.summary == null && (
                            <h4 className="bubble-title">{group.title}</h4>
                          )}
                          <p className="body">{bubbleDisplay(group)}</p>
                        </div>
                      )}
                      {liveSelected && liveSelectable && (
                        <div
                          className="bubble-detail"
                          onClick={(event) => event.stopPropagation()}
                        >
                          <button
                            type="button"
                            className={`mini bubble-detail-btn${liveIsCopied ? " is-copied" : ""}`}
                            onClick={() => void copyText(bubbleDisplay(group), liveCopyId)}
                          >
                            {liveIsCopied ? "Copied!" : "Copy"}
                          </button>
                          {group.taskId ? (
                            <button
                              type="button"
                              className="mini bubble-detail-btn"
                              onClick={() => void openFullMessage(group.taskId)}
                            >
                              View full message
                            </button>
                          ) : (
                            <span className="muted">Full text unavailable for this turn.</span>
                          )}
                          <button
                            type="button"
                            className="bubble-detail-close"
                            aria-label="Clear selection"
                            title="Deselect (Esc)"
                            onClick={() => setSelectedLiveKey(null)}
                          >
                            <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                              <path d="M4 4l8 8M12 4l-8 8" />
                            </svg>
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              {sending &&
                liveBubbles?.snapshot?.groups?.length > 0 &&
                (liveBubbles.sessionId == null ||
                  liveBubbles.sessionId === activeSessionId) &&
                liveBubbles.snapshot.groups.every(
                  (group) => group.complete,
                ) && (
                  <article className="msg msg-assistant">
                    <div className="bubble progress is-current">
                      <span className="loader-dots" aria-hidden="true">
                        <span />
                        <span />
                        <span />
                      </span>
                      <span>Working…</span>
                    </div>
                  </article>
                )}
              {sending &&
                waiting &&
                (waiting.sessionId == null ||
                  waiting.sessionId === activeSessionId) &&
                !(liveBubbles?.snapshot?.groups?.length > 0) &&
                !preview?.text?.trim() && (
                  <article className="msg msg-assistant">
                    <div className="bubble progress is-current">
                      <span className="pulse-dot" aria-hidden="true" />
                      <span>
                        Thinking…{waiting.startedAt ? ` · ${elapsedLabel(nowMs - waiting.startedAt)}` : ""}
                      </span>
                    </div>
                  </article>
                )}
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
              {showScrollDown && messages.length > 0 && (
                <button
                  type="button"
                  className="scroll-bottom-btn"
                  onClick={() => {
                    const listEl = listRef.current;
                    if (listEl) {
                      listEl.scrollTo({ top: listEl.scrollHeight, behavior: "smooth" });
                    }
                  }}
                >
                  <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M8 3.2v9.6M4 8.8l4 4 4-4" />
                  </svg>
                  <span>Jump to latest</span>
                </button>
              )}
            </div>

            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}

            <form ref={composerRef} className="composer" onSubmit={send}>
              <div className="composer-box">
                <textarea
                  ref={composerInputRef}
                  rows={2}
                  value={input}
                  onChange={(e) => {
                    historyIndexRef.current = null;
                    setInput(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "c" || e.key === "C")) {
                      // Ctrl+C clears the box but stashes the text in history
                      // so ArrowUp/ArrowDown can bring it back.
                      e.preventDefault();
                      const cleared = input.trim();
                      if (cleared) {
                        const known = historyRef.current;
                        if (known[known.length - 1] !== cleared) {
                          historyRef.current = [...known.slice(-(HISTORY_LIMIT - 1)), cleared];
                        }
                      }
                      historyIndexRef.current = null;
                      draftRef.current = "";
                      setInput("");
                      return;
                    }
                    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
                      const known = historyRef.current;
                      if (known.length === 0) return;
                      const box = e.currentTarget;
                      const caret = box.selectionStart ?? input.length;
                      const end = box.selectionEnd ?? caret;
                      // Multi-line editing keeps native caret movement; only
                      // the edge lines walk through history.
                      if (e.key === "ArrowUp" && input.slice(0, caret).includes("\n")) return;
                      if (e.key === "ArrowDown" && input.slice(end).includes("\n")) return;
                      e.preventDefault();
                      if (e.key === "ArrowUp") {
                        let idx = historyIndexRef.current;
                        if (idx === null) {
                          draftRef.current = input;
                          idx = known.length - 1;
                        } else if (idx > 0) {
                          idx -= 1;
                        } else {
                          return;
                        }
                        historyIndexRef.current = idx;
                        setInput(known[idx]);
                      } else {
                        const idx = historyIndexRef.current;
                        if (idx === null) return;
                        if (idx >= known.length - 1) {
                          historyIndexRef.current = null;
                          setInput(draftRef.current);
                        } else {
                          historyIndexRef.current = idx + 1;
                          setInput(known[idx + 1]);
                        }
                      }
                      return;
                    }
                    if (
                      e.key === "Enter" &&
                      !e.shiftKey &&
                      !e.ctrlKey &&
                      !e.metaKey &&
                      !e.altKey
                    ) {
                      e.preventDefault();
                      if (!isStreamingSession(composerSessionId()) && input.trim() && !historyLoading) {
                        void send(e);
                      }
                    }
                  }}
                  placeholder={
                    historyLoading
                      ? "Loading history…"
                      : "Ask anything about your project…"
                  }
                  aria-label="Chat message"
                />
                <div className="composer-bar">
                  <span className="composer-hints">
                    Enter to send · Shift+Enter new line · ↑↓ history
                  </span>
                  {isStreamingSession(composerSessionId()) ? (
                    <button
                      type="button"
                      className="composer-submit stop"
                      onClick={cancelSend}
                      title="Stop waiting for this reply"
                    >
                      <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true">
                        <rect x="3" y="3" width="10" height="10" rx="1.5" />
                      </svg>
                      <span>Stop</span>
                    </button>
                  ) : (
                    <button
                      type="submit"
                      className="composer-submit"
                      disabled={!input.trim() || historyLoading}
                    >
                      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M8 12.5V3.5M4 7.5l4-4 4 4" />
                      </svg>
                      <span>Send</span>
                    </button>
                  )}
                </div>
              </div>
            </form>
            {showNewProject && (
              <div
                className="loop-modal-backdrop"
                onClick={() => {
                  if (!creatingProject) setShowNewProject(false);
                }}
              >
                <div
                  className="loop-modal"
                  role="dialog"
                  aria-modal="true"
                  aria-label="New project"
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="loop-modal-head">
                    <div>
                      <h3>New project</h3>
                      <p className="muted mono loop-modal-subtitle">
                        Name it and point it at its working folder.
                      </p>
                    </div>
                    <button
                      type="button"
                      className="mini"
                      disabled={creatingProject}
                      onClick={() => setShowNewProject(false)}
                    >
                      Close
                    </button>
                  </div>
                  <form className="project-form" onSubmit={confirmNewProject}>
                    <div className="form-row">
                      <label htmlFor="new-project-name">Name</label>
                      <input
                        id="new-project-name"
                        autoFocus
                        value={newProjectName}
                        onChange={(event) => setNewProjectName(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") setShowNewProject(false);
                        }}
                        placeholder="My project"
                        spellCheck={false}
                        disabled={creatingProject}
                      />
                    </div>
                    <div className="form-row">
                      <label htmlFor="new-project-root">Root folder</label>
                      <input
                        id="new-project-root"
                        value={newProjectRoot}
                        onChange={(event) => setNewProjectRoot(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") setShowNewProject(false);
                        }}
                        placeholder="/Users/you/projects/my-app"
                        spellCheck={false}
                        disabled={creatingProject}
                      />
                      <p className="muted">
                        Absolute path on the machine running the API — the
                        agent works here. Leave blank for no folder.
                      </p>
                    </div>
                    <div className="form-actions">
                      <button
                        type="button"
                        className="ghost"
                        disabled={creatingProject}
                        onClick={() => setShowNewProject(false)}
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        className="primary"
                        disabled={creatingProject}
                      >
                        {creatingProject ? "Creating…" : "Create project"}
                      </button>
                    </div>
                  </form>
                </div>
              </div>
            )}
            {projectPendingDelete && (
              <div
                className="loop-modal-backdrop"
                onClick={() => {
                  if (!deletingProject) setProjectPendingDelete(null);
                }}
              >
                <div
                  className="loop-modal"
                  role="dialog"
                  aria-modal="true"
                  aria-label={`Delete project ${projectPendingDelete.name}`}
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="loop-modal-head">
                    <div>
                      <h3>Delete project</h3>
                      <p className="muted mono loop-modal-subtitle">
                        {projectPendingDelete.name}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="mini"
                      disabled={deletingProject}
                      onClick={() => setProjectPendingDelete(null)}
                    >
                      Close
                    </button>
                  </div>
                  <p className="muted">
                    This removes the project and its sessions from the
                    library. Nothing is erased from the database.
                  </p>
                  <div className="form-actions">
                    <button
                      type="button"
                      className="ghost danger btn-split-start"
                      disabled={deletingProject}
                      onClick={() => void confirmDeleteProject()}
                    >
                      {deletingProject ? "Deleting…" : "Delete project"}
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={deletingProject}
                      onClick={() => setProjectPendingDelete(null)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            )}
            {historyProject && (
              <AuditHistoryDrawer
                apiBase={apiBase}
                title={`History: ${historyProject.name}`}
                subtitle={`Project ${historyProject.id} · renames and root-folder changes`}
                groups={[
                  {
                    key: "project",
                    table: "harness_projects",
                    rowId: String(historyProject.id),
                    label: "Project",
                    current: {
                      id: historyProject.id,
                      name: historyProject.name,
                      root_folder: historyProject.rootFolder ?? null,
                    },
                  },
                ]}
                onClose={() => setHistoryProject(null)}
              />
            )}
            {showFullMessage && (
              <div
                className="loop-modal-backdrop"
                onClick={() => {
                  if (!fullMessageLoading) setShowFullMessage(false);
                }}
              >
                <div
                  className="loop-modal"
                  role="dialog"
                  aria-modal="true"
                  aria-label="Full message"
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="loop-modal-head">
                    <div>
                      <h3>Full message</h3>
                      <p className="muted mono loop-modal-subtitle">
                        Stored reply from this run
                        {fullMessageTaskId ? ` · ${fullMessageTaskId}` : ""}
                      </p>
                    </div>
                    <div className="loop-modal-actions">
                      {!fullMessageLoading && !fullMessageError && fullMessageTaskId && (
                        <button
                          type="button"
                          className={`mini${copiedKey === "full-message-id" ? " is-copied" : ""}`}
                          onClick={() => void copyText(fullMessageTaskId, "full-message-id")}
                        >
                          {copiedKey === "full-message-id" ? "Copied!" : "Copy task ID"}
                        </button>
                      )}
                      {!fullMessageLoading && !fullMessageError && fullMessageText && (
                        <button
                          type="button"
                          className="mini"
                          onClick={() => setFullScreenMessage(true)}
                        >
                          Full screen
                        </button>
                      )}
                      {!fullMessageLoading && !fullMessageError && fullMessageText && (
                        <button
                          type="button"
                          className={`mini${copiedKey === "full-message-copy" ? " is-copied" : ""}`}
                          onClick={() => void copyText(fullMessageText, "full-message-copy")}
                        >
                          {copiedKey === "full-message-copy" ? "Copied!" : "Copy"}
                        </button>
                      )}
                      {!fullMessageLoading && !fullMessageError && (fullMessageTaskId || fullMessageText) && (
                        <span className="action-divider" aria-hidden="true" />
                      )}
                      <button
                        type="button"
                        className="mini"
                        disabled={fullMessageLoading}
                        onClick={() => setShowFullMessage(false)}
                      >
                        Close
                      </button>
                    </div>
                  </div>
                  {fullMessageLoading && <p className="muted">Loading…</p>}
                  {!fullMessageLoading && fullMessageError && (
                    <p className="error" role="alert">{fullMessageError}</p>
                  )}
                  {!fullMessageLoading && !fullMessageError && (
                    <div className="full-message-text">
                      {fullMessageText || "(empty reply)"}
                    </div>
                  )}
                  {fullScreenMessage && !!fullMessageText && (
                    <FullscreenViewer
                      title="Full message"
                      text={fullMessageText}
                      onClose={() => setFullScreenMessage(false)}
                    />
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
