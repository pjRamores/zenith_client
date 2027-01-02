import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  bulkDeleteTasks,
  deleteTask,
  getGraphSnapshot,
  getTaskDetail,
  listGraphProjectSessions,
  listLoops,
  listPayloadVersions,
  listSessionTasks,
  listTaskResult,
  openGraphEvents,
  overrideTaskPayload,
  pauseTask,
  resumeTask,
  resubmitTask,
} from "./api.js";
import FullscreenViewer from "./FullscreenViewer.jsx";
import { LongTextDiff } from "./AuditHistory.jsx";

/** Fullscreen textual diff, mirroring the fullscreen viewer shell (backdrop + Esc handling). */
function CompareModal({ title, before, after, beforeLabel = "Before", afterLabel, onClose }) {
  const [viewMode, setViewMode] = useState("side-by-side");
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);
  return (
    <div
      className="fs-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="fs-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="fs-head">
          <div className="fs-title-wrap">
            <h3>{title}</h3>
          </div>
          <div className="fs-actions">
            <div className="fs-segmented" role="group" aria-label="Diff layout">
              <button
                type="button"
                className={viewMode === "side-by-side" ? "is-active" : ""}
                onClick={() => setViewMode("side-by-side")}
              >
                Side by side
              </button>
              <button
                type="button"
                className={viewMode === "inline" ? "is-active" : ""}
                onClick={() => setViewMode("inline")}
              >
                Inline
              </button>
            </div>
            <button type="button" className="mini" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
        <div className="fs-body fs-body-diff">
          <LongTextDiff
            before={before ?? ""}
            after={after ?? ""}
            viewMode={viewMode}
            beforeLabel={beforeLabel}
            afterLabel={afterLabel}
            toolbar
            fullBleed
          />
        </div>
      </div>
    </div>
  );
}

const SNAPSHOT_LIMIT = 20;
const SESSION_TASK_LIMIT = 50;
const POLL_MS = 12000;
const HEARTBEAT_STALE_MS = 60000;
const DISPLAY_CAP = 32000;

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function errorText(error) {
  return error?.message || "Request failed.";
}

function isMissingApi(error) {
  return [404, 405, 501, 503].includes(error?.status);
}

function truncateLabel(text, max = 34) {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function displayDateTime(iso) {
  if (!iso) return "";
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? String(iso) : at.toLocaleString();
}

function capText(text) {
  const value = String(text ?? "");
  return value.length > DISPLAY_CAP
    ? { text: value.slice(0, DISPLAY_CAP), truncated: true }
    : { text: value, truncated: false };
}

function prettyJson(text) {
  if (!text) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function bodyText(value) {
  if (value == null) return "";
  if (typeof value === "string") return prettyJson(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function resultText(value) {
  if (value == null) return "";
  if (typeof value === "string") return prettyJson(value);
  if (typeof value === "object") {
    if (typeof value.result === "string") return prettyJson(value.result);
    if (typeof value.text === "string") return prettyJson(value.text);
    if (typeof value.body === "string") return prettyJson(value.body);
  }
  return bodyText(value);
}

function statusCategory(status) {
  const value = String(status || "").toUpperCase();
  if (value === "COMPLETED" || value === "SUCCEEDED") return "done";
  if (value === "FAILED" || value === "ERROR") return "failed";
  if (value === "PROCESSING" || value === "RUNNING") return "active";
  return "queued";
}

function statusBadge(status) {
  const cat = statusCategory(status);
  if (cat === "done") return "badge badge-on";
  if (cat === "failed") return "badge badge-off";
  if (cat === "active") return "badge tg-badge-warn";
  return "badge badge-muted";
}

function isTerminal(status) {
  return ["COMPLETED", "FAILED", "SUCCEEDED", "ERROR"].includes(
    String(status || "").toUpperCase(),
  );
}

/** Ledger statuses the server lets resubmit/delete target; mirrors TERMINAL_STATUSES. */
const ACTIONABLE_STATUSES = ["COMPLETED", "FAILED", "INTERRUPTED"];
function projectHasActiveConnector(project) {
  return asArray(project?.runningTasks).some(
    (task) => statusCategory(task.status || "PROCESSING") === "active",
  );
}

function findActiveSession(sessions, project, preferredSessionId = null) {
  const list = asArray(sessions);
  if (list.length === 0) return null;
  if (preferredSessionId) {
    const exact = list.find((item) => item.id === preferredSessionId);
    if (exact) return exact;
  }
  const byTimeDesc = (a, b) => {
    const ta = String(a?.lastActiveAt || "");
    const tb = String(b?.lastActiveAt || "");
    return tb < ta ? -1 : tb > ta ? 1 : 0;
  };
  const activeSessionIds = new Set(
    asArray(project?.runningTasks)
      .filter(
        (task) =>
          statusCategory(task.status || "PROCESSING") === "active"
          && task.sessionId,
      )
      .map((task) => task.sessionId),
  );
  if (activeSessionIds.size > 0) {
    const matched = list.filter((s) => activeSessionIds.has(s.id)).sort(byTimeDesc);
    if (matched.length > 0) return matched[0];
  }
  const running = list.filter((s) => Boolean(s.running)).sort(byTimeDesc);
  return running[0] || null;
}

/**
 * Merges one task.created/task.updated event into a snapshot without refetching: upserts the task into
 * runningTasks, queuedTasks, or pausedTasks by status (preserving fields the event doesn't carry, like
 * createdAt) or drops it from all three when terminal — terminal tasks live on in the settled list instead.
 * Unknown projects and null snapshots are left for the next fetch.
 */
function mergeTaskEvent(prev, data) {
  if (!prev || !data || !data.taskId || !data.projectId) return prev;
  const terminal = isTerminal(data.status);
  const status = String(data.status || "PROCESSING").toUpperCase();
  const queued = !terminal && status === "PENDING";
  const parked = !terminal && status === "PAUSED";
  const nowIso = new Date().toISOString();
  let changed = false;
  const projects = asArray(prev.projects).map((project) => {
    if (project.id !== data.projectId) return project;
    const existing = asArray(project.runningTasks).find((task) => task.taskId === data.taskId)
      ?? asArray(project.queuedTasks).find((task) => task.taskId === data.taskId)
      ?? asArray(project.pausedTasks).find((task) => task.taskId === data.taskId);
    const tasks = asArray(project.runningTasks).filter((task) => task.taskId !== data.taskId);
    const queuedTasks = asArray(project.queuedTasks).filter((task) => task.taskId !== data.taskId);
    const pausedTasks = asArray(project.pausedTasks).filter((task) => task.taskId !== data.taskId);
    if (!terminal) {
      const entry = {
        taskId: data.taskId,
        sessionId: data.sessionId ?? existing?.sessionId ?? null,
        agentName: data.agentName || existing?.agentName || "agent",
        status: data.status || "PROCESSING",
        account: data.account ?? existing?.account ?? null,
        model: data.model ?? existing?.model ?? null,
        createdAt: data.createdAt ?? existing?.createdAt ?? null,
      };
      if (queued) queuedTasks.unshift(entry);
      else if (parked) pausedTasks.unshift(entry);
      else tasks.unshift(entry);
    } else if (!existing && !data.account) {
      return project;
    }
    changed = true;
    const nextLastActive = !terminal && !queued ? nowIso : project.lastActiveAt;
    return {
      ...project,
      runningTasks: tasks,
      queuedTasks,
      pausedTasks,
      lastActiveAt: nextLastActive,
    };
  });
  if (!changed) return prev;
  // Mirror the server ordering: active projects first (running or queued), each group by last activity desc.
  const byActivity = (a, b) => String(b.lastActiveAt || "") < String(a.lastActiveAt || "") ? -1
    : String(b.lastActiveAt || "") > String(a.lastActiveAt || "") ? 1 : 0;
  const activeTasks = (project) =>
    asArray(project.runningTasks).length + asArray(project.queuedTasks).length;
  const running = projects.filter((project) => activeTasks(project) > 0).sort(byActivity);
  const idle = projects.filter((project) => activeTasks(project) === 0).sort(byActivity);
  return { ...prev, projects: [...running, ...idle] };
}
function formatElapsed(totalSeconds) {
  const total = Math.max(0, Math.floor(totalSeconds));
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
}
function elapsedLabel(sinceIso, nowMs) {
  if (!sinceIso) return "—";
  const at = new Date(sinceIso).getTime();
  if (Number.isNaN(at)) return "—";
  return formatElapsed((nowMs - at) / 1000);
}
function longestElapsed(tasks, nowMs) {
  let earliest = null;
  for (const task of asArray(tasks)) {
    if (!task.createdAt) continue;
    const at = new Date(task.createdAt).getTime();
    if (Number.isNaN(at)) continue;
    if (earliest == null || at < earliest) earliest = at;
  }
  if (earliest == null) return null;
  return formatElapsed((nowMs - earliest) / 1000);
}

function distributedPortY(y, height, index, count) {
  if (count <= 1) return y + height / 2;
  const pad = Math.min(16, Math.max(11, Math.round(height * 0.2)));
  const span = Math.max(10, height - pad * 2);
  return y + pad + (span * index) / (count - 1);
}

function cubicPoint(p0, p1, p2, p3, t) {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t2 * t * p3.x,
    y: mt2 * mt * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t2 * t * p3.y,
  };
}

function boxesOverlap(a, b, padX = 8, padY = 5) {
  return (
    Math.abs(a.labelX - b.labelX) < (a.labelW + b.labelW) / 2 + padX
    && Math.abs(a.labelY - b.labelY) < a.labelH / 2 + b.labelH / 2 + padY
  );
}

function lanePriority(category) {
  if (category === "active") return 0;
  if (category === "queued") return 1;
  if (category === "grouped") return 2;
  if (category === "done") return 3;
  return 4;
}

const TASK_DETAIL_COLLAPSED_KEY = "zenith:task-detail-collapsed";
const TASK_GRAPH_SELECTION_KEY = "zenith:task-graph-selection";
const TASK_DETAIL_SECTIONS = ["overview", "prompt", "result", "metrics"];

/** Globally remembered collapse state for the task detail sections (shared across tasks). */
function loadCollapsedSections() {
  const allOpen = { overview: false, prompt: false, result: false, metrics: false };
  try {
    const raw = window.localStorage.getItem(TASK_DETAIL_COLLAPSED_KEY);
    if (!raw) return allOpen;
    const saved = JSON.parse(raw);
    const next = { ...allOpen };
    for (const key of TASK_DETAIL_SECTIONS) next[key] = saved[key] === true;
    return next;
  } catch {
    return allOpen;
  }
}

function SectionToggle({ collapsed, onToggle, label }) {
  return (
    <button
      type="button"
      className="mini tg-collapse-btn"
      aria-expanded={!collapsed}
      aria-label={`${collapsed ? "Expand" : "Collapse"} ${label}`}
      title={`${collapsed ? "Expand" : "Collapse"} ${label}`}
      onClick={onToggle}
    >
      <span aria-hidden="true">{collapsed ? "+" : "–"}</span>
    </button>
  );
}

function TaskDetailDrawer({ apiBase, taskId, onClose, onChanged }) {
  const [detail, setDetail] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [resubmitTest, setResubmitTest] = useState(false);
  const [actingKind, setActingKind] = useState(null);
  const acting = actingKind !== null;
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const [fullResult, setFullResult] = useState(null);
  const [fullLoading, setFullLoading] = useState(false);
  const [fullError, setFullError] = useState("");
  const [copiedKey, setCopiedKey] = useState(null);
  const [history, setHistory] = useState(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const [historyTick, setHistoryTick] = useState(0);
  const [compareVersion, setCompareVersion] = useState(null);
  const closeCompare = useCallback(() => setCompareVersion(null), []);
  const [loopName, setLoopName] = useState(null);
  const [collapsedSections, setCollapsedSections] = useState(loadCollapsedSections);
  const [fullScreen, setFullScreen] = useState(null);
  const copyTimerRef = useRef(null);

  const toggleSection = useCallback((key) => {
    setCollapsedSections((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        window.localStorage.setItem(TASK_DETAIL_COLLAPSED_KEY, JSON.stringify(next));
      } catch {
        // Private mode: keep it for this session only.
      }
      return next;
    });
  }, []);

  useEffect(() => () => {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
  }, []);

  const isRunning = detail != null && (detail.status === "DISPATCHED" || detail.status === "PROCESSING");
  const canOverride =
    detail != null && detail.status !== "PROCESSING" && detail.status !== "DISPATCHED";

  const savePayloadOverride = useCallback(
    async (draft) => {
      await overrideTaskPayload(apiBase, taskId, draft);
      const data = await getTaskDetail(apiBase, taskId);
      setDetail(data);
      setNowMs(Date.now());
      setFullScreen(null);
      setHistoryTick((tick) => tick + 1);
    },
    [apiBase, taskId],
  );

  // Resubmit and delete only target settled rows: live rows are still driving the loop,
  // and deleted rows are already gone (the server enforces the same rule).
  const actionBlockReason =
    detail == null
      ? ""
      : detail.deleted
        ? "Task is deleted"
        : ACTIONABLE_STATUSES.includes(detail.status)
          ? ""
          : `Only terminal tasks can be changed (status ${detail.status || "unknown"})`;
  const canAct = detail != null && actionBlockReason === "";

  // Pause parks a live row; resume replays a parked one with the same task id.
  const PAUSABLE_STATUSES = ["PENDING", "DISPATCHED", "PROCESSING"];
  const pauseBlockReason =
    detail == null
      ? ""
      : detail.deleted
        ? "Task is deleted"
        : detail.status === "PAUSED"
          ? "Task is already paused"
          : PAUSABLE_STATUSES.includes(detail.status)
            ? ""
            : `Only live tasks can be paused (status ${detail.status || "unknown"})`;
  const canPause = detail != null && pauseBlockReason === "";
  const resumeBlockReason =
    detail == null
      ? ""
      : detail.deleted
        ? "Task is deleted"
        : detail.status === "PAUSED"
          ? ""
          : `Only paused tasks can be resumed (status ${detail.status || "unknown"})`;
  const canResume = detail != null && resumeBlockReason === "";

  const doResubmit = useCallback(async () => {
    setActingKind("resubmit");
    setActionError("");
    setActionNotice("");
    try {
      const res = await resubmitTask(apiBase, taskId, resubmitTest);
      const cloneId = res?.taskId || "unknown";
      if (resubmitTest) {
        setActionNotice(`Test run started as ${cloneId}; the original is untouched.`);
      } else {
        const data = await getTaskDetail(apiBase, taskId);
        setDetail(data);
        setNowMs(Date.now());
        setActionNotice(`Resubmitted as ${cloneId}; this row is now deleted.`);
      }
      if (onChanged) onChanged();
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setActingKind(null);
    }
  }, [apiBase, taskId, resubmitTest, onChanged]);

  const doDelete = useCallback(async () => {
    setActingKind("delete");
    setActionError("");
    setActionNotice("");
    try {
      await deleteTask(apiBase, taskId);
      if (onChanged) onChanged();
      onClose();
    } catch (err) {
      setActionError(errorText(err));
      setActingKind(null);
    }
  }, [apiBase, taskId, onChanged, onClose]);

  const refreshDetail = useCallback(async () => {
    const data = await getTaskDetail(apiBase, taskId);
    setDetail(data);
    setNowMs(Date.now());
  }, [apiBase, taskId]);

  const doPause = useCallback(async () => {
    setActingKind("pause");
    setActionError("");
    setActionNotice("");
    try {
      await pauseTask(apiBase, taskId);
      await refreshDetail();
      setActionNotice("Task paused; it stays parked until resumed.");
      if (onChanged) onChanged();
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setActingKind(null);
    }
  }, [apiBase, taskId, onChanged, refreshDetail]);

  const doResume = useCallback(async () => {
    setActingKind("resume");
    setActionError("");
    setActionNotice("");
    try {
      const res = await resumeTask(apiBase, taskId);
      await refreshDetail();
      setActionNotice(`Task resumed with the same task id (${res?.taskId || taskId}).`);
      if (onChanged) onChanged();
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setActingKind(null);
    }
  }, [apiBase, taskId, onChanged, refreshDetail]);
  useEffect(() => {
    if (!isRunning || detail.elapsedMs == null) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning, detail]);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await Promise.resolve();
      if (cancelled) return;
      setLoopName(null);
      try {
        const data = await getTaskDetail(apiBase, taskId);
        if (!cancelled) {
          setDetail(data);
          setNowMs(Date.now());
        }
        const loopId = data?.loop?.id;
        if (!cancelled && loopId !== null && loopId !== undefined) {
          try {
            const loops = await listLoops(apiBase);
            if (cancelled) return;
            const match = asArray(loops).find((entry) => String(entry?.id) === String(loopId));
            if (match?.name) setLoopName(match.name);
          } catch {
            // Loops catalog unavailable; the binding falls back to the numeric id.
          }
        }
      } catch (err) {
        if (!cancelled) setError(errorText(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiBase, taskId]);

  // History availability drives the button state, so versions load with the task —
  // never from a previous task's stale state. The list itself stays hidden until asked.
  // Task switches also clear the list visibility, the compare pane, and any error.
  const historyTaskRef = useRef(taskId);
  useEffect(() => {
    let cancelled = false;
    if (historyTaskRef.current !== taskId) {
      historyTaskRef.current = taskId;
      setHistory(null);
      setHistoryError("");
      setShowHistory(false);
      setCompareVersion(null);
    }
    setHistoryLoading(true);
    (async () => {
      try {
        const versions = await listPayloadVersions(apiBase, taskId);
        if (!cancelled) setHistory(asArray(versions));
      } catch (err) {
        if (!cancelled) setHistoryError(errorText(err));
      } finally {
        if (!cancelled) setHistoryLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiBase, taskId, historyTick]);

  const copyField = useCallback(async (text, key) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      setCopiedKey(key);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // Clipboard unavailable.
    }
  }, []);

  const loadFullResult = useCallback(async () => {
    setFullLoading(true);
    setFullError("");
    try {
      const data = await listTaskResult(apiBase, taskId);
      setFullResult(resultText(data) || bodyText(data));
    } catch (err) {
      setFullError(errorText(err));
    } finally {
      setFullLoading(false);
    }
  }, [apiBase, taskId]);

  // The user prompt always renders in full; the detail endpoint no longer caps it. Only the result stays capped.
  const payload = detail ? { text: bodyText(detail.payload), truncated: false } : { text: "", truncated: false };
  const payloadFull = detail ? bodyText(detail.payload) : "";
  const result = detail
    ? capText(fullResult ?? resultText(detail.result))
    : { text: "", truncated: false };
  const resultFull = detail ? fullResult ?? resultText(detail.result) : "";
  const resultTruncated = result.truncated || detail?.resultTruncated || detail?.truncated;
  const loop = detail?.loop ?? null;
  const tokens = detail?.tokenUsage ?? null;

  return (
    <div
      className="audit-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Task details"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="audit-drawer tg-drawer">
        <div className="audit-drawer-head">
          <div className="tg-drawer-title-wrap">
            <h3>{detail?.agentName || "Task"}</h3>
            <div className="tg-drawer-id-row">
              <span className="audit-drawer-subtitle mono">{taskId}</span>
              <button
                type="button"
                className={`mini tg-copy-btn${copiedKey === "id" ? " is-copied" : ""}`}
                onClick={() => void copyField(String(taskId), "id")}
              >
                {copiedKey === "id" ? "Copied!" : "Copy task ID"}
              </button>
            </div>
          </div>
          <div className="audit-drawer-actions">
            {detail?.status
              && (detail.status === "PAUSED" ? (
                <span className="badge tg-badge-paused">Paused</span>
              ) : (
                <span className={statusBadge(detail.status)}>{detail.status}</span>
              ))}
            {detail?.test && <span className="badge badge-muted">Test</span>}
            {detail?.deleted && <span className="badge badge-off">Deleted</span>}
            <button type="button" className="mini" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
        {loading && <p className="muted">Loading task…</p>}
        {error && <p className="error">{error}</p>}
        {detail && (
          <div className="tg-detail">
            <div className={`tg-detail-actions${!canAct && !canPause && !canResume ? " is-disabled" : ""}${detail.status === "PAUSED" ? " is-paused" : ""}`}>
              <div className="tg-detail-actions-row">
                <div className="tg-resubmit-group">
                  <div className="tg-resubmit-mode" role="group" aria-label="Resubmit mode">
                    <button
                      type="button"
                      className={`tg-resubmit-mode-btn${!resubmitTest ? " is-active" : ""}`}
                      aria-pressed={!resubmitTest}
                      disabled={!canAct || acting}
                      onClick={() => setResubmitTest(false)}
                    >
                      Full rerun
                    </button>
                    <button
                      type="button"
                      className={`tg-resubmit-mode-btn${resubmitTest ? " is-active" : ""}`}
                      aria-pressed={resubmitTest}
                      disabled={!canAct || acting}
                      title="Run the model call only; no tools, files, or follow-ups"
                      onClick={() => setResubmitTest(true)}
                    >
                      Test run
                    </button>
                  </div>
                  <button
                    type="button"
                    className={`tg-resubmit-btn${resubmitTest ? " is-test" : ""}`}
                    disabled={!canAct || acting}
                    title={
                      actionBlockReason ||
                      (resubmitTest
                        ? "Run the model call only without modifying this task"
                        : "Re-run this task as a fresh clone")
                    }
                    onClick={() => void doResubmit()}
                  >
                    <svg
                      viewBox="0 0 16 16"
                      width="13"
                      height="13"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      {resubmitTest ? (
                        <>
                          <path d="M6 2.5h4" />
                          <path d="M6.75 2.5v3.6L3.6 11.8a1.25 1.25 0 0 0 1.1 1.85h6.6a1.25 1.25 0 0 0 1.1-1.85L9.25 6.1V2.5" />
                        </>
                      ) : (
                        <>
                          <path d="M13 8a5 5 0 1 1-1.46-3.54" />
                          <path d="M13 2.75v2.75h-2.75" />
                        </>
                      )}
                    </svg>
                    <span>
                      {actingKind === "resubmit"
                        ? resubmitTest
                          ? "Starting…"
                          : "Resubmitting…"
                        : resubmitTest
                          ? "Run test"
                          : "Resubmit"}
                    </span>
                  </button>
                </div>
                <button
                  type="button"
                  className="mini danger tg-detail-delete-btn"
                  disabled={!canAct || acting}
                  title={actionBlockReason || "Soft-delete this task"}
                  onClick={() => void doDelete()}
                >
                  <svg
                    viewBox="0 0 16 16"
                    width="12"
                    height="12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M3 4.5h10" />
                    <path d="M6 4.5V3.25a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 .75.75V4.5" />
                    <path d="M4.5 4.5l.6 8.2a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.2" />
                  </svg>
                  <span>{actingKind === "delete" ? "Deleting…" : "Delete"}</span>
                </button>
              </div>
              <p className="tg-action-caption">
                {!canAct && actionBlockReason
                  ? actionBlockReason
                  : resubmitTest
                    ? "Runs the model call only — no tools, files, or follow-ups. This task stays intact."
                    : "Creates a fresh clone and marks this task row as deleted."}
              </p>
              <div className="tg-lifecycle-row">
                <div className="tg-lifecycle-meta">
                  <div className="tg-lifecycle-title">
                    <span
                      className={`tg-lifecycle-dot${
                        canPause ? " is-live" : canResume ? " is-paused" : ""
                      }`}
                      aria-hidden="true"
                    />
                    <span>Execution</span>
                  </div>
                  <p className="tg-lifecycle-caption">
                    {detail.deleted
                      ? "Deleted tasks cannot be paused or resumed."
                      : canResume
                        ? "Parked — resume replays this task with the same ID."
                        : canPause
                          ? "Live — pause parks execution until you resume it."
                          : `Inactive — only live or paused tasks can be controlled (${detail.status || "unknown"}).`}
                  </p>
                </div>
                <div className="tg-lifecycle-buttons" role="group" aria-label="Execution controls">
                  <button
                    type="button"
                    className={`tg-lifecycle-btn is-pause${canPause ? " is-ready" : ""}`}
                    disabled={!canPause || acting}
                    title={pauseBlockReason || "Park this live task; resume it later with the same task id"}
                    onClick={() => void doPause()}
                  >
                    <svg
                      viewBox="0 0 16 16"
                      width="12"
                      height="12"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <rect x="3.5" y="2.75" width="3.2" height="10.5" rx="0.9" />
                      <rect x="9.3" y="2.75" width="3.2" height="10.5" rx="0.9" />
                    </svg>
                    <span>{actingKind === "pause" ? "Pausing…" : "Pause"}</span>
                  </button>
                  <button
                    type="button"
                    className={`tg-lifecycle-btn is-resume${canResume ? " is-ready" : ""}`}
                    disabled={!canResume || acting}
                    title={resumeBlockReason || "Replay this parked task with the same task id"}
                    onClick={() => void doResume()}
                  >
                    <svg
                      viewBox="0 0 16 16"
                      width="12"
                      height="12"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <path d="M4.25 3.1a.85.85 0 0 1 1.3-.72l7.4 4.9a.85.85 0 0 1 0 1.44l-7.4 4.9a.85.85 0 0 1-1.3-.72V3.1z" />
                    </svg>
                    <span>{actingKind === "resume" ? "Resuming…" : "Resume"}</span>
                  </button>
                </div>
              </div>
            </div>
            {actionError && (
              <p className="tg-bulk-feedback is-error tg-action-feedback" role="alert">
                {actionError}
              </p>
            )}
            {actionNotice && (
              <p className="tg-bulk-feedback is-ok tg-action-feedback" role="status">
                {actionNotice}
              </p>
            )}
            <section>
              <div className="tg-section-head">
                <div className="tg-section-title">
                  <SectionToggle collapsed={collapsedSections.overview} onToggle={() => toggleSection("overview")} label="overview" />
                  <h4>Overview</h4>
                </div>
              </div>
              {!collapsedSections.overview && (
              <dl className="tg-fields tabular">
                <div><dt>Agent</dt><dd>{detail.agentName || "—"}</dd></div>
                <div><dt>Tier</dt><dd>{detail.topicTier ?? "—"}</dd></div>
                <div><dt>Provider / model</dt><dd>{[detail.provider, detail.model].filter(Boolean).join(" / ") || "—"}</dd></div>
                <div><dt>Depth</dt><dd>{detail.continuationDepth ?? 0}</dd></div>
                <div>
                  <dt>Parent task</dt>
                  <dd className="tg-field-value">
                    <span className="mono">{detail.parentTaskId || "—"}</span>
                    {detail.parentTaskId && (
                      <button
                        type="button"
                        className={`mini tg-copy-btn${copiedKey === "parent-id" ? " is-copied" : ""}`}
                        onClick={() => void copyField(detail.parentTaskId, "parent-id")}
                      >
                        {copiedKey === "parent-id" ? "Copied!" : "Copy ID"}
                      </button>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Project / session</dt>
                  <dd className="tg-field-value">
                    <span className="mono">
                      {[detail.projectId, detail.sessionId].filter(Boolean).join(" / ") || "—"}
                    </span>
                    {(detail.projectId || detail.sessionId) && (
                      <span className="tg-copy-group">
                        {detail.projectId && (
                          <button
                            type="button"
                            className={`mini tg-copy-btn${copiedKey === "project-id" ? " is-copied" : ""}`}
                            onClick={() => void copyField(detail.projectId, "project-id")}
                          >
                            {copiedKey === "project-id" ? "Copied!" : "Copy project ID"}
                          </button>
                        )}
                        {detail.sessionId && (
                          <button
                            type="button"
                            className={`mini tg-copy-btn${copiedKey === "session-id" ? " is-copied" : ""}`}
                            onClick={() => void copyField(detail.sessionId, "session-id")}
                          >
                            {copiedKey === "session-id" ? "Copied!" : "Copy session ID"}
                          </button>
                        )}
                      </span>
                    )}
                  </dd>
                </div>
                <div><dt>Created</dt><dd>{displayDateTime(detail.createdAt) || "—"}</dd></div>
                <div><dt>Updated</dt><dd>{displayDateTime(detail.updatedAt) || "—"}</dd></div>
              </dl>
              )}
            </section>
            <section>
              <div className="tg-section-head">
                <div className="tg-section-title">
                  <SectionToggle collapsed={collapsedSections.prompt} onToggle={() => toggleSection("prompt")} label="request payload" />
                  <h4>Request payload</h4>
                  {detail?.overridden && <span className="badge tg-badge-warn">Overridden</span>}
                </div>
                {payload.text && (
                  <div className="tg-section-actions">
                    <button
                      type="button"
                      className="mini tg-copy-btn"
                      onClick={() => setFullScreen({ title: "Request payload", text: payloadFull, taskId })}
                    >
                      Full screen
                    </button>
                    <button
                      type="button"
                      className={`mini tg-copy-btn${copiedKey === "prompt" ? " is-copied" : ""}`}
                      onClick={() => void copyField(payloadFull || payload.text, "prompt")}
                    >
                      {copiedKey === "prompt" ? "Copied!" : "Copy"}
                    </button>
                    <button
                      type="button"
                      className={`mini tg-copy-btn tg-history-toggle${showHistory ? " is-active" : ""}`}
                      aria-expanded={showHistory}
                      disabled={historyLoading || !history?.length}
                      title={
                        historyLoading
                          ? undefined
                          : !history?.length
                            ? "No archived versions yet"
                            : showHistory
                              ? "Hide version history"
                              : "Show version history"
                      }
                      onClick={() => setShowHistory((visible) => !visible)}
                    >
                      <svg
                        viewBox="0 0 16 16"
                        width="12"
                        height="12"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <circle cx="8" cy="8" r="5.75" />
                        <path d="M8 4.75V8l2.25 1.5" />
                      </svg>
                      <span>{historyLoading ? "Loading…" : `History (${history?.length ?? 0})`}</span>
                      {!historyLoading && Boolean(history?.length) && (
                        <svg
                          className="tg-history-caret"
                          viewBox="0 0 12 12"
                          width="10"
                          height="10"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M3 4.5L6 7.5L9 4.5" />
                        </svg>
                      )}
                    </button>
                  </div>
                )}
              </div>
              {!collapsedSections.prompt && (<>
              {payload.text ? (
                <pre className="tg-pre">{payload.text}</pre>
              ) : (
                <p className="muted">No payload recorded.</p>
              )}
              </>)}
              {historyError && (
                <p className="tg-bulk-feedback is-error tg-history-error" role="alert">
                  {historyError}
                </p>
              )}
              {showHistory && history && history.length > 0 && (() => {
                const currentLen = String(payloadFull || payload.text || "").length;
                return (
                  <div className="tg-history" role="region" aria-label="Request payload version history">
                    <div className="tg-history-head">
                      <div className="tg-history-head-title">
                        <span>Version history</span>
                        <span className="tg-history-count tabular">
                          {history.length} archived
                        </span>
                      </div>
                      <button
                        type="button"
                        className="mini tg-copy-btn tg-history-close"
                        onClick={() => setShowHistory(false)}
                      >
                        Hide
                      </button>
                    </div>
                    <ul className="tg-history-list">
                      {history.map((version, idx) => {
                        const isLatest = idx === 0;
                        const isComparing = compareVersion?.version === version.version;
                        const versionSize = Number(version.size ?? String(version.payload ?? "").length);
                        const hasValidSize = !Number.isNaN(versionSize);
                        const delta = hasValidSize && currentLen > 0 ? currentLen - versionSize : null;
                        const histCopyKey = `hist-${version.version}`;
                        const isCopied = copiedKey === histCopyKey;
                        return (
                          <li
                            key={version.version}
                            className={`tg-history-row${isLatest ? " is-latest" : ""}${isComparing ? " is-comparing" : ""}`}
                          >
                            <div className="tg-history-main">
                              <span className="tg-history-ver mono tabular">
                                v{version.version}
                              </span>
                              <div className="tg-history-meta">
                                <div className="tg-history-when tabular">
                                  <span>{displayDateTime(version.createdAt)}</span>
                                  {isLatest && (
                                    <span className="tg-history-tag">Latest archive</span>
                                  )}
                                </div>
                                <div className="tg-history-stats tabular">
                                  {hasValidSize && (
                                    <span>{versionSize.toLocaleString()} chars</span>
                                  )}
                                  {delta !== null && (
                                    <span
                                      className={`tg-history-delta${
                                        delta > 0 ? " is-pos" : delta < 0 ? " is-neg" : ""
                                      }`}
                                      title="Size change from this version to current payload"
                                    >
                                      {delta === 0
                                        ? "same size"
                                        : delta > 0
                                          ? `+${delta.toLocaleString()} now`
                                          : `${delta.toLocaleString()} now`}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>
                            <div className="tg-history-actions">
                              <button
                                type="button"
                                className="mini tg-copy-btn"
                                onClick={() => setFullScreen({
                                  title: `Request payload v${version.version}`,
                                  text: version.payload,
                                  taskId,
                                })}
                              >
                                View
                              </button>
                              <button
                                type="button"
                                className={`mini tg-copy-btn${isCopied ? " is-copied" : ""}`}
                                onClick={() => void copyField(version.payload, histCopyKey)}
                              >
                                {isCopied ? "Copied!" : "Copy"}
                              </button>
                              <button
                                type="button"
                                className={`mini tg-copy-btn tg-history-compare-btn${isComparing ? " is-active" : ""}`}
                                onClick={() => setCompareVersion(version)}
                              >
                                Compare
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })()}
            </section>
            <section>
              <div className="tg-section-head">
                <div className="tg-section-title">
                  <SectionToggle collapsed={collapsedSections.result} onToggle={() => toggleSection("result")} label="result" />
                  <h4>Result</h4>
                </div>
                <div className="tg-section-actions">
                  {result.text && (
                    <button
                      type="button"
                      className="mini tg-copy-btn"
                      onClick={() => setFullScreen({ title: "Result", text: resultFull || result.text, taskId })}
                    >
                      Full screen
                    </button>
                  )}
                  {result.text && (
                    <button
                      type="button"
                      className={`mini tg-copy-btn${copiedKey === "result" ? " is-copied" : ""}`}
                      onClick={() => void copyField(resultFull || result.text, "result")}
                    >
                      {copiedKey === "result" ? "Copied!" : "Copy"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="mini"
                    disabled={fullLoading}
                    onClick={() => void loadFullResult()}
                  >
                    {fullLoading ? "Loading…" : "Load full result"}
                  </button>
                </div>
              </div>
              {!collapsedSections.result && (<>
              {result.text ? (
                <pre className="tg-pre">{result.text}</pre>
              ) : (
                <p className="muted">No result recorded yet.</p>
              )}
              {resultTruncated && <p className="muted">Result truncated at 32k characters.</p>}
              {fullError && <p className="error">{fullError}</p>}
              </>)}
            </section>
            <section>
              <div className="tg-section-head">
                <div className="tg-section-title">
                  <SectionToggle collapsed={collapsedSections.metrics} onToggle={() => toggleSection("metrics")} label="execution metrics" />
                  <h4>Execution metrics</h4>
                </div>
              </div>
              {!collapsedSections.metrics && (
              <dl className="tg-fields tabular">
                <div>
                  <dt>Elapsed</dt>
                  <dd>
                    {(() => {
                      if (detail.elapsedMs == null || Number.isNaN(Number(detail.elapsedMs))) return "—";
                      // Running tasks keep ticking from the last ledger stamp; settled rows show the stored total.
                      let extraMs = 0;
                      if (isRunning && detail.updatedAt) {
                        const updatedMs = new Date(detail.updatedAt).getTime();
                        if (!Number.isNaN(updatedMs)) extraMs = Math.max(0, nowMs - updatedMs);
                      }
                      return formatElapsed((Number(detail.elapsedMs) + extraMs) / 1000);
                    })()}
                  </dd>
                </div>
                <div>
                  <dt>Tokens (in / out / cached)</dt>
                  <dd>
                    {tokens
                      ? `${Number(tokens.input ?? 0).toLocaleString()} / ${Number(tokens.output ?? 0).toLocaleString()} / ${Number(tokens.cached ?? 0).toLocaleString()}`
                      : "—"}
                  </dd>
                </div>
                <div>
                  <dt>Loop binding</dt>
                  <dd>
                    {loop
                      ? `${loopName ?? loop.id ?? ""} · run ${loop.runId ?? ""} · step ${loop.stepKey ?? ""} · attempt ${loop.attempt ?? ""}`
                      : "—"}
                  </dd>
                </div>
              </dl>
              )}
            </section>
          </div>
        )}
        {fullScreen && fullScreen.taskId === taskId && (
          <FullscreenViewer
            title={fullScreen.title}
            text={fullScreen.text}
            onClose={() => setFullScreen(null)}
            onSave={
              // Overriding versions the prior payload: with no prior text there is
              // nothing to version, so no Edit affordance is offered.
              fullScreen.title === "Request payload" && canOverride
              && String(payloadFull || "").trim() !== ""
                ? savePayloadOverride
                : undefined
            }
          />
        )}
        {compareVersion && (
          <CompareModal
            title={`Request payload v${compareVersion.version} vs current`}
            before={compareVersion.payload}
            after={payloadFull || payload.text}
            beforeLabel={`v${compareVersion.version}`}
            afterLabel="Current"
            onClose={closeCompare}
          />
        )}
      </div>
    </div>
  );
}

export default function TaskGraph({ apiBase, health }) {
  const [snapshot, setSnapshot] = useState(null);
  const [status, setStatus] = useState("loading");
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState(null);
  const [selectedAccountId, setSelectedAccountId] = useState(null);
  const [hoveredConnectorKey, setHoveredConnectorKey] = useState(null);
  const [sessionsByProject, setSessionsByProject] = useState({});
  const [sessionsLoadingId, setSessionsLoadingId] = useState(null);
  const [sessionsError, setSessionsError] = useState("");
  const [drillSession, setDrillSession] = useState(null);
  const [copiedSessionId, setCopiedSessionId] = useState(false);
  const copySessionId = useCallback(async (id) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(id);
      }
      setCopiedSessionId(true);
      window.setTimeout(() => setCopiedSessionId(false), 1500);
    } catch {
      // Clipboard unavailable.
    }
  }, []);
  const [sessionTasks, setSessionTasks] = useState([]);
  const [tasksLoading, setTasksLoading] = useState(false);
  const [tasksError, setTasksError] = useState("");
  const [taskFilter, setTaskFilter] = useState("all");
  const [selectedTaskId, setSelectedTaskId] = useState(null);
  const [selectMode, setSelectMode] = useState(false);
  const [checkedTaskIds, setCheckedTaskIds] = useState(() => new Set());
  const [bulkError, setBulkError] = useState("");
  const [bulkNotice, setBulkNotice] = useState("");
  const [bulkActing, setBulkActing] = useState(false);
  const [lastOpenedTaskId, setLastOpenedTaskId] = useState(null);
  const openTask = useCallback((taskId) => {
    if (!taskId) return;
    setSelectedTaskId(taskId);
    setLastOpenedTaskId(taskId);
  }, []);
  const toggleChecked = useCallback((taskId) => {
    if (!taskId) return;
    setCheckedTaskIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  }, []);
  const toggleSelectMode = useCallback(() => {
    setSelectMode((prev) => !prev);
    setCheckedTaskIds(new Set());
    setBulkError("");
    setBulkNotice("");
  }, []);
  const [expandedPairs, setExpandedPairs] = useState(() => new Set());
  const togglePairExpanded = useCallback((pairKey) => {
    setExpandedPairs((prev) => {
      const next = new Set(prev);
      if (next.has(pairKey)) next.delete(pairKey);
      else next.add(pairKey);
      return next;
    });
  }, []);
  const [settled, setSettled] = useState([]);
  const [recentActivatedIds, setRecentActivatedIds] = useState([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [hoverTip, setHoverTip] = useState(null);
  const snapshotRef = useRef(null);
  const loadRef = useRef(0);
  const lastSeenRef = useRef(0);
  const sourceRef = useRef(null);
  const drillRef = useRef(null);
  const selectedProjectIdRef = useRef(null);
  const seenActiveProjectsRef = useRef(null);
  const autoSelectSeqRef = useRef(0);
  const hoverLeaveTimerRef = useRef(null);

  const clearHoverTimer = useCallback(() => {
    if (hoverLeaveTimerRef.current) {
      window.clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    clearHoverTimer();
  }, [clearHoverTimer]);

  const enterConnector = useCallback((connector, event, isGrouped) => {
    clearHoverTimer();
    setHoveredConnectorKey(connector.key);
    if (!connector.terminal || isGrouped) {
      setHoverTip({ key: connector.key, x: event.clientX, y: event.clientY });
    } else {
      setHoverTip(null);
    }
  }, [clearHoverTimer]);

  const moveConnector = useCallback((connector, event, isGrouped) => {
    clearHoverTimer();
    setHoveredConnectorKey((prev) => (prev === connector.key ? prev : connector.key));
    if (!connector.terminal || isGrouped) {
      setHoverTip({ key: connector.key, x: event.clientX, y: event.clientY });
    }
  }, [clearHoverTimer]);

  const leaveConnector = useCallback((connectorKey) => {
    clearHoverTimer();
    // Short grace window prevents flicker when gliding across a connector path onto its plate.
    hoverLeaveTimerRef.current = window.setTimeout(() => {
      hoverLeaveTimerRef.current = null;
      setHoveredConnectorKey((prev) => (prev === connectorKey ? null : prev));
      setHoverTip((prev) => (prev && prev.key === connectorKey ? null : prev));
    }, 75);
  }, [clearHoverTimer]);

  useEffect(() => {
    drillRef.current = drillSession;
  }, [drillSession]);

  useEffect(() => {
    selectedProjectIdRef.current = selectedProjectId;
  }, [selectedProjectId]);

  useEffect(() => {
    const tick = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, []);

  const fetchSessionTasks = useCallback(
    async (sessionId) => {
      try {
        const data = await listSessionTasks(apiBase, sessionId, SESSION_TASK_LIMIT);
        setSessionTasks(asArray(data?.tasks ?? data));
        setTasksError("");
        setSelectMode(false);
        setCheckedTaskIds(new Set());
        setBulkError("");
        setBulkNotice("");
      } catch (err) {
        setTasksError(errorText(err));
      } finally {
        setTasksLoading(false);
      }
    },
    [apiBase],
  );
  const doBulkDelete = useCallback(async () => {
    if (checkedTaskIds.size === 0 || bulkActing) return;
    setBulkActing(true);
    setBulkError("");
    setBulkNotice("");
    try {
      const deleted = await bulkDeleteTasks(apiBase, [...checkedTaskIds]);
      const count = Array.isArray(deleted) ? deleted.length : checkedTaskIds.size;
      setCheckedTaskIds(new Set());
      setBulkNotice(`Deleted ${count} task${count === 1 ? "" : "s"}.`);
      if (drillSession?.id) await fetchSessionTasks(drillSession.id);
    } catch (err) {
      setBulkError(errorText(err));
    } finally {
      setBulkActing(false);
    }
  }, [apiBase, checkedTaskIds, bulkActing, drillSession, fetchSessionTasks]);

  const openSession = useCallback(
    (project, session) => {
      selectedProjectIdRef.current = project.id;
      setSelectedProjectId(project.id);
      setSelectedAccountId(null);
      setTaskFilter("all");
      setDrillSession({ ...session, projectName: project.name, projectId: project.id });
      setTasksLoading(true);
      void fetchSessionTasks(session.id);
    },
    [fetchSessionTasks],
  );

  const handleActivatedProjects = useCallback(
    (nextSnapshot, preferredProjectId = null, preferredSessionId = null) => {
      const nextProjects = asArray(nextSnapshot?.projects);
      const currentActiveIds = new Set(
        nextProjects.filter(projectHasActiveConnector).map((p) => p.id),
      );
      const prevActiveIds = seenActiveProjectsRef.current;
      seenActiveProjectsRef.current = currentActiveIds;

      // First snapshot establishes baseline without stealing focus on load.
      if (prevActiveIds === null) return;

      const newlyActiveIds = nextProjects
        .filter((p) => currentActiveIds.has(p.id) && !prevActiveIds.has(p.id))
        .map((p) => p.id);

      if (newlyActiveIds.length === 0) return;

      // Re-order newly activated project(s) to the top of the list.
      setRecentActivatedIds((prev) => [
        ...newlyActiveIds,
        ...prev.filter((id) => !newlyActiveIds.includes(id) && currentActiveIds.has(id)),
      ]);

      const targetId =
        preferredProjectId && newlyActiveIds.includes(preferredProjectId)
          ? preferredProjectId
          : newlyActiveIds[0];
      const targetProject = nextProjects.find((p) => p.id === targetId);
      if (!targetProject) return;

      const seq = ++autoSelectSeqRef.current;
      selectedProjectIdRef.current = targetProject.id;
      setSelectedAccountId(null);
      setSelectedProjectId(targetProject.id);
      setDrillSession(null);
      setTaskFilter("all");
      setSessionsLoadingId(targetProject.id);
      setSessionsError("");

      void (async () => {
        try {
          const data = await listGraphProjectSessions(apiBase, targetProject.id, 50);
          if (seq !== autoSelectSeqRef.current) return;
          const list = asArray(data?.sessions ?? data);
          setSessionsByProject((prev) => ({
            ...prev,
            [targetProject.id]: list,
          }));
          if (selectedProjectIdRef.current !== targetProject.id) return;
          const latestProject =
            asArray(snapshotRef.current?.projects).find((p) => p.id === targetProject.id)
            || targetProject;
          const activeSession = findActiveSession(
            list,
            latestProject,
            targetProject.id === preferredProjectId ? preferredSessionId : null,
          );
          if (activeSession) {
            openSession(latestProject, activeSession);
          }
        } catch (err) {
          if (seq === autoSelectSeqRef.current) setSessionsError(errorText(err));
        } finally {
          setSessionsLoadingId((current) => (current === targetProject.id ? null : current));
        }
      })();
    },
    [apiBase, openSession],
  );

  const fetchSnapshot = useCallback(async ({ manual = false } = {}) => {
    const requestId = ++loadRef.current;
    if (manual) setRefreshing(true);
    try {
      const data = await getGraphSnapshot(apiBase, SNAPSHOT_LIMIT);
      if (requestId !== loadRef.current) return;
      lastSeenRef.current = Date.now();
      const next = data && typeof data === "object" ? data : { projects: [], instances: [] };
      snapshotRef.current = next;
      setSnapshot(next);
      setSettled(
        asArray(next.recentSettled).map((task) => ({
          taskId: task.taskId,
          projectId: task.projectId,
          agentName: task.agentName || "agent",
          status: task.status,
          model: task.model || "",
          account: task.account || null,
          createdAt: task.createdAt || null,
          updatedAt: task.updatedAt || null,
        })),
      );
      setStatus("ready");
      setStale(false);
      setError("");
      handleActivatedProjects(next);
    } catch (err) {
      if (requestId !== loadRef.current) return;
      if (isMissingApi(err)) {
        setStatus((prev) => (prev === "ready" ? prev : "unavailable"));
      } else if (snapshotRef.current != null) {
        setStale(true);
      } else {
        setStatus("unreachable");
        setError(errorText(err));
      }
    } finally {
      if (manual && requestId === loadRef.current) {
        setRefreshing(false);
      }
    }
  }, [apiBase, handleActivatedProjects]);

  // Mount: refetch snapshot first, then connect SSE; close on unmount.
  // Polling fallback + heartbeat staleness run only while mounted.
  // The 12s poll is strictly a fallback: while the SSE channel is healthy (recent frames, open source) and the tab
  // is visible, live events own all updates and the poll stays quiet. It fires only when the stream goes stale,
  // errors, or the tab was hidden (events may have been missed while throttled).
  useEffect(() => {
    let cancelled = false;
    let source = null;
    let debounce = null;
    (async () => {
      await Promise.resolve();
      if (cancelled) return;
      await fetchSnapshot();
      if (cancelled) return;
      lastSeenRef.current = Date.now();
      try {
        source = openGraphEvents(apiBase, {
          onOpen: () => {
            lastSeenRef.current = Date.now();
            setStale(false);
            sourceRef.current = source;
          },
          onEvent: ({ type, data }) => {
            lastSeenRef.current = Date.now();
            setStale(false);
            if (type === "heartbeat") return;
            if (type === "task.updated" || type === "task.created") {
              if (data && isTerminal(data.status)) {
                setSettled((prev) => [
                  ...prev.filter((item) => item.taskId !== data.taskId),
                  {
                    taskId: data.taskId,
                    projectId: data.projectId,
                    agentName: data.agentName || "agent",
                    status: data.status,
                    account: data.account || null,
                    model: data.model || "",
                    createdAt: data.createdAt || null,
                    updatedAt: new Date().toISOString(),
                  },
                ]);
              }
              const merged = mergeTaskEvent(snapshotRef.current, data);
              if (merged && merged !== snapshotRef.current) {
                snapshotRef.current = merged;
                setSnapshot(merged);
                handleActivatedProjects(
                  merged,
                  data?.projectId || null,
                  data?.sessionId || null,
                );
              }
              const drill = drillRef.current;
              if (drill && (!data?.sessionId || data.sessionId === drill.id)) {
                void fetchSessionTasks(drill.id);
              }
              return;
            }
            setSessionsByProject({});
            if (debounce) window.clearTimeout(debounce);
            debounce = window.setTimeout(() => {
              void fetchSnapshot();
              const drill = drillRef.current;
              if (drill) void fetchSessionTasks(drill.id);
            }, 400);
          },
          onError: () => {
            setStale(true);
            sourceRef.current = null;
          },
        });
      } catch {
        setStale(true);
      }
    })();
    const poll = window.setInterval(() => {
      if (document.hidden) return;
      if (sourceRef.current && Date.now() - lastSeenRef.current < HEARTBEAT_STALE_MS) return;
      void fetchSnapshot();
    }, POLL_MS);
    const watchdog = window.setInterval(() => {
      if (Date.now() - lastSeenRef.current > HEARTBEAT_STALE_MS) setStale(true);
    }, 5000);
    return () => {
      cancelled = true;
      if (debounce) window.clearTimeout(debounce);
      window.clearInterval(poll);
      window.clearInterval(watchdog);
      sourceRef.current = null;
      if (source) source.close();
    };
  }, [apiBase, fetchSnapshot, fetchSessionTasks, handleActivatedProjects]);

  const loadProjectSessions = useCallback(
    async (projectId, { force = false, autoSelectActive = false } = {}) => {
      const seq = autoSelectActive ? ++autoSelectSeqRef.current : autoSelectSeqRef.current;
      const project = asArray(snapshotRef.current?.projects).find((item) => item.id === projectId);
      const cached = sessionsByProject[projectId];
      if (!force && cached) {
        if (
          autoSelectActive
          && project
          && projectHasActiveConnector(project)
          && selectedProjectIdRef.current === projectId
        ) {
          const activeSession = findActiveSession(cached, project);
          if (activeSession) openSession(project, activeSession);
        }
        return;
      }
      setSessionsLoadingId(projectId);
      setSessionsError("");
      try {
        const data = await listGraphProjectSessions(apiBase, projectId, 50);
        const list = asArray(data?.sessions ?? data);
        setSessionsByProject((prev) => ({
          ...prev,
          [projectId]: list,
        }));
        if (
          autoSelectActive
          && seq === autoSelectSeqRef.current
          && selectedProjectIdRef.current === projectId
        ) {
          const latestProject =
            asArray(snapshotRef.current?.projects).find((item) => item.id === projectId)
            || project;
          if (latestProject && projectHasActiveConnector(latestProject)) {
            const activeSession = findActiveSession(list, latestProject);
            if (activeSession) openSession(latestProject, activeSession);
          }
        }
      } catch (err) {
        if (seq === autoSelectSeqRef.current) setSessionsError(errorText(err));
      } finally {
        setSessionsLoadingId((current) => (current === projectId ? null : current));
      }
    },
    [apiBase, sessionsByProject, openSession],
  );

  const selectProject = useCallback(
    (projectId) => {
      setSelectedAccountId(null);
      setDrillSession(null);
      setTaskFilter("all");
      if (selectedProjectId === projectId) {
        autoSelectSeqRef.current += 1;
        selectedProjectIdRef.current = null;
        setSelectedProjectId(null);
        return;
      }
      selectedProjectIdRef.current = projectId;
      setSelectedProjectId(projectId);
      const project = asArray(snapshotRef.current?.projects).find((item) => item.id === projectId);
      const shouldAutoSelect = projectHasActiveConnector(project);
      void loadProjectSessions(projectId, {
        force: shouldAutoSelect,
        autoSelectActive: shouldAutoSelect,
      });
    },
    [selectedProjectId, loadProjectSessions],
  );

  const selectAccount = useCallback((accountId) => {
    autoSelectSeqRef.current += 1;
    selectedProjectIdRef.current = null;
    setSelectedProjectId(null);
    setDrillSession(null);
    setSelectedAccountId((prev) => (prev === accountId ? null : accountId));
  }, []);

  // Remember the project/session scope across page switches: on first load, re-open the saved scope
  // (validating it against fresh data), then persist every change.
  const [selectionRestored, setSelectionRestored] = useState(false);
  useEffect(() => {
    if (selectionRestored || !snapshot) return undefined;
    let cancelled = false;
    (async () => {
      const done = () => {
        if (!cancelled) setSelectionRestored(true);
      };
      let saved = null;
      try {
        saved = JSON.parse(window.localStorage.getItem(TASK_GRAPH_SELECTION_KEY));
      } catch {
        saved = null;
      }
      if (!saved || typeof saved.projectId !== "string") {
        done();
        return;
      }
      const project = asArray(snapshot.projects).find((item) => item.id === saved.projectId);
      if (!project) {
        try {
          window.localStorage.removeItem(TASK_GRAPH_SELECTION_KEY);
        } catch {
          // Private mode: nothing persisted anyway.
        }
        done();
        return;
      }
      const restoreSeq = autoSelectSeqRef.current;
      try {
        const data = await listGraphProjectSessions(apiBase, project.id, 50);
        if (cancelled || restoreSeq !== autoSelectSeqRef.current) return;
        const list = asArray(data?.sessions ?? data);
        setSessionsByProject((prev) => ({ ...prev, [project.id]: list }));
        const latestProject =
          asArray(snapshotRef.current?.projects).find((item) => item.id === project.id)
          || project;
        const session = saved.sessionId
          ? list.find((item) => item.id === saved.sessionId)
          : (projectHasActiveConnector(latestProject) ? findActiveSession(list, latestProject) : null);
        if (session) openSession(latestProject, session);
        else {
          selectedProjectIdRef.current = latestProject.id;
          setSelectedProjectId(latestProject.id);
        }
      } catch {
        // Start unfiltered when the saved scope cannot be restored.
      } finally {
        done();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [snapshot, selectionRestored, apiBase, fetchSessionTasks, openSession]);

  useEffect(() => {
    if (!selectionRestored) return;
    try {
      window.localStorage.setItem(
        TASK_GRAPH_SELECTION_KEY,
        JSON.stringify({
          projectId: drillSession?.projectId ?? selectedProjectId,
          sessionId: drillSession?.id ?? null,
        }),
      );
    } catch {
      // Private mode: keep it for this mount only.
    }
  }, [selectionRestored, drillSession, selectedProjectId]);

  const projects = useMemo(() => {
    const base = asArray(snapshot?.projects);
    if (recentActivatedIds.length === 0 || base.length <= 1) return base;
    const rank = new Map();
    let idx = 0;
    for (const id of recentActivatedIds) {
      if (!rank.has(id)) {
        rank.set(id, idx);
        idx += 1;
      }
    }
    return base.slice().sort((a, b) => {
      const aActive = projectHasActiveConnector(a);
      const bActive = projectHasActiveConnector(b);
      if (aActive !== bActive) return aActive ? -1 : 1;
      if (aActive && bActive) {
        const ra = rank.has(a.id) ? rank.get(a.id) : Infinity;
        const rb = rank.has(b.id) ? rank.get(b.id) : Infinity;
        if (ra !== rb) return ra - rb;
      }
      return 0;
    });
  }, [snapshot, recentActivatedIds]);
  const accounts = useMemo(() => {
    const list = asArray(snapshot?.accounts).slice();
    const known = new Set(list.map((item) => item.id));
    for (const project of projects) {
      for (const task of asArray(project.runningTasks)) {
        if (task.account && !known.has(task.account.id)) {
          known.add(task.account.id);
          list.push(task.account);
        }
      }
    }
    for (const item of settled) {
      if (item.account && !known.has(item.account.id)) {
        known.add(item.account.id);
        list.push(item.account);
      }
    }
    return list;
  }, [snapshot, projects, settled]);

  const rawTasks = useMemo(() => {
    const items = [];
    const seen = new Set();
    for (const project of projects) {
      for (const task of asArray(project.runningTasks)) {
        const key = `${project.id}-${task.taskId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({
          key,
          taskId: task.taskId,
          projectId: project.id,
          projectName: project.name,
          agentName: task.agentName || "agent",
          model: task.model || "",
          status: task.status || "PROCESSING",
          account: task.account || null,
          createdAt: task.createdAt || null,
          settled: false,
        });
      }
    }
    for (const item of settled) {
      const key = `${item.projectId}-${item.taskId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const proj = projects.find((entry) => entry.id === item.projectId);
      items.push({
        key,
        taskId: item.taskId,
        projectId: item.projectId,
        projectName: proj?.name || item.projectId,
        agentName: item.agentName || "agent",
        model: item.model || "",
        status: item.status || "COMPLETED",
        account: item.account || null,
        createdAt: item.createdAt || null,
        updatedAt: item.updatedAt || null,
        settled: true,
      });
    }
    items.sort((a, b) => {
      if (!a.createdAt && !b.createdAt) return 0;
      if (!a.createdAt) return 1;
      if (!b.createdAt) return -1;
      return b.createdAt < a.createdAt ? -1 : b.createdAt > a.createdAt ? 1 : 0;
    });
    return items;
  }, [projects, settled]);

  const layout = useMemo(() => {
    const width = 960;
    const projectX = 20;
    const projectW = 240;
    const accountW = 244;
    const accountX = width - accountW - 20;
    const baseNodeH = 68;
    const rowGap = 18;
    const headerTop = 42;
    const labelH = 22;

    const projectIdSet = new Set(projects.map((p) => p.id));
    const accountIdSet = new Set(accounts.map((a) => a.id));

    // Only keep tasks whose endpoints are both present on the canvas.
    const linkedTasks = rawTasks.filter(
      (task) => task.account && projectIdSet.has(task.projectId) && accountIdSet.has(task.account.id),
    );

    // Collapse terminal lanes per project→account pair into one grouped connector, so settled
    // history reads as a single lane beside the live ones. Expanded pairs keep individual lanes.
    const terminalByPair = new Map();
    for (const task of linkedTasks) {
      if (!isTerminal(task.status)) continue;
      const pairKey = `${task.projectId}::${task.account.id}`;
      if (!terminalByPair.has(pairKey)) terminalByPair.set(pairKey, []);
      terminalByPair.get(pairKey).push(task);
    }
    const groupEntry = (pairKey, projectId, accountId) => {
      const members = terminalByPair.get(pairKey) || [];
      const doneCount = members.filter((t) => statusCategory(t.status) === "done").length;
      const createdAts = members.map((t) => t.createdAt).filter(Boolean);
      return {
        key: `grouped:${pairKey}`,
        taskId: null,
        projectId,
        account: { id: accountId },
        agentName: null,
        model: null,
        status: "GROUPED",
        createdAt: createdAts.length ? createdAts.reduce((a, b) => (a < b ? a : b)) : null,
        isGroup: true,
        pairKey,
        memberIds: members.map((t) => t.taskId),
        doneCount,
        failedCount: members.length - doneCount,
      };
    };
    const laneTasks = [];
    const emittedGroups = new Set();
    for (const task of linkedTasks) {
      const pairKey = `${task.projectId}::${task.account.id}`;
      if (isTerminal(task.status) && !expandedPairs.has(pairKey)) {
        if (!emittedGroups.has(pairKey)) {
          emittedGroups.add(pairKey);
          laneTasks.push(groupEntry(pairKey, task.projectId, task.account.id));
        }
        continue;
      }
      laneTasks.push(task);
    }

    // Count lanes per node so heavily connected nodes expand slightly instead of crowding ports.
    const outTotals = new Map();
    const inTotals = new Map();
    const pairTotals = new Map();
    for (const task of laneTasks) {
      outTotals.set(task.projectId, (outTotals.get(task.projectId) || 0) + 1);
      inTotals.set(task.account.id, (inTotals.get(task.account.id) || 0) + 1);
      const pairKey = `${task.projectId}::${task.account.id}`;
      pairTotals.set(pairKey, (pairTotals.get(pairKey) || 0) + 1);
    }

    const nodeHeightForCount = (count) => (count <= 3 ? baseNodeH : Math.max(baseNodeH, 32 + (count - 1) * 14));

    // Initial node Y placement with adaptive heights.
    const projectBoxes = [];
    let projectCursorY = headerTop;
    for (const project of projects) {
      const h = nodeHeightForCount(outTotals.get(project.id) || 0);
      projectBoxes.push({ project, x: projectX, y: projectCursorY, w: projectW, h });
      projectCursorY += h + rowGap;
    }

    const accountActiveCounts = new Map();
    const accountTotalCounts = new Map();
    for (const task of linkedTasks) {
      const aid = task.account.id;
      accountTotalCounts.set(aid, (accountTotalCounts.get(aid) || 0) + 1);
      if (statusCategory(task.status) === "active") {
        accountActiveCounts.set(aid, (accountActiveCounts.get(aid) || 0) + 1);
      }
    }

    const accountBoxes = [];
    let accountCursorY = headerTop;
    for (const account of accounts) {
      const h = nodeHeightForCount(inTotals.get(account.id) || 0);
      accountBoxes.push({
        account,
        x: accountX,
        y: accountCursorY,
        w: accountW,
        h,
        activeCount: accountActiveCounts.get(account.id) || 0,
        totalCount: accountTotalCounts.get(account.id) || 0,
      });
      accountCursorY += h + rowGap;
    }

    const projectById = new Map(projectBoxes.map((b) => [b.project.id, b]));
    const accountById = new Map(accountBoxes.map((b) => [b.account.id, b]));

    // Annotate lanes with category metadata and pre-sort ports to minimize edge crossings:
    // outgoing ports order by target Y; incoming ports order by source Y.
    const laneMeta = laneTasks.map((task, origIndex) => {
      const isGroup = Boolean(task.isGroup);
      const category = isGroup ? "grouped" : statusCategory(task.status);
      return {
        task,
        origIndex,
        isGroup,
        category,
        pairKey: `${task.projectId}::${task.account.id}`,
        source: projectById.get(task.projectId),
        target: accountById.get(task.account.id),
      };
    });

    const outOrderMap = new Map();
    for (const project of projects) {
      const outgoing = laneMeta
        .filter((m) => m.task.projectId === project.id)
        .sort(
          (a, b) =>
            a.target.y - b.target.y
            || lanePriority(a.category) - lanePriority(b.category)
            || a.origIndex - b.origIndex,
        );
      outgoing.forEach((m, idx) => outOrderMap.set(m.task.key, idx));
    }

    const inOrderMap = new Map();
    for (const account of accounts) {
      const incoming = laneMeta
        .filter((m) => m.task.account.id === account.id)
        .sort(
          (a, b) =>
            a.source.y - b.source.y
            || lanePriority(a.category) - lanePriority(b.category)
            || a.origIndex - b.origIndex,
        );
      incoming.forEach((m, idx) => inOrderMap.set(m.task.key, idx));
    }

    // Order parallel lanes within each project→account pair consistently from top to bottom.
    const pairOrderMap = new Map();
    const pairGroups = new Map();
    for (const m of laneMeta) {
      if (!pairGroups.has(m.pairKey)) pairGroups.set(m.pairKey, []);
      pairGroups.get(m.pairKey).push(m);
    }
    for (const [, members] of pairGroups) {
      members.sort(
        (a, b) =>
          (outOrderMap.get(a.task.key) ?? 0) - (outOrderMap.get(b.task.key) ?? 0)
          || lanePriority(a.category) - lanePriority(b.category)
          || a.origIndex - b.origIndex,
      );
      members.forEach((m, idx) => pairOrderMap.set(m.task.key, idx));
    }

    const corridorSpan = accountX - (projectX + projectW);
    const connectors = laneMeta.map(({ task, isGroup, category, pairKey, source, target }) => {
      const outIdx = outOrderMap.get(task.key) || 0;
      const inIdx = inOrderMap.get(task.key) || 0;
      const pairIdx = pairOrderMap.get(task.key) || 0;
      const pairCount = pairTotals.get(pairKey) || 1;

      // Scale vertical bow smoothly for parallel edges so bundles fan out gracefully without exploding.
      const maxSpread = pairCount <= 1 ? 0 : Math.min(34, 118 / Math.max(1, pairCount - 1));
      const laneStep = pairCount <= 1 ? 0 : Math.max(24, maxSpread);
      const laneOffset = pairCount <= 1 ? 0 : (pairIdx - (pairCount - 1) / 2) * laneStep;

      const sx = source.x + source.w;
      const sy = distributedPortY(source.y, source.h, outIdx, outTotals.get(task.projectId) || 1);
      const tx = target.x;
      const ty = distributedPortY(target.y, target.h, inIdx, inTotals.get(task.account.id) || 1);

      // Gentle horizontal-tangent cubic S-curve with symmetric parallel bowing.
      const handleDx = corridorSpan * (pairCount > 1 ? 0.36 : 0.42);
      const bowY = laneOffset * (pairCount > 1 ? 0.96 : 0);
      const p0 = { x: sx, y: sy };
      const p1 = { x: sx + handleDx, y: sy + bowY };
      const p2 = { x: tx - handleDx, y: ty + bowY };
      const p3 = { x: tx, y: ty };
      const path = `M ${p0.x} ${p0.y} C ${p1.x} ${p1.y}, ${p2.x} ${p2.y}, ${p3.x} ${p3.y}`;

      const names = [task.agentName, task.model].filter(Boolean);
      const groupTotal = (task.doneCount || 0) + (task.failedCount || 0);
      const displayLabel = isGroup
        ? `${groupTotal} settled`
        : truncateLabel(names.length ? names.join(" · ") : "agent", 24);
      const labelW = Math.min(198, Math.max(82, Math.round(displayLabel.length * 6.2 + 34)));
      const midPt = cubicPoint(p0, p1, p2, p3, 0.5);
      const terminal = isGroup ? true : isTerminal(task.status);

      return {
        key: task.key,
        taskId: task.taskId,
        projectId: task.projectId,
        accountId: task.account.id,
        createdAt: task.createdAt || null,
        model: task.model || null,
        path,
        p0,
        p1,
        p2,
        p3,
        sx,
        sy,
        tx,
        ty,
        labelX: midPt.x,
        labelY: midPt.y,
        labelW,
        labelH,
        labelT: 0.5,
        label: displayLabel,
        fullLabel: isGroup
          ? `${task.doneCount || 0} completed · ${task.failedCount || 0} failed — click to expand`
          : names.join(" · ") || "agent",
        agentName: task.agentName,
        status: task.status,
        category,
        terminal,
        isGroup,
        pairKey: task.pairKey || null,
        memberIds: task.memberIds || null,
        doneCount: task.doneCount || 0,
        failedCount: task.failedCount || 0,
      };
    });

    // Anchor every label plate cleanly along its own Bézier curve while avoiding plate overlaps.
    // Higher-priority routes (active, queued) claim t = 0.5 first; crossing/parallel neighbors
    // slide smoothly left/right along their own curves inside the routing corridor.
    const candidateTs = [0.5, 0.36, 0.64, 0.28, 0.72, 0.43, 0.57, 0.22, 0.78];
    const placed = [];
    const placementOrder = connectors
      .slice()
      .sort(
        (a, b) =>
          lanePriority(a.category) - lanePriority(b.category)
          || a.labelY - b.labelY,
      );
    for (const item of placementOrder) {
      let chosen = null;
      let fallback = null;
      let minOverlapScore = Infinity;
      const minX = item.sx + item.labelW / 2 + 14;
      const maxX = item.tx - item.labelW / 2 - 20;

      for (const t of candidateTs) {
        const pt = cubicPoint(item.p0, item.p1, item.p2, item.p3, t);
        if (minX <= maxX && (pt.x < minX || pt.x > maxX)) continue;
        const candidate = { labelX: pt.x, labelY: pt.y, labelW: item.labelW, labelH: item.labelH };
        let overlapScore = 0;
        for (const other of placed) {
          if (boxesOverlap(candidate, other, 8, 5)) {
            const dx = (candidate.labelW + other.labelW) / 2 + 8 - Math.abs(candidate.labelX - other.labelX);
            const dy = candidate.labelH + 5 - Math.abs(candidate.labelY - other.labelY);
            overlapScore += Math.max(0, dx) * Math.max(0, dy);
          }
        }
        if (overlapScore === 0) {
          chosen = { ...candidate, t };
          break;
        }
        if (overlapScore < minOverlapScore) {
          minOverlapScore = overlapScore;
          fallback = { ...candidate, t };
        }
      }
      if (chosen) {
        item.labelX = chosen.labelX;
        item.labelY = chosen.labelY;
        item.labelT = chosen.t;
      } else if (fallback) {
        item.labelX = fallback.labelX;
        item.labelY = fallback.labelY;
        item.labelT = fallback.t;
      }
      placed.push(item);
    }

    // Clamp top overflow if parallel fanning arches above the top column headers.
    let minGraphY = headerTop;
    for (const item of connectors) {
      minGraphY = Math.min(minGraphY, item.labelY - item.labelH / 2 - 8, item.p1.y - 6, item.p2.y - 6);
    }
    const shiftY = minGraphY < 32 ? Math.ceil(32 - minGraphY) : 0;
    if (shiftY > 0) {
      for (const box of projectBoxes) box.y += shiftY;
      for (const box of accountBoxes) box.y += shiftY;
      for (const item of connectors) {
        item.sy += shiftY;
        item.ty += shiftY;
        item.p0.y += shiftY;
        item.p1.y += shiftY;
        item.p2.y += shiftY;
        item.p3.y += shiftY;
        item.labelY += shiftY;
        item.path = `M ${item.p0.x} ${item.p0.y} C ${item.p1.x} ${item.p1.y}, ${item.p2.x} ${item.p2.y}, ${item.p3.x} ${item.p3.y}`;
      }
    }

    // Paint settled connectors beneath queued and active streams so live traffic stays unobstructed.
    const layerRank = (item) => (item.category === "active" ? 2 : item.category === "queued" ? 1 : 0);
    connectors.sort((a, b) => layerRank(a) - layerRank(b));

    const projectsBottom = projectBoxes.length
      ? projectBoxes[projectBoxes.length - 1].y + projectBoxes[projectBoxes.length - 1].h + 20
      : 96 + shiftY;
    const accountsBottom = accountBoxes.length
      ? accountBoxes[accountBoxes.length - 1].y + accountBoxes[accountBoxes.length - 1].h + 20
      : 96 + shiftY;
    const maxCurveY = connectors.reduce(
      (max, item) => Math.max(max, item.labelY + 24, item.p1.y + 14, item.p2.y + 14, item.sy + 16, item.ty + 16),
      0,
    );
    const height = Math.max(projectsBottom, accountsBottom, maxCurveY, 176);

    return {
      projectBoxes,
      accountBoxes,
      connectors,
      width,
      height,
      fieldX: projectX + projectW + 4,
      fieldW: accountX - (projectX + projectW) - 8,
      accountX,
    };
  }, [projects, accounts, rawTasks, expandedPairs]);

  const hoveredConnectorIdx = hoveredConnectorKey
    ? layout.connectors.findIndex((item) => item.key === hoveredConnectorKey)
    : -1;
  const activeHoveredConnector = hoveredConnectorIdx >= 0
    ? layout.connectors[hoveredConnectorIdx]
    : null;
  const activeHoverKey = activeHoveredConnector ? activeHoveredConnector.key : null;

  const hoveredTipConnector = hoverTip && hoverTip.key === activeHoverKey
    ? activeHoveredConnector
    : null;
  const showHoverTip = Boolean(
    hoveredTipConnector
      && (hoveredTipConnector.category === "grouped"
        || (!isTerminal(hoveredTipConnector.status) && hoveredTipConnector.createdAt)),
  );

  const activeSelectionProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) || null,
    [projects, selectedProjectId],
  );
  const activeSelectionAccount = useMemo(
    () => accounts.find((a) => a.id === selectedAccountId) || null,
    [accounts, selectedAccountId],
  );

  const hasFocusFilter = Boolean(selectedProjectId || selectedAccountId || activeHoverKey);

  const focusedProjectIds = useMemo(() => {
    const set = new Set();
    if (selectedProjectId) set.add(selectedProjectId);
    if (selectedAccountId) {
      for (const c of layout.connectors) {
        if (c.accountId === selectedAccountId) set.add(c.projectId);
      }
    }
    if (activeHoveredConnector) {
      set.add(activeHoveredConnector.projectId);
    }
    return set;
  }, [selectedProjectId, selectedAccountId, activeHoveredConnector, layout.connectors]);

  const focusedAccountIds = useMemo(() => {
    const set = new Set();
    if (selectedAccountId) set.add(selectedAccountId);
    if (selectedProjectId) {
      for (const c of layout.connectors) {
        if (c.projectId === selectedProjectId) set.add(c.accountId);
      }
    }
    if (activeHoveredConnector) {
      set.add(activeHoveredConnector.accountId);
    }
    return set;
  }, [selectedProjectId, selectedAccountId, activeHoveredConnector, layout.connectors]);

  // DOM layer grouping depends strictly on project/account selection — never on hover —
  // so hovering a route never reparents elements beneath the cursor.
  const isSelectionFocused = useCallback(
    (connector) => {
      if (!selectedProjectId && !selectedAccountId) return true;
      if (selectedProjectId && connector.projectId === selectedProjectId) return true;
      if (selectedAccountId && connector.accountId === selectedAccountId) return true;
      return false;
    },
    [selectedProjectId, selectedAccountId],
  );

  const activeRunningCount = useMemo(
    () => projects.reduce((sum, item) => sum + asArray(item.runningTasks).length, 0),
    [projects],
  );

  const filteredSessionTasks = useMemo(() => {
    if (taskFilter === "all") return sessionTasks;
    return sessionTasks.filter((task) => statusCategory(task.status) === taskFilter);
  }, [sessionTasks, taskFilter]);

  const accountTasks = useMemo(() => {
    if (!selectedAccountId) return [];
    return rawTasks.filter((task) => task.account?.id === selectedAccountId);
  }, [rawTasks, selectedAccountId]);

  if (status === "loading" && !snapshot) {
    return (
      <div className="tg-page">
        <div className="tg-empty-panel">
          <p className="muted">Loading task graph…</p>
        </div>
      </div>
    );
  }
  if (status === "unavailable" && !snapshot) {
    return (
      <div className="tg-page">
        <div className="tg-empty-panel">
          <h2>Task Graph</h2>
          <p className="muted">
            Task graph is not available on this backend (the graph endpoints are missing).
          </p>
        </div>
      </div>
    );
  }
  if (status === "unreachable" && !snapshot) {
    return (
      <div className="tg-page">
        <div className="tg-empty-panel">
          <h2>Task Graph</h2>
          <p className="error">{error || "Could not load the task graph."}</p>
          <button type="button" className="mini" onClick={() => void fetchSnapshot({ manual: true })}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  const selectedSessions = activeSelectionProject
    ? sessionsByProject[activeSelectionProject.id] || []
    : [];
  const isSessionsLoading = Boolean(
    activeSelectionProject && sessionsLoadingId === activeSelectionProject.id,
  );

  return (
    <div className="tg-page">
      <div className="tg-head">
        <div>
          <h2>Task Graph</h2>
          <div className="tg-summary-meta tabular">
            <span>
              {projects.length} {projects.length === 1 ? "project" : "projects"}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {activeRunningCount} active {activeRunningCount === 1 ? "task" : "tasks"}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {accounts.length} {accounts.length === 1 ? "account" : "accounts"}
            </span>
            <span aria-hidden="true">·</span>
            <span className="tg-live-status">
              <span
                className={`dot ${
                  health?.state === "down"
                    ? "dot-down"
                    : stale
                      ? "dot-checking"
                      : "dot-ok"
                }`}
                aria-hidden="true"
              />
              <span>
                {health?.state === "down"
                  ? "API unreachable"
                  : stale
                    ? "Reconnecting…"
                    : "Live updates"}
              </span>
            </span>
          </div>
        </div>
        <div className="tg-head-actions">
          <div className="tg-legend" aria-label="Connection legend">
            <span className="tg-legend-item">
              <svg className="tg-legend-svg" viewBox="0 0 28 10" width="28" height="10" aria-hidden="true">
                <line x1="1" y1="5" x2="21" y2="5" className="tg-legend-rail is-active" />
                <line x1="1" y1="5" x2="21" y2="5" className="tg-legend-flow" />
                <polygon points="20,2 27,5 20,8 21.8,5" className="tg-arrow is-active" />
              </svg>
              Active
            </span>
            <span className="tg-legend-item">
              <svg className="tg-legend-svg" viewBox="0 0 28 10" width="28" height="10" aria-hidden="true">
                <line x1="1" y1="5" x2="21" y2="5" className="tg-legend-settled is-done" />
                <polygon points="20,2 27,5 20,8 21.8,5" className="tg-arrow is-done" />
              </svg>
              Settled
            </span>
            <span className="tg-legend-item">
              <svg className="tg-legend-svg" viewBox="0 0 28 10" width="28" height="10" aria-hidden="true">
                <line x1="1" y1="5" x2="21" y2="5" className="tg-legend-settled is-failed" />
                <polygon points="20,2 27,5 20,8 21.8,5" className="tg-arrow is-failed" />
              </svg>
              Failed
            </span>
          </div>
          <button
            type="button"
            className="ghost tg-refresh-btn"
            disabled={refreshing}
            onClick={() => void fetchSnapshot({ manual: true })}
          >
            <svg
              className={refreshing ? "tg-spin" : ""}
              viewBox="0 0 16 16"
              width="13"
              height="13"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" />
              <polyline points="13.8 2.4 13.8 5.2 11 5.2" />
            </svg>
            <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
          </button>
        </div>
      </div>

      {health?.state === "down" && (
        <p className="error">API unreachable — showing the last snapshot if available.</p>
      )}
      {stale && snapshot && (
        <p className="tg-stale" role="status">
          Live updates paused — showing the last snapshot while reconnecting.
        </p>
      )}

      <div className="tg-workspace">
        <section className="tg-panel tg-canvas-panel" aria-label="Task routing graph">
          {projects.length === 0 && accounts.length === 0 ? (
            <div className="tg-canvas-empty">
              <p className="muted">No active projects or provider accounts recorded yet.</p>
            </div>
          ) : (
            <div className="tg-svg-scroll">
              <svg
                className={`tg-svg${activeHoverKey ? " has-hover-focus" : ""}`}
                viewBox={`0 0 ${layout.width} ${layout.height}`}
                role="img"
                aria-label="Project to provider account routing graph"
              >
                <defs>
                  <pattern
                    id="tg-dot-grid"
                    width="18"
                    height="18"
                    patternUnits="userSpaceOnUse"
                  >
                    <circle cx="9" cy="9" r="1" className="tg-grid-dot" />
                  </pattern>
                  {[
                    { id: "active", cls: "is-active" },
                    { id: "queued", cls: "is-queued" },
                    { id: "done", cls: "is-done" },
                    { id: "failed", cls: "is-failed" },
                  ].map((item) => (
                    <marker
                      key={item.id}
                      id={`tg-arrow-${item.id}`}
                      viewBox="0 0 10 10"
                      refX="13.2"
                      refY="5"
                      markerWidth="9"
                      markerHeight="9"
                      markerUnits="userSpaceOnUse"
                      orient="auto"
                    >
                      <path d="M 0 1 L 10 5 L 0 9 L 2.4 5 z" className={`tg-arrow ${item.cls}`} />
                    </marker>
                  ))}
                  {layout.projectBoxes.map((box, idx) => (
                    <clipPath key={`clip-p-${box.project.id}`} id={`tg-clip-p-${idx}`}>
                      <rect x={box.x + 12} y={box.y + 4} width={box.w - 24} height={box.h - 8} rx="4" />
                    </clipPath>
                  ))}
                  {layout.accountBoxes.map((box, idx) => (
                    <clipPath key={`clip-a-${box.account.id}`} id={`tg-clip-a-${idx}`}>
                      <rect
                        x={box.x + 12}
                        y={box.y + 4}
                        width={box.w - (box.totalCount > 0 ? 64 : 24)}
                        height={box.h - 8}
                        rx="4"
                      />
                    </clipPath>
                  ))}
                </defs>

                <rect
                  x={layout.fieldX}
                  y={32}
                  width={layout.fieldW}
                  height={Math.max(120, layout.height - 44)}
                  rx="12"
                  fill="url(#tg-dot-grid)"
                  className="tg-canvas-field"
                />

                <text x={22} y={20} className="tg-col-label">
                  Projects
                </text>
                <text
                  x={layout.fieldX + layout.fieldW / 2}
                  y={20}
                  textAnchor="middle"
                  className="tg-col-label"
                >
                  Active &amp; recent routes
                </text>
                <text x={layout.accountX + 2} y={20} className="tg-col-label">
                  Provider accounts
                </text>

                {(() => {
                  const connectorMatchesTask = (connector, targetId) => (
                    Boolean(targetId)
                    && (connector.taskId === targetId
                      || (connector.memberIds != null && connector.memberIds.includes(targetId)))
                  );

                  const connectorMeta = (connector) => {
                    const focused = isSelectionFocused(connector);
                    const isActive = connector.category === "active";
                    const isQueued = connector.category === "queued";
                    const isDone = connector.category === "done";
                    const isFailed = connector.category === "failed";
                    const isGrouped = connector.category === "grouped";
                    const isSelected = connectorMatchesTask(connector, selectedTaskId);
                    const isLastOpened = !isSelected && connectorMatchesTask(connector, lastOpenedTaskId);
                    const stateCls = isActive
                      ? "is-active"
                      : isQueued
                        ? "is-queued"
                        : isFailed
                          ? "is-failed"
                          : "is-done";
                    const markerId = isGrouped ? "tg-arrow-done" : `tg-arrow-${connector.category}`;
                    return { focused, isActive, isQueued, isDone, isFailed, isGrouped, isSelected, isLastOpened, stateCls, markerId };
                  };

                  const bindPointer = (connector, isGrouped) => ({
                    onMouseEnter: (event) => enterConnector(connector, event, isGrouped),
                    onMouseMove: (event) => moveConnector(connector, event, isGrouped),
                    onMouseLeave: () => leaveConnector(connector.key),
                    onClick: () => {
                      if (isGrouped) togglePairExpanded(connector.pairKey);
                      else openTask(connector.taskId);
                    },
                  });

                  // Stable ranking independent of hover so plates never reorder underneath the cursor.
                  const plateRank = (c) => {
                    const selected = connectorMatchesTask(c, selectedTaskId);
                    if (selected) return 5;
                    const lastOpened = connectorMatchesTask(c, lastOpenedTaskId);
                    if (lastOpened) return 4;
                    const focused = isSelectionFocused(c);
                    if (focused && c.category === "active") return 3;
                    if (focused && c.category === "queued") return 2;
                    if (focused) return 1;
                    return 0;
                  };

                  const renderConnectorPath = (connector, idx, isHoverOverlay = false) => {
                    const { focused, isActive, isQueued, isGrouped, isSelected, isLastOpened, stateCls, markerId } = connectorMeta(connector);
                    const showLiveEffects = isActive && (focused || isHoverOverlay);
                    return (
                      <g
                        key={isHoverOverlay ? `hover:${connector.key}` : connector.key}
                        className={`tg-connector-group ${stateCls}${isHoverOverlay ? " is-hovered" : ""}${isSelected ? " is-selected" : ""}${isLastOpened ? " is-last-opened" : ""}`}
                        aria-hidden="true"
                        {...(isHoverOverlay ? {} : bindPointer(connector, isGrouped))}
                      >
                        {!isHoverOverlay && (
                          <path d={connector.path} className="tg-connector-hit" fill="none" />
                        )}
                        <path d={connector.path} className={`tg-connector-halo ${stateCls}`} fill="none" />
                        {(isActive || isQueued) && (
                          <path d={connector.path} className={`tg-connector-track ${stateCls}`} fill="none" />
                        )}
                        <path
                          d={connector.path}
                          className={`tg-connector ${stateCls}`}
                          markerEnd={`url(#${markerId})`}
                          fill="none"
                        />
                        {showLiveEffects && (
                          <g className="tg-connector-packet" aria-hidden="true">
                            <circle r="5.5" className="tg-packet-glow" />
                            <circle r="2.75" className="tg-packet-core" />
                            <animateMotion
                              dur="2.1s"
                              begin={`${-((idx % 5) * 0.42).toFixed(2)}s`}
                              repeatCount="indefinite"
                              path={connector.path}
                            />
                          </g>
                        )}
                        {showLiveEffects && (
                          <circle
                            cx={connector.sx}
                            cy={connector.sy}
                            r="4.5"
                            className="tg-port-ping"
                            aria-hidden="true"
                          />
                        )}
                        <circle
                          cx={connector.sx}
                          cy={connector.sy}
                          r="3.2"
                          className={`tg-port ${stateCls}`}
                        />
                        <circle
                          cx={connector.tx}
                          cy={connector.ty}
                          r="3"
                          className={`tg-port-target ${stateCls}`}
                        />
                      </g>
                    );
                  };

                  const renderPlate = (connector, isHoverOverlay = false) => {
                    const { focused, isActive, isQueued, isDone, isFailed, isGrouped, isSelected, isLastOpened, stateCls } = connectorMeta(connector);
                    const iconX = connector.labelX - connector.labelW / 2 + 12;
                    const plateX = connector.labelX - connector.labelW / 2;
                    const plateY = connector.labelY - 11;
                    return (
                      <g
                        key={isHoverOverlay ? `hover-plate:${connector.key}` : `plate:${connector.key}`}
                        className={`tg-connector-group tg-plate-group ${stateCls}${isHoverOverlay ? " is-hovered" : ""}${isSelected ? " is-selected" : ""}${isLastOpened ? " is-last-opened" : ""}`}
                        tabIndex={isHoverOverlay ? undefined : 0}
                        role={isHoverOverlay ? undefined : "button"}
                        aria-hidden={isHoverOverlay ? "true" : undefined}
                        aria-label={isHoverOverlay
                          ? undefined
                          : `${isGrouped ? `Inspect ${connector.fullLabel}` : `Inspect task ${connector.fullLabel}`}${isLastOpened ? " (last viewed)" : ""}`}
                        {...(isHoverOverlay ? {} : bindPointer(connector, isGrouped))}
                        onKeyDown={isHoverOverlay ? undefined : (event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            if (isGrouped) togglePairExpanded(connector.pairKey);
                            else openTask(connector.taskId);
                          }
                        }}
                      >
                        <rect
                          x={plateX}
                          y={connector.labelY - 9.5}
                          width={connector.labelW}
                          height={22}
                          rx="6"
                          className="tg-connector-plate-shadow"
                          aria-hidden="true"
                        />
                        {isLastOpened && (
                          <rect
                            x={plateX - 3}
                            y={plateY - 3}
                            width={connector.labelW + 6}
                            height={28}
                            rx="8"
                            fill="none"
                            className="tg-connector-plate-last"
                            aria-hidden="true"
                          />
                        )}
                        <rect
                          x={plateX}
                          y={plateY}
                          width={connector.labelW}
                          height={22}
                          rx="6"
                          className={`tg-connector-plate ${stateCls}`}
                        />
                        <g
                          transform={`translate(${iconX}, ${connector.labelY})`}
                          className={`tg-plate-status ${stateCls}${isGrouped ? " is-grouped" : ""}`}
                          aria-hidden="true"
                        >
                          {isActive && (
                            <>
                              {(focused || isHoverOverlay) && <circle r="5" className="tg-plate-pulse" />}
                              <circle r="2.6" className="tg-plate-dot" />
                            </>
                          )}
                          {isQueued && <circle r="3" className="tg-plate-ring" />}
                          {isGrouped && (
                            <path
                              d="M -3.8 -2.2 L 0 -4.2 L 3.8 -2.2 L 0 -0.2 Z M -3.8 0.9 L 0 2.9 L 3.8 0.9"
                              className="tg-plate-glyph"
                              fill="none"
                            />
                          )}
                          {isDone && (
                            <path
                              d="M -3.4 0.3 L -1 2.7 L 3.6 -2.4"
                              className="tg-plate-glyph"
                              fill="none"
                            />
                          )}
                          {isFailed && (
                            <path
                              d="M -2.6 -2.6 L 2.6 2.6 M 2.6 -2.6 L -2.6 2.6"
                              className="tg-plate-glyph"
                              fill="none"
                            />
                          )}
                        </g>
                        <text
                          x={connector.labelX + 7}
                          y={connector.labelY + 3.5}
                          textAnchor="middle"
                          className="tg-connector-label"
                        >
                          {connector.label}
                        </text>
                      </g>
                    );
                  };

                  const dimmedConnectors = [];
                  const focusedConnectors = [];
                  for (let idx = 0; idx < layout.connectors.length; idx += 1) {
                    const connector = layout.connectors[idx];
                    if (isSelectionFocused(connector)) {
                      focusedConnectors.push({ connector, idx });
                    } else {
                      dimmedConnectors.push({ connector, idx });
                    }
                  }

                  const orderedPlates = layout.connectors.slice().sort((a, b) => plateRank(a) - plateRank(b));
                  const dimmedPlates = orderedPlates.filter((c) => !isSelectionFocused(c));
                  const focusedPlates = orderedPlates.filter((c) => isSelectionFocused(c));

                  return (
                    <>
                      <g className="tg-layer-connectors-dimmed">
                        {dimmedConnectors.map(({ connector, idx }) => renderConnectorPath(connector, idx, false))}
                      </g>
                      <g className="tg-layer-connectors-focused">
                        {focusedConnectors.map(({ connector, idx }) => renderConnectorPath(connector, idx, false))}
                      </g>
                      <g className="tg-layer-hover-connector" aria-hidden="true">
                        {activeHoveredConnector && renderConnectorPath(activeHoveredConnector, hoveredConnectorIdx, true)}
                      </g>
                      <g className="tg-layer-plates-dimmed">
                        {dimmedPlates.map((c) => renderPlate(c, false))}
                      </g>
                      <g className="tg-layer-plates-focused">
                        {focusedPlates.map((c) => renderPlate(c, false))}
                      </g>
                      <g className="tg-layer-hover-plate" aria-hidden="true">
                        {activeHoveredConnector && renderPlate(activeHoveredConnector, true)}
                      </g>
                    </>
                  );
                })()}

                {layout.projectBoxes.map((box, idx) => {
                  const selected = selectedProjectId === box.project.id;
                  const linked = hasFocusFilter && !selected && focusedProjectIds.has(box.project.id);
                  const highlighted = !hasFocusFilter || focusedProjectIds.has(box.project.id);
                  const runningCount = asArray(box.project.runningTasks).length;
                  const queuedCount = asArray(box.project.queuedTasks).length;
                  const pausedCount = asArray(box.project.pausedTasks).length;
                  const dispatchedCount = asArray(box.project.runningTasks).filter(
                    (task) => task.status === "DISPATCHED",
                  ).length;
                  const activeCount = runningCount + queuedCount;
                  const longest = runningCount > 0
                    ? longestElapsed(box.project.runningTasks, nowMs)
                    : null;
                  const lastActive = displayDateTime(box.project.lastActiveAt) || "idle";
                  const subParts = [`${runningCount} running`];
                  if (queuedCount > 0) subParts.push(`${queuedCount} queued`);
                  if (dispatchedCount > 0) subParts.push(`${dispatchedCount} dispatched`);
                  if (pausedCount > 0) subParts.push(`${pausedCount} paused`);
                  subParts.push(longest ?? "—", lastActive);
                  return (
                    <g
                      key={box.project.id}
                      className={`tg-node-group${selected ? " is-selected" : ""}${linked ? " is-linked" : ""}${highlighted ? "" : " is-dimmed"}`}
                      tabIndex={0}
                      role="button"
                      aria-pressed={selected}
                      aria-label={`Project ${box.project.name}, ${runningCount} running${queuedCount > 0 ? `, ${queuedCount} queued` : ""}${dispatchedCount > 0 ? `, ${dispatchedCount} dispatched` : ""}${pausedCount > 0 ? `, ${pausedCount} paused` : ""}`}
                      onClick={() => selectProject(box.project.id)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          selectProject(box.project.id);
                        }
                      }}
                    >
                      <title>{box.project.name}</title>
                      <rect
                        x={box.x}
                        y={box.y + 2}
                        width={box.w}
                        height={box.h}
                        rx="10"
                        className="tg-node-shadow"
                        aria-hidden="true"
                      />
                      <rect
                        x={box.x}
                        y={box.y}
                        width={box.w}
                        height={box.h}
                        rx="10"
                        className="tg-node tg-node-project"
                      />
                      <rect
                        x={box.x + 1}
                        y={box.y + 12}
                        width={3}
                        height={Math.max(18, box.h - 24)}
                        rx="1.5"
                        className={activeCount > 0 ? "tg-node-accent is-running" : "tg-node-accent"}
                        aria-hidden="true"
                      />
                      <g clipPath={`url(#tg-clip-p-${idx})`} className="tg-node-text-layer">
                        <circle
                          cx={box.x + 18}
                          cy={box.y + box.h / 2 - 9}
                          r="3.8"
                          className={activeCount > 0 ? "tg-dot-running" : "tg-dot-idle"}
                        />
                        <text x={box.x + 28} y={box.y + box.h / 2 - 5} className="tg-node-title">
                          {truncateLabel(box.project.name, 22)}
                        </text>
                        <text x={box.x + 14} y={box.y + box.h / 2 + 14} className="tg-node-sub tabular">
                          {subParts.join(" · ")}
                        </text>
                      </g>
                    </g>
                  );
                })}

                {layout.accountBoxes.map((box, idx) => {
                  const selected = selectedAccountId === box.account.id;
                  const linked = hasFocusFilter && !selected && focusedAccountIds.has(box.account.id);
                  const highlighted = !hasFocusFilter || focusedAccountIds.has(box.account.id);
                  const accountSub = [box.account.account, box.account.endpoint].filter(Boolean).join(" · ") || "default";
                  const badgeText = box.activeCount > 0 ? `${box.activeCount} live` : `${box.totalCount}`;
                  const badgeW = box.activeCount > 0 ? 44 : Math.max(24, String(box.totalCount).length * 7 + 12);
                  return (
                    <g
                      key={box.account.id}
                      className={`tg-node-group${selected ? " is-selected" : ""}${linked ? " is-linked" : ""}${highlighted ? "" : " is-dimmed"}`}
                      tabIndex={0}
                      role="button"
                      aria-pressed={selected}
                      aria-label={`Provider account ${box.account.provider || "provider"} ${box.account.account || ""}`}
                      onClick={() => selectAccount(box.account.id)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          selectAccount(box.account.id);
                        }
                      }}
                    >
                      <title>{[box.account.provider, box.account.account, box.account.endpoint].filter(Boolean).join(" · ")}</title>
                      <rect
                        x={box.x}
                        y={box.y + 2}
                        width={box.w}
                        height={box.h}
                        rx="10"
                        className="tg-node-shadow"
                        aria-hidden="true"
                      />
                      <rect
                        x={box.x}
                        y={box.y}
                        width={box.w}
                        height={box.h}
                        rx="10"
                        className="tg-node tg-node-instance"
                      />
                      <g clipPath={`url(#tg-clip-a-${idx})`} className="tg-node-text-layer">
                        <text x={box.x + 14} y={box.y + box.h / 2 - 6} className="tg-node-title">
                          {truncateLabel(box.account.provider || "provider", 22)}
                        </text>
                        <text x={box.x + 14} y={box.y + box.h / 2 + 13} className="tg-node-sub">
                          {truncateLabel(accountSub, 26)}
                        </text>
                      </g>
                      {box.totalCount > 0 && (
                        <g className={`tg-account-pill${box.activeCount > 0 ? " is-live" : ""}`} aria-hidden="true">
                          <rect
                            x={box.x + box.w - badgeW - 12}
                            y={box.y + box.h / 2 - 10}
                            width={badgeW}
                            height={20}
                            rx="10"
                          />
                          <text
                            x={box.x + box.w - badgeW / 2 - 12}
                            y={box.y + box.h / 2 + 0.5}
                            textAnchor="middle"
                            dominantBaseline="central"
                            className="tabular"
                          >
                            {badgeText}
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}
              </svg>
              {showHoverTip && (
                <div
                  className="tg-tooltip"
                  style={{ left: hoverTip.x + 14, top: hoverTip.y + 12 }}
                  role="status"
                >
                  {hoveredTipConnector.category === "grouped" ? (
                    <>
                      <div className="tg-tooltip-title">{`${hoveredTipConnector.doneCount || 0} completed · ${hoveredTipConnector.failedCount || 0} failed`}</div>
                      <div className="muted mono">Click to expand</div>
                    </>
                  ) : (
                    <>
                      <div className="tg-tooltip-title">{hoveredTipConnector.agentName || "agent"}</div>
                      <div className="muted mono">{hoveredTipConnector.model || "model unknown"}</div>
                      <div className="tabular">{elapsedLabel(hoveredTipConnector.createdAt, nowMs)}</div>
                      <div className="muted">click for details</div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        <aside className="tg-panel tg-inspector" aria-label="Graph inspector">
          {drillSession ? (
            <div className="tg-inspector-body">
              <div className="tg-inspector-head is-drill">
                <div className="tg-drill-back">
                  <button
                    type="button"
                    className="mini"
                    onClick={() => setDrillSession(null)}
                  >
                    ← Sessions
                  </button>
                </div>
                <div className="tg-inspector-titles">
                  <h3 title={drillSession.name || drillSession.id}>
                    {drillSession.name || drillSession.id}
                  </h3>
                  <div className="tg-drawer-id-row">
                    <span className="muted tg-drawer-id-text">
                      {drillSession.projectName} · <span className="mono">{truncateLabel(drillSession.id, 20)}</span>
                    </span>
                    <button
                      type="button"
                      className={`mini tg-copy-btn${copiedSessionId ? " is-copied" : ""}`}
                      onClick={() => void copySessionId(drillSession.id)}
                    >
                      {copiedSessionId ? "Copied!" : "Copy ID"}
                    </button>
                  </div>
                </div>
              </div>

              <div className="tg-list-controls">
                <div className="tg-filter-bar" role="group" aria-label="Filter session tasks">
                  {[
                    { id: "all", label: "All" },
                    { id: "active", label: "Active" },
                    { id: "done", label: "Done" },
                    { id: "failed", label: "Failed" },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`tg-filter-btn${taskFilter === opt.id ? " is-active" : ""}`}
                      aria-pressed={taskFilter === opt.id}
                      onClick={() => setTaskFilter(opt.id)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className={`tg-select-toggle${selectMode ? " is-active" : ""}`}
                  aria-pressed={selectMode}
                  title={selectMode ? "Exit bulk-select mode" : "Select terminal tasks for bulk delete"}
                  onClick={() => toggleSelectMode()}
                >
                  <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    {selectMode ? (
                      <path d="M4 4l8 8M12 4l-8 8" />
                    ) : (
                      <>
                        <rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2.5" />
                        <path d="M5.25 8.1l2 2 3.75-4" />
                      </>
                    )}
                  </svg>
                  <span>{selectMode ? "Done" : "Select"}</span>
                </button>
              </div>

              {tasksLoading && <p className="muted">Loading tasks…</p>}
              {tasksError && <p className="error">{tasksError}</p>}
              {(selectMode || checkedTaskIds.size > 0) && (() => {
                const visibleRows = filteredSessionTasks.slice(0, SESSION_TASK_LIMIT);
                const checkableIds = visibleRows
                  .filter((t) => ACTIONABLE_STATUSES.includes(t.status))
                  .map((t) => t.taskId);
                const checkedInView = checkableIds.filter((id) => checkedTaskIds.has(id)).length;
                const allVisibleChecked = checkableIds.length > 0 && checkedInView === checkableIds.length;
                const someVisibleChecked = checkedInView > 0 && !allVisibleChecked;
                const toggleAllVisible = () => {
                  setCheckedTaskIds((prev) => {
                    const next = new Set(prev);
                    if (allVisibleChecked) {
                      for (const id of checkableIds) next.delete(id);
                    } else {
                      for (const id of checkableIds) next.add(id);
                    }
                    return next;
                  });
                };
                return (
                  <div className="tg-bulk-bar" role="region" aria-label="Bulk task selection">
                    <div className="tg-bulk-bar-top">
                      <label
                        className={`tg-bulk-all-label${checkableIds.length === 0 ? " is-disabled" : ""}`}
                        title={
                          checkableIds.length === 0
                            ? "No completed, failed, or interrupted tasks in the current view"
                            : allVisibleChecked
                              ? "Deselect all eligible tasks"
                              : "Select all eligible tasks"
                        }
                      >
                        <input
                          type="checkbox"
                          className="tg-task-check"
                          checked={allVisibleChecked}
                          disabled={checkableIds.length === 0}
                          ref={(el) => {
                            if (el) el.indeterminate = someVisibleChecked;
                          }}
                          onChange={toggleAllVisible}
                        />
                        <span className="tg-bulk-count tabular">
                          {checkedTaskIds.size > 0
                            ? `${checkedTaskIds.size} selected`
                            : checkableIds.length > 0
                              ? `Select all (${checkableIds.length})`
                              : "0 eligible"}
                        </span>
                      </label>
                      <div className="tg-bulk-actions">
                        {checkedTaskIds.size > 0 && (
                          <button
                            type="button"
                            className="mini tg-bulk-clear-btn"
                            disabled={bulkActing}
                            onClick={() => setCheckedTaskIds(new Set())}
                          >
                            Clear
                          </button>
                        )}
                        <button
                          type="button"
                          className="mini danger tg-bulk-delete-btn"
                          disabled={bulkActing || checkedTaskIds.size === 0}
                          onClick={() => void doBulkDelete()}
                        >
                          {bulkActing
                            ? "Deleting…"
                            : checkedTaskIds.size > 0
                              ? `Delete (${checkedTaskIds.size})`
                              : "Delete"}
                        </button>
                      </div>
                    </div>
                    {checkableIds.length === 0 && visibleRows.length > 0 && (
                      <p className="tg-bulk-hint">
                        Only completed, failed, or interrupted tasks can be selected.
                      </p>
                    )}
                  </div>
                );
              })()}
              {bulkError && <p className="tg-bulk-feedback is-error" role="alert">{bulkError}</p>}
              {bulkNotice && <p className="tg-bulk-feedback is-ok" role="status">{bulkNotice}</p>}
              {!tasksLoading && sessionTasks.length === 0 && (
                <p className="muted">No tasks in this session yet.</p>
              )}
              {!tasksLoading && sessionTasks.length > 0 && filteredSessionTasks.length === 0 && (
                <p className="muted">No tasks match the selected filter.</p>
              )}

              <ul className="tg-task-list">
                {filteredSessionTasks.slice(0, SESSION_TASK_LIMIT).map((task) => {
                  const isSelected = selectedTaskId === task.taskId;
                  const isLastOpened = !isSelected && lastOpenedTaskId === task.taskId;
                  const hasElapsed = task.elapsedMs != null && !Number.isNaN(Number(task.elapsedMs));
                  const hasTokens = Boolean(task.tokenUsage);
                  const hasCreated = Boolean(task.createdAt);
                  // PROCESSING rows tick live from the last ledger stamp even before the first
                  // turn lands (elapsedMs stays null until then), so they always show elapsed.
                  const isProcessing = task.status === "PROCESSING";
                  const processingStamp = isProcessing && task.updatedAt
                    ? new Date(task.updatedAt).getTime()
                    : NaN;
                  const showElapsed = hasElapsed || !Number.isNaN(processingStamp);
                  const hasHierarchy = task.topicTier != null || task.continuationDepth != null;
                  const hasMeta = isSelected || isLastOpened || Boolean(task.model) || hasHierarchy;
                  const hasStats = hasTokens || showElapsed || hasCreated;
                  const checkable = ACTIONABLE_STATUSES.includes(task.status);
                  const isChecked = checkedTaskIds.has(task.taskId);
                  const selectRowClasses = [
                    "tg-task-select-row",
                    isChecked ? "is-checked" : "",
                    isSelected ? "is-selected" : "",
                    isLastOpened ? "is-last-opened" : "",
                    !checkable ? "is-uncheckable" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");
                  return (
                    <li key={task.taskId} className={selectMode ? selectRowClasses : undefined}>
                      {selectMode && (
                        <label
                          className={`tg-task-check-wrap${!checkable ? " is-disabled" : ""}`}
                          title={
                            checkable
                              ? isChecked
                                ? "Deselect task"
                                : "Select for bulk delete"
                              : `Only terminal tasks can be deleted (status ${task.status || "unknown"})`
                          }
                          onClick={(event) => event.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            className="tg-task-check"
                            aria-label={`Select task ${task.taskId}`}
                            checked={isChecked}
                            disabled={!checkable}
                            onChange={() => toggleChecked(task.taskId)}
                          />
                        </label>
                      )}
                      <button
                        type="button"
                        className={`tg-task-row${isSelected ? " is-selected" : ""}${isLastOpened ? " is-last-opened" : ""}`}
                        aria-current={isSelected || isLastOpened ? "true" : undefined}
                        onClick={() => openTask(task.taskId)}
                      >
                        <div className="tg-task-row-top">
                          <span className="tg-task-agent" title={task.agentName || "agent"}>
                            {task.agentName || "agent"}
                          </span>
                          <span className={statusBadge(task.status)}>{task.status || "QUEUED"}</span>
                        </div>
                        {hasMeta && (
                          <div className="tg-task-row-meta tg-task-row-meta-split">
                            <span className="tg-task-row-meta-main">
                              {isSelected && <span className="tg-task-state-note">Viewing</span>}
                              {isLastOpened && <span className="tg-task-state-note">Last viewed</span>}
                              {task.model && (
                                <span className="tg-task-model" title={task.model}>
                                  {task.model}
                                </span>
                              )}
                            </span>
                            {hasHierarchy && (
                              <span className="tg-task-row-meta-tags tabular">
                                {task.topicTier != null && <span>tier {task.topicTier}</span>}
                                {task.topicTier != null && task.continuationDepth != null && (
                                  <span className="tg-task-sep" aria-hidden="true">·</span>
                                )}
                                {task.continuationDepth != null && (
                                  <span>depth {task.continuationDepth}</span>
                                )}
                              </span>
                            )}
                          </div>
                        )}
                        {hasStats && (
                          <div className="tg-task-row-stats">
                            {hasTokens && (
                              <div className="tg-task-stat-line" title="Input / output / cached tokens">
                                <span className="tg-task-stat-label">Tokens</span>
                                <span className="tg-task-stat-val mono tabular">
                                  {`${Number(task.tokenUsage.input ?? 0).toLocaleString()} / ${Number(task.tokenUsage.output ?? 0).toLocaleString()} / ${Number(task.tokenUsage.cached ?? 0).toLocaleString()}`}
                                </span>
                              </div>
                            )}
                            {(showElapsed || hasCreated) && (
                              <div className="tg-task-row-foot tabular">
                                {showElapsed && (
                                  <span className="tg-task-elapsed">
                                    {(() => {
                                      // PROCESSING rows keep ticking from the last ledger stamp on top of
                                      // the stored total (zero before the first turn lands); settled rows
                                      // show the stored total.
                                      const base = hasElapsed ? Number(task.elapsedMs) : 0;
                                      const extra = Number.isNaN(processingStamp)
                                        ? 0
                                        : Math.max(0, nowMs - processingStamp);
                                      return formatElapsed((base + extra) / 1000);
                                    })()}
                                  </span>
                                )}
                                {hasCreated && (
                                  <span className="tg-task-time">
                                    {displayDateTime(task.createdAt)}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : activeSelectionProject ? (
            <div className="tg-inspector-body">
              <div className="tg-inspector-head">
                <div className="tg-inspector-titles">
                  <h3 title={activeSelectionProject.name}>{activeSelectionProject.name}</h3>
                  <p className="muted tabular">
                    {asArray(activeSelectionProject.runningTasks).length} active ·{" "}
                    {selectedSessions.length} {selectedSessions.length === 1 ? "session" : "sessions"}
                  </p>
                </div>
                <div className="tg-inspector-actions">
                  <button
                    type="button"
                    className="mini"
                    onClick={() => void loadProjectSessions(activeSelectionProject.id, { force: true })}
                  >
                    Reload
                  </button>
                  <button
                    type="button"
                    className="mini"
                    onClick={() => {
                      autoSelectSeqRef.current += 1;
                      selectedProjectIdRef.current = null;
                      setSelectedProjectId(null);
                    }}
                  >
                    Clear
                  </button>
                </div>
              </div>

              {isSessionsLoading && <p className="muted">Loading sessions…</p>}
              {sessionsError && <p className="error">{sessionsError}</p>}
              {!isSessionsLoading && !sessionsError && selectedSessions.length === 0 && (
                <p className="muted">No sessions recorded for this project yet.</p>
              )}

              <ul className="tg-session-list">
                {selectedSessions.map((session) => (
                  <li key={session.id}>
                    <button
                      type="button"
                      className="tg-session-card"
                      onClick={() => openSession(activeSelectionProject, session)}
                    >
                      <span
                        className={`dot ${session.running ? "dot-ok" : ""}`}
                        aria-hidden="true"
                      />
                      <div className="tg-session-card-main">
                        <span className="tg-session-card-name">
                          {session.name || session.id}
                        </span>
                        <span className="tg-session-card-meta tabular">
                          {session.running ? "Running" : "Idle"}
                          {session.lastActiveAt ? ` · ${displayDateTime(session.lastActiveAt)}` : ""}
                        </span>
                      </div>
                      <span className="tg-session-arrow" aria-hidden="true">→</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : activeSelectionAccount ? (
            <div className="tg-inspector-body">
              <div className="tg-inspector-head">
                <div className="tg-inspector-titles">
                  <h3>{activeSelectionAccount.provider || "Provider account"}</h3>
                  <p className="muted">
                    {[activeSelectionAccount.account, activeSelectionAccount.endpoint]
                      .filter(Boolean)
                      .join(" · ") || "Default account"}
                  </p>
                </div>
                <button
                  type="button"
                  className="mini"
                  onClick={() => setSelectedAccountId(null)}
                >
                  Clear
                </button>
              </div>

              {accountTasks.length === 0 ? (
                <p className="muted">No active or recent tasks on this account in the current snapshot.</p>
              ) : (
                <ul className="tg-task-list">
                  {accountTasks.map((task) => {
                    const isSelected = selectedTaskId === task.taskId;
                    const isLastOpened = !isSelected && lastOpenedTaskId === task.taskId;
                    return (
                      <li key={task.key}>
                        <button
                          type="button"
                          className={`tg-task-row${isSelected ? " is-selected" : ""}${isLastOpened ? " is-last-opened" : ""}`}
                          aria-current={isSelected || isLastOpened ? "true" : undefined}
                          onClick={() => openTask(task.taskId)}
                        >
                          <div className="tg-task-row-top">
                            <span className="tg-task-agent">{task.agentName}</span>
                            <span className={statusBadge(task.status)}>{task.status}</span>
                          </div>
                          <div className="tg-task-row-meta">
                            {isSelected && <span className="tg-task-state-note">Viewing</span>}
                            {isLastOpened && <span className="tg-task-state-note">Last viewed</span>}
                            <span>{task.projectName}</span>
                            {task.model && <span>{task.model}</span>}
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : (
            <div className="tg-inspector-body">
              <div className="tg-inspector-head">
                <div className="tg-inspector-titles">
                  <h3>Live activity</h3>
                  <p className="muted">
                    Select a project to inspect sessions, a provider account to trace traffic, or any route below.
                  </p>
                </div>
              </div>

              {rawTasks.length === 0 ? (
                <p className="muted">
                  No running or recently settled tasks right now. Click any project on the graph to browse its session history.
                </p>
              ) : (
                <ul className="tg-task-list">
                  {rawTasks.map((task) => {
                    const isSelected = selectedTaskId === task.taskId;
                    const isLastOpened = !isSelected && lastOpenedTaskId === task.taskId;
                    return (
                      <li key={task.key}>
                        <button
                          type="button"
                          className={`tg-task-row${isSelected ? " is-selected" : ""}${isLastOpened ? " is-last-opened" : ""}`}
                          aria-current={isSelected || isLastOpened ? "true" : undefined}
                          onClick={() => openTask(task.taskId)}
                        >
                          <div className="tg-task-row-top">
                            <span className="tg-task-agent">{task.agentName}</span>
                            <span className={statusBadge(task.status)}>{task.status}</span>
                          </div>
                          <div className="tg-task-row-meta">
                            {isSelected && <span className="tg-task-state-note">Viewing</span>}
                            {isLastOpened && <span className="tg-task-state-note">Last viewed</span>}
                            <span>{task.projectName}</span>
                            {task.model && <span>{task.model}</span>}
                            {task.account?.provider && <span>{task.account.provider}</span>}
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </aside>
      </div>

      {selectedTaskId && (
        <TaskDetailDrawer
          apiBase={apiBase}
          taskId={selectedTaskId}
          onClose={() => setSelectedTaskId(null)}
          onChanged={() => {
            if (drillSession?.id) void fetchSessionTasks(drillSession.id);
          }}
        />
      )}
    </div>
  );
}
