import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getGraphSnapshot,
  getTaskDetail,
  listGraphProjectSessions,
  listSessionTasks,
  listTaskResult,
  openGraphEvents,
} from "./api.js";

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
function statusBadge(status) {
  const value = String(status || "").toUpperCase();
  if (value === "COMPLETED" || value === "SUCCEEDED") return "badge badge-on";
  if (value === "FAILED" || value === "ERROR") return "badge badge-off";
  if (value === "PROCESSING" || value === "RUNNING") return "badge tg-badge-warn";
  return "badge badge-muted";
}
function isTerminal(status) {
  return ["COMPLETED", "FAILED", "SUCCEEDED", "ERROR"].includes(
    String(status || "").toUpperCase(),
  );
}

function TaskDetailDrawer({ apiBase, taskId, onClose }) {
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [fullResult, setFullResult] = useState(null);
  const [fullLoading, setFullLoading] = useState(false);
  const [fullError, setFullError] = useState("");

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
      try {
        const data = await getTaskDetail(apiBase, taskId);
        if (!cancelled) setDetail(data);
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

  const payload = detail ? capText(bodyText(detail.payload)) : { text: "", truncated: false };
  const result = detail
    ? capText(fullResult ?? resultText(detail.result))
    : { text: "", truncated: false };
  const payloadTruncated = payload.truncated || detail?.payloadTruncated || detail?.truncated;
  const resultTruncated = result.truncated || detail?.resultTruncated;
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
      <div className="audit-drawer">
        <div className="audit-drawer-head">
          <div>
            <h3>{detail?.agentName || "Task"}</h3>
            <p className="audit-drawer-subtitle mono">{taskId}</p>
          </div>
          <div className="audit-drawer-actions">
            <button type="button" className="mini" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
        {loading && <p className="muted">Loading task…</p>}
        {error && <p className="error">{error}</p>}
        {detail && (
          <div className="tg-detail">
            <section>
              <h4>Overview</h4>
              <dl className="tg-fields tabular">
                <div><dt>Status</dt><dd><span className={statusBadge(detail.status)}>{detail.status || "—"}</span></dd></div>
                <div><dt>Agent</dt><dd>{detail.agentName || "—"}</dd></div>
                <div><dt>Tier</dt><dd>{detail.topicTier ?? "—"}</dd></div>
                <div><dt>Provider / model</dt><dd>{[detail.provider, detail.model].filter(Boolean).join(" / ") || "—"}</dd></div>
                <div><dt>Depth</dt><dd>{detail.continuationDepth ?? 0}</dd></div>
                <div><dt>Parent task</dt><dd className="mono">{detail.parentTaskId || "—"}</dd></div>
                <div><dt>Project / session</dt><dd className="mono">{[detail.projectId, detail.sessionId].filter(Boolean).join(" / ") || "—"}</dd></div>
                <div><dt>Created</dt><dd>{displayDateTime(detail.createdAt) || "—"}</dd></div>
                <div><dt>Updated</dt><dd>{displayDateTime(detail.updatedAt) || "—"}</dd></div>
              </dl>
            </section>
            <section>
              <h4>User prompt</h4>
              {payload.text ? (
                <pre className="tg-pre">{payload.text}</pre>
              ) : (
                <p className="muted">No payload recorded.</p>
              )}
              {payloadTruncated && <p className="muted">Payload truncated at 32k characters.</p>}
            </section>
            <section>
              <h4>Result</h4>
              {result.text ? (
                <pre className="tg-pre">{result.text}</pre>
              ) : (
                <p className="muted">No result recorded yet.</p>
              )}
              {resultTruncated && <p className="muted">Result truncated at 32k characters.</p>}
              <button type="button" className="mini" disabled={fullLoading} onClick={() => void loadFullResult()}>
                {fullLoading ? "Loading…" : "Load full result"}
              </button>
              {fullError && <p className="error">{fullError}</p>}
            </section>
            <section>
              <h4>Grouped fields</h4>
              <dl className="tg-fields tabular">
                <div><dt>Tokens (in / out / cached)</dt><dd>{tokens ? `${tokens.input ?? 0} / ${tokens.output ?? 0} / ${tokens.cached ?? 0}` : "—"}</dd></div>
                <div><dt>Loop binding</dt><dd>{loop ? `${loop.id ?? ""} · run ${loop.runId ?? ""} · step ${loop.stepKey ?? ""} · attempt ${loop.attempt ?? ""}` : "—"}</dd></div>
              </dl>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}

export default function TaskGraph({ apiBase, health }) {
  const [snapshot, setSnapshot] = useState(null);
  const [status, setStatus] = useState("loading");
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [expandedId, setExpandedId] = useState(null);
  const [clusterOpen, setClusterOpen] = useState(false);
  const [sessionsByProject, setSessionsByProject] = useState({});
  const [sessionsError, setSessionsError] = useState("");
  const [drillSession, setDrillSession] = useState(null);
  const [sessionTasks, setSessionTasks] = useState([]);
  const [tasksLoading, setTasksLoading] = useState(false);
  const [tasksError, setTasksError] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState(null);
  const [settled, setSettled] = useState([]);
  const rootRef = useRef(null);
  const snapshotRef = useRef(null);
  const loadRef = useRef(0);
  const lastSeenRef = useRef(0);
  const drillRef = useRef(null);

  useEffect(() => {
    drillRef.current = drillSession;
  }, [drillSession]);

  const fetchSnapshot = useCallback(async () => {
    const requestId = ++loadRef.current;
    try {
      const data = await getGraphSnapshot(apiBase, SNAPSHOT_LIMIT);
      if (requestId !== loadRef.current) return;
      lastSeenRef.current = Date.now();
      const next = data && typeof data === "object" ? data : { projects: [], instances: [] };
      snapshotRef.current = next;
      setSnapshot(next);
      setSettled([]);
      setStatus("ready");
      setStale(false);
      setError("");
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
    }
  }, [apiBase]);

  const fetchSessionTasks = useCallback(
    async (sessionId) => {
      try {
        const data = await listSessionTasks(apiBase, sessionId, SESSION_TASK_LIMIT);
        setSessionTasks(asArray(data?.tasks ?? data));
        setTasksError("");
      } catch (err) {
        setTasksError(errorText(err));
      } finally {
        setTasksLoading(false);
      }
    },
    [apiBase],
  );

  // Mount: refetch snapshot first, then connect SSE; close on unmount.
  // Polling fallback + heartbeat staleness run only while mounted.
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
          },
          onEvent: ({ type, data }) => {
            lastSeenRef.current = Date.now();
            setStale(false);
            if (type === "heartbeat") return;
            const settled = (type === "task.updated" || type === "task.created")
              && data && isTerminal(data.status) && data.account;
            if (settled) {
              setSettled((prev) => [
                ...prev.filter((item) => item.taskId !== data.taskId),
                {
                  taskId: data.taskId, projectId: data.projectId, agentName: data.agentName || "agent",
                  status: data.status, account: data.account, model: data.model,
                },
              ]);
            }
            if (debounce) window.clearTimeout(debounce);
            debounce = window.setTimeout(() => {
              void fetchSnapshot();
              const drill = drillRef.current;
              if (drill && (!data?.sessionId || data.sessionId === drill.id)) {
                void fetchSessionTasks(drill.id);
              }
            }, 400);
          },
          onError: () => setStale(true),
        });
      } catch {
        setStale(true);
      }
    })();
    const poll = window.setInterval(() => void fetchSnapshot(), POLL_MS);
    const watchdog = window.setInterval(() => {
      if (Date.now() - lastSeenRef.current > HEARTBEAT_STALE_MS) setStale(true);
    }, 5000);
    return () => {
      cancelled = true;
      if (debounce) window.clearTimeout(debounce);
      window.clearInterval(poll);
      window.clearInterval(watchdog);
      if (source) source.close();
    };
  }, [apiBase, fetchSnapshot, fetchSessionTasks]);

  // Collapse the expanded project on outside click.
  useEffect(() => {
    if (!expandedId) return undefined;
    const onClick = (event) => {
      if (rootRef.current && event.target instanceof Element && !rootRef.current.contains(event.target)) {
        setExpandedId(null);
        setClusterOpen(false);
      }
    };
    window.addEventListener("click", onClick);
    return () => window.removeEventListener("click", onClick);
  }, [expandedId]);

  const openProject = useCallback(
    async (projectId) => {
      setExpandedId(projectId);
      setClusterOpen(false);
      if (sessionsByProject[projectId]) return;
      try {
        const data = await listGraphProjectSessions(apiBase, projectId, 50);
        setSessionsByProject((prev) => ({ ...prev, [projectId]: asArray(data?.sessions ?? data) }));
        setSessionsError("");
      } catch (err) {
        setSessionsError(errorText(err));
      }
    },
    [apiBase, sessionsByProject],
  );

  const openSession = useCallback(
    (project, session) => {
      setDrillSession({ ...session, projectName: project.name, projectId: project.id });
      setTasksLoading(true);
      void fetchSessionTasks(session.id);
    },
    [fetchSessionTasks],
  );

  const projects = asArray(snapshot?.projects);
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

  const layout = useMemo(() => {
    const projectX = 16;
    const projectW = 330;
    const accountX = 654;
    const accountW = 310;
    const projectHeights = projects.map((project) => {
      const expanded = project.id === expandedId;
      const sessions = sessionsByProject[project.id] || [];
      const visible = expanded ? (clusterOpen ? sessions : sessions.slice(0, 2)) : [];
      return expanded ? 62 + Math.max(1, visible.length) * 26 + (sessions.length > 2 && !clusterOpen ? 26 : 0) + 8 : 58;
    });
    const projectY = (index) =>
      16 + projectHeights.slice(0, index).reduce((sum, h) => sum + h + 18, 0);
    const projectBoxes = projects.map((project, index) => {
      const expanded = project.id === expandedId;
      const sessions = sessionsByProject[project.id] || [];
      const visible = expanded ? (clusterOpen ? sessions : sessions.slice(0, 2)) : [];
      return { project, x: projectX, y: projectY(index), w: projectW, h: projectHeights[index], expanded, sessions, visible };
    });
    const accountBoxes = accounts.map((account, index) => ({
      account,
      x: accountX,
      y: 16 + index * (54 + 18),
      w: accountW,
      h: 54,
    }));
    const projectsBottom = projectBoxes.length
      ? projectBoxes[projectBoxes.length - 1].y + projectBoxes[projectBoxes.length - 1].h + 16
      : 16;
    const accountsBottom = accountBoxes.length
      ? accountBoxes[accountBoxes.length - 1].y + accountBoxes[accountBoxes.length - 1].h + 16
      : 16;
    const height = Math.max(projectsBottom, accountsBottom, 140);
    const connectors = [];
    const addConnector = (projectBox, taskId, agentName, model, taskStatus, accountId) => {
      const target = accountBoxes.find((box) => box.account.id === accountId);
      if (!target) return;
      const sx = projectBox.x + projectBox.w;
      const sy = projectBox.y + 28;
      const tx = target.x;
      const ty = target.y + target.h / 2;
      const midX = (sx + tx) / 2;
      const names = [agentName, model].filter(Boolean);
      connectors.push({
        key: `${projectBox.project.id}-${taskId}`,
        path: `M ${sx} ${sy} C ${midX} ${sy}, ${midX} ${ty}, ${tx} ${ty}`,
        labelX: midX,
        labelY: (sy + ty) / 2 - 6,
        label: names.length ? names.join(" · ") : "agent",
        agentName: agentName || "agent",
        status: taskStatus,
      });
    };
    for (const box of projectBoxes) {
      for (const task of asArray(box.project.runningTasks)) {
        if (task.account) addConnector(box, task.taskId, task.agentName, task.model, task.status, task.account.id);
      }
    }
    for (const item of settled) {
      const box = projectBoxes.find((entry) => entry.project.id === item.projectId);
      if (box && item.account) addConnector(box, item.taskId, item.agentName, item.model, item.status, item.account.id);
    }
    return { projectBoxes, accountBoxes, connectors, height, width: 980 };
  }, [projects, accounts, expandedId, sessionsByProject, clusterOpen, settled]);

  if (status === "loading" && !snapshot) {
    return <div className="tg-page"><p className="muted">Loading task graph…</p></div>;
  }
  if (status === "unavailable" && !snapshot) {
    return (
      <div className="tg-page">
        <h2>Task Graph</h2>
        <p className="muted">Task graph is not available on this backend (the graph endpoints are missing).</p>
      </div>
    );
  }
  if (status === "unreachable" && !snapshot) {
    return (
      <div className="tg-page">
        <h2>Task Graph</h2>
        <p className="error">{error || "Could not load the task graph."}</p>
        <button type="button" className="mini" onClick={() => void fetchSnapshot()}>Retry</button>
      </div>
    );
  }

  return (
    <div className="tg-page" ref={rootRef}>
      <div className="tg-head">
        <div>
          <h2>Task Graph</h2>
          <p className="muted">Projects on the left, provider accounts on the right. Select a project to expand its sessions.</p>
        </div>
        <button type="button" className="mini" onClick={() => void fetchSnapshot()}>Refresh</button>
      </div>
      {health?.state === "down" && <p className="error">API unreachable — showing the last snapshot if available.</p>}
      {stale && snapshot && (
        <p className="tg-stale" role="status">Live updates stale — showing the last snapshot. Reconnecting…</p>
      )}
      {drillSession ? (
        <section className="tg-panel" aria-label="Session tasks">
          <div className="tg-drill-head">
            <button type="button" className="mini" onClick={() => setDrillSession(null)}>← Back</button>
            <div>
              <h3>{drillSession.name || drillSession.id}</h3>
              <p className="muted">{drillSession.projectName} · <span className="mono">{drillSession.id}</span></p>
            </div>
          </div>
          {tasksLoading && <p className="muted">Loading tasks…</p>}
          {tasksError && <p className="error">{tasksError}</p>}
          {!tasksLoading && sessionTasks.length === 0 && <p className="muted">No tasks in this session yet.</p>}
          <ul className="tg-task-list">
            {sessionTasks.slice(0, SESSION_TASK_LIMIT).map((task) => (
              <li key={task.taskId}>
                <button type="button" className="tg-task-row" onClick={() => setSelectedTaskId(task.taskId)}>
                  <span className={statusBadge(task.status)}>{task.status || "QUEUED"}</span>
                  <span className="tg-task-agent">{task.agentName || "agent"}</span>
                  {task.topicTier != null && <span className="badge badge-muted tabular">tier {task.topicTier}</span>}
                  {task.continuationDepth != null && <span className="badge badge-muted tabular">depth {task.continuationDepth}</span>}
                  {task.parentTaskId && <span className="badge badge-muted mono">parent {truncateLabel(task.parentTaskId, 18)}</span>}
                  {task.model && <span className="muted">{task.model}</span>}
                  <span className="muted tabular">{displayDateTime(task.createdAt)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <section className="tg-panel" aria-label="Task graph">
          {projects.length === 0 && <p className="muted">No projects to show yet.</p>}
          <svg className="tg-svg" viewBox={`0 0 ${layout.width} ${layout.height}`} role="img" aria-label="Project to LLM instance graph" width="100%">
            {layout.connectors.map((connector) => (
              <g key={connector.key}>
                <path
                  d={connector.path}
                  className={`tg-connector${String(connector.status).toUpperCase() === "PROCESSING" ? " tg-connector-pulse" : ""}${isTerminal(connector.status) ? " tg-connector-settled" : ""}`}
                  fill="none"
                />
                <text x={connector.labelX} y={connector.labelY} textAnchor="middle" className="tg-connector-label">
                  <title>{connector.agentName}</title>
                  {truncateLabel(connector.label, 26)}
                </text>
              </g>
            ))}
            {layout.projectBoxes.map((box) => (
              <g key={box.project.id}>
                <rect x={box.x} y={box.y} width={box.w} height={box.h} rx="8" className="tg-node tg-node-project" onClick={() => void openProject(box.project.id)} />
                <text x={box.x + 14} y={box.y + 24} className="tg-node-title" onClick={() => void openProject(box.project.id)}>
                  <title>{box.project.name}</title>
                  {truncateLabel(box.project.name, 36)}
                </text>
                <text x={box.x + 14} y={box.y + 44} className="tg-node-sub">
                  {asArray(box.project.runningTasks).length} running · {displayDateTime(box.project.lastActiveAt) || "—"}
                </text>
                {box.expanded &&
                  box.visible.map((session, index) => {
                    const sy = box.y + 62 + index * 26;
                    return (
                      <g key={session.id} className="tg-session-row" onClick={(event) => { event.stopPropagation(); openSession(box.project, session); }}>
                        <circle cx={box.x + 20} cy={sy + 8} r="4" className={session.running ? "tg-dot-running" : "tg-dot-idle"} />
                        <text x={box.x + 32} y={sy + 12} className="tg-session-name">
                          <title>{session.name}</title>
                          {truncateLabel(session.name || session.id, 38)}
                        </text>
                      </g>
                    );
                  })}
                {box.expanded && box.sessions.length > 2 && !clusterOpen && (
                  <g className="tg-session-row" onClick={(event) => { event.stopPropagation(); setClusterOpen(true); }}>
                    <circle cx={box.x + 20} cy={box.y + 62 + box.visible.length * 26 + 8} r="5" className="tg-cluster-dot" />
                    <text x={box.x + 32} y={box.y + 62 + box.visible.length * 26 + 12} className="tg-session-name">
                      +{box.sessions.length - 2} more
                    </text>
                  </g>
                )}
                {box.expanded && (
                  <text x={box.x + box.w - 14} y={box.y + 24} textAnchor="end" className="tg-node-sub tg-collapse" onClick={(event) => { event.stopPropagation(); setExpandedId(null); setClusterOpen(false); }}>
                    ✕
                  </text>
                )}
              </g>
            ))}
            {layout.accountBoxes.map((box) => (
              <g key={box.account.id}>
                <rect x={box.x} y={box.y} width={box.w} height={box.h} rx="8" className="tg-node tg-node-instance" />
                <text x={box.x + 14} y={box.y + 23} className="tg-node-title">
                  <title>{box.account.provider || ""}</title>
                  {truncateLabel(box.account.provider || "provider", 34)}
                </text>
                <text x={box.x + 14} y={box.y + 41} className="tg-node-sub">
                  <title>{box.account.endpoint || ""}</title>
                  {truncateLabel([box.account.account, box.account.endpoint].filter(Boolean).join(" · "), 40)}
                </text>
              </g>
            ))}
          </svg>
          {sessionsError && <p className="error">{sessionsError}</p>}
          {expandedId && (
            <button type="button" className="mini" onClick={() => { setExpandedId(null); setClusterOpen(false); }}>
              ← Back (collapse)
            </button>
          )}
        </section>
      )}
      {selectedTaskId && (
        <TaskDetailDrawer apiBase={apiBase} taskId={selectedTaskId} onClose={() => setSelectedTaskId(null)} />
      )}
    </div>
  );
}

