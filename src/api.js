const DEFAULT_API_BASE =
  import.meta.env.VITE_API_BASE || "http://localhost:8081";

export function getDefaultApiBase() {
  return DEFAULT_API_BASE.replace(/\/$/, "");
}

function normalizeBase(base) {
  return (base || DEFAULT_API_BASE).trim().replace(/\/$/, "");
}

function errorMessage(status, body) {
  if (body && typeof body === "object") {
    for (const key of ["message", "detail", "error", "title"]) {
      if (typeof body[key] === "string" && body[key].length > 0) {
        return body[key];
      }
    }
  }
  if (typeof body === "string" && body.length > 0 && body.length < 500) {
    return body;
  }
  return `Request failed: HTTP ${status}`;
}

async function request(base, path, options = {}) {
  const root = normalizeBase(base);
  const res = await fetch(`${root}${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const error = new Error(errorMessage(res.status, body));
    error.status = res.status;
    throw error;
  }
  return body;
}

export async function checkHealth(base) {
  const data = await request(base, "/api/health", { headers: {} });
  return data;
}

function nameBody(name) {
  return name && name.trim() ? { name: name.trim() } : {};
}

/**
 * Body for the zenith_v2 ChatController: only `message` is required, with
 * optional `projectId`/`sessionId` scoping the server-side session. Unknown
 * fields are dropped so the old agent payload never leaks into the request.
 */
function chatBody(payload) {
  const body = { message: payload.message };
  if (payload.projectId) body.projectId = payload.projectId;
  if (payload.sessionId) body.sessionId = payload.sessionId;
  return body;
}

/** Session ids the server echoed (or generated) on the response headers. */
function responseSession(res) {
  return {
    projectId: res.headers.get("X-Project-Id") || null,
    sessionId: res.headers.get("X-Session-Id") || null,
    taskId: res.headers.get("X-Task-Id") || null,
  };
}

/**
 * Wire grammar for grouped chat content (see BubbleTags on the server):
 * `<bubble-0 type=Loader>…</bubble-0>`, with `<TITLE>…</TITLE>` heading a
 * Preview group and `<SUMMARY>…</SUMMARY>` replacing a group's live text
 * once it finishes. `<PROJECT_MEMORY>…</PROJECT_MEMORY>` and
 * `<SESSION_MEMORY>…</SESSION_MEMORY>` blocks are consumed and hidden: they
 * carry agent context, never display text. `<TASK>…</TASK>` right after a
 * group's open tag is consumed the same way but recorded on the group: the
 * producing run's id for per-message links. Text outside any group is a
 * plain reply.
 */
const BUBBLE_TOKEN =
  /<bubble-(\d+)\s+type=(Loader|Preview)>|<\/bubble-(\d+)>|<(TITLE|SUMMARY)>|<\/(TITLE|SUMMARY)>|<(PROJECT_MEMORY|SESSION_MEMORY)>|<\/(PROJECT_MEMORY|SESSION_MEMORY)>|<(TASK)>|<\/(TASK)>/gi;

/** A `<` this close to the buffer end may still become a tag; hold it. */
const TAG_LOOKBEHIND = 64;

/**
 * Incremental parser for the bubble wire grammar. Groups may span many
 * pushes and tags may split across pushes; a group is incomplete until its
 * closing tag arrives. Unknown or malformed `<…>` sequences pass through as
 * literal text. `push()` returns the plain (untagged) text in that slice so
 * callers can keep a tag-free ticker; `snapshot()` returns the current
 * `{ plain, groups }` view with groups ordered by index.
 */
export function createBubbleParser() {
  const groups = new Map();
  const stack = [];
  let plain = "";
  let buffer = "";
  let sub = null;

  function currentGroup() {
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const group = groups.get(stack[i]);
      if (group && !group.complete) return group;
    }
    return null;
  }

  /** Routes text to the open subtag, group, or plain reply; returns plain. */
  function emitText(text) {
    if (!text) return "";
    if (sub) {
      sub.text += text;
      return "";
    }
    const target = currentGroup();
    if (target) {
      target.text += text;
      return "";
    }
    plain += text;
    return text;
  }

  function openGroup(index, type) {
    // Every frame repeats its open tag, so reopening the same incomplete
    // group with the same type continues it (title and text are kept); a
    // completed group, an unknown index, or a changed type starts it over.
    const current = groups.get(index);
    if (current && !current.complete && current.type === type) {
      const at = stack.indexOf(index);
      if (at !== -1) stack.splice(at, 1);
      stack.push(index);
      return "";
    }
    // A new group interrupts subtags.
    sub = null;
    const group = {
      index,
      type,
      title: "",
      text: "",
      summary: null,
      complete: false,
      hasTitle: false,
      hasSummary: false,
      taskId: null,
    };
    groups.set(index, group);
    const at = stack.indexOf(index);
    if (at !== -1) stack.splice(at, 1);
    stack.push(index);
    return "";
  }

  function closeGroup(index, raw) {
    const group = groups.get(index);
    if (!group) return emitText(raw);
    if (sub && sub.group === group) {
      group.text += sub.text;
      sub = null;
    }
    group.complete = true;
    const at = stack.lastIndexOf(index);
    if (at !== -1) stack.splice(at, 1);
    return "";
  }

  function openSub(kind, raw) {
    const target = currentGroup();
    if (sub || !target || (kind === "TITLE" ? target.hasTitle : target.hasSummary)) {
      return emitText(raw);
    }
    sub = { kind, group: target, text: "" };
    return "";
  }

  function closeSub(kind, raw) {
    if (!sub || sub.kind !== kind) return emitText(raw);
    if (kind === "TITLE") {
      sub.group.title = sub.text;
      sub.group.hasTitle = true;
    } else {
      sub.group.summary = sub.text;
      sub.group.hasSummary = true;
    }
    sub = null;
    return "";
  }

  /**
   * Opens a hidden memory block: its content accumulates off-display and is
   * discarded on close, wherever it appears. Unlike TITLE/SUMMARY it needs
   * no open group and may repeat.
   */
  function openHidden(kind, raw) {
    if (sub) return emitText(raw);
    sub = { kind: `HIDDEN:${kind}`, group: null, text: "" };
    return "";
  }

  /**
   * Opens a run-attribution tag: unlike hidden blocks it records onto the
   * current group instead of vanishing. The harness stamps it before any
   * model text, so a group already carrying an id keeps model-literal
   * `<TASK>` sequences as text. The target is held off-group so a malformed
   * unclosed tag is dropped at group close instead of leaking into text.
   */
  function openTask(raw) {
    const target = currentGroup();
    if (sub || !target || target.taskId != null) return emitText(raw);
    sub = { kind: "TASK", target, text: "" };
    return "";
  }

  function closeTask(raw) {
    if (!sub || sub.kind !== "TASK") return emitText(raw);
    const id = sub.text.trim();
    if (id) sub.target.taskId = id;
    sub = null;
    return "";
  }

  function closeHidden(kind, raw) {
    if (!sub || sub.kind !== `HIDDEN:${kind}`) return emitText(raw);
    sub = null;
    return "";
  }

  function handleToken(match) {
    if (match[1] !== undefined) {
      openGroup(Number(match[1]), match[2]);
      return "";
    }
    if (match[3] !== undefined) return closeGroup(Number(match[3]), match[0]);
    // Subtag names match case-insensitively; the stored kind is canonical.
    if (match[4] !== undefined) return openSub(match[4].toUpperCase(), match[0]);
    if (match[5] !== undefined) return closeSub(match[5].toUpperCase(), match[0]);
    if (match[6] !== undefined) return openHidden(match[6].toUpperCase(), match[0]);
    if (match[7] !== undefined) return closeHidden(match[7].toUpperCase(), match[0]);
    if (match[8] !== undefined) return openTask(match[0]);
    return closeTask(match[0]);
  }

  function scan(holdPartial) {
    let stripped = "";
    let pos = 0;
    // Fresh regex per scan (the shared one is stateful); keep its flags.
    const token = new RegExp(BUBBLE_TOKEN.source, BUBBLE_TOKEN.flags);
    let match;
    while ((match = token.exec(buffer)) !== null) {
      stripped += emitText(buffer.slice(pos, match.index));
      stripped += handleToken(match);
      pos = token.lastIndex;
    }
    const tail = buffer.slice(pos);
    if (holdPartial) {
      const angle = tail.lastIndexOf("<");
      if (angle !== -1 && tail.length - angle <= TAG_LOOKBEHIND) {
        buffer = tail.slice(angle);
        return stripped + emitText(tail.slice(0, angle));
      }
    }
    buffer = "";
    return stripped + emitText(tail);
  }

  function snapshot() {
    return {
      plain,
      groups: [...groups.values()]
        .sort((a, b) => a.index - b.index)
        .map((group) => ({
          index: group.index,
          type: group.type,
          title: group.title,
          text: group.text,
          summary: group.summary,
          complete: group.complete,
          taskId: group.taskId,
        })),
    };
  }

  return {
    /** Feeds one raw slice; returns the plain text it carried. */
    push(chunk) {
      buffer += chunk;
      return scan(true);
    },
    /** Flushes a trailing partial tag as literal text. */
    end() {
      return scan(false);
    },
    snapshot,
  };
}

async function readResponseBody(res) {
  const text = await res.text().catch(() => "");
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Incremental parser for the raw-text `text/event-stream` frames the v2
 * chat controller emits: every SSE `data:` line is a verbatim slice of the
 * model's reply. Multi-line events rejoin with "\n"; comments and field
 * names are ignored.
 */
function createTextStreamParser(onChunk) {
  let buffer = "";
  let pending = [];

  function flush() {
    if (pending.length > 0) {
      onChunk(pending.join("\n"));
      pending = [];
    }
  }

  function handleLine(line) {
    if (line === "") {
      flush();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") pending.push(value);
  }

  return {
    push(chunk) {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        handleLine(line);
        newline = buffer.indexOf("\n");
      }
    },
    end() {
      if (buffer.length > 0) {
        const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
        buffer = "";
        handleLine(line);
      }
      flush();
    },
  };
}

/**
 * Runs one chat turn over `POST /api/chat/stream` and resolves with the
 * plain (untagged) reply plus the session ids from the response headers:
 * `{ reply, projectId, sessionId }`. `onChunk` receives each slice's plain
 * text so the UI can paint a live ticker, while `onBubbles` receives the
 * bubble snapshot (`{ plain, groups }`, groups ordered by index) whenever
 * the grouped content changes.
 */
/** Asks the server to stop one in-flight chat turn; true unless it was already gone. */
export async function cancelChatTask(base, taskId) {
  const res = await fetch(
    `${normalizeBase(base)}/api/chat/stream/${encodeURIComponent(taskId)}`,
    { method: "DELETE" },
  );
  return res.status === 204;
}

export async function streamChat(base, payload, options = {}) {
  const { onChunk, onBubbles, onHeaders, signal } = options;
  const root = normalizeBase(base);
  const res = await fetch(`${root}/api/chat/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(chatBody(payload)),
    signal,
  });

  if (!res.ok) {
    const error = new Error(errorMessage(res.status, await readResponseBody(res)));
    error.status = res.status;
    throw error;
  }

  const session = responseSession(res);
  try {
    onHeaders?.(session);
  } catch {
    // Header listeners must never break the stream setup.
  }
  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream")) {
    const body = await readResponseBody(res);
    // Some proxies answer the stream path with a plain JSON reply; accept it.
    if (body && typeof body === "object" && typeof body.reply === "string") {
      return { reply: body.reply, ...session };
    }
    const error = new Error(
      "This backend does not stream chat responses (expected text/event-stream).",
    );
    error.streamUnsupported = true;
    throw error;
  }

  let reply = "";
  const bubbles = createBubbleParser();
  const emit = (stripped) => {
    if (stripped) {
      reply += stripped;
      onChunk?.(stripped);
    }
    onBubbles?.(bubbles.snapshot());
  };
  const parser = createTextStreamParser((chunk) => {
    emit(bubbles.push(chunk));
  });

  if (!res.body || typeof res.body.getReader !== "function") {
    parser.push(await res.text());
    parser.end();
  } else {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.push(decoder.decode());
      parser.end();
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // The reader may already be released by an abort.
      }
    }
  }

  emit(bubbles.end());
  return { reply, ...session };
}

/**
 * Non-streaming convenience over the same endpoint: concatenates the whole
 * stream and resolves with `{ reply, projectId, sessionId }`.
 */
export async function postChat(base, payload) {
  return streamChat(base, payload);
}

export async function listProjects(base) {
  return request(base, "/api/projects");
}

export async function createProject(base, name, rootFolder) {
  return request(base, "/api/projects", {
    method: "POST",
    body: JSON.stringify(projectBody(name, rootFolder)),
  });
}

function projectBody(name, rootFolder) {
  const body = nameBody(name);
  if (rootFolder && rootFolder.trim()) body.rootFolder = rootFolder.trim();
  return body;
}

export async function listTaskResult(base, taskId) {
  return request(base, `/api/tasks/${encodeURIComponent(taskId)}/result`);
}

export async function renameProject(base, id, name) {
  return request(base, `/api/projects/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export async function deleteProject(base, id) {
  return request(base, `/api/projects/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function listSessions(base, projectId) {
  return request(
    base,
    `/api/projects/${encodeURIComponent(projectId)}/sessions`,
  );
}

export async function listSessionMessages(base, sessionId, limit) {
  const query =
    Number.isInteger(limit) && limit > 0 ? `?limit=${encodeURIComponent(limit)}` : "";
  return request(
    base,
    `/api/sessions/${encodeURIComponent(sessionId)}/messages${query}`,
  );
}

export async function listSessionTurns(base, sessionId, limit) {
  const query =
    Number.isInteger(limit) && limit > 0 ? `?limit=${encodeURIComponent(limit)}` : "";
  return request(
    base,
    `/api/sessions/${encodeURIComponent(sessionId)}/turns${query}`,
  );
}

export async function createSession(base, projectId, name) {
  return request(
    base,
    `/api/projects/${encodeURIComponent(projectId)}/sessions`,
    { method: "POST", body: JSON.stringify(nameBody(name)) },
  );
}

export async function renameSession(base, id, name) {
  return request(base, `/api/sessions/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

// --- LLM agent management (/api/v1/llm-admin) ---------------------------

const LLM_ADMIN = "/api/v1/llm-admin";

export async function listLlmProviders(base) {
  return request(base, `${LLM_ADMIN}/providers`);
}

export async function createLlmProvider(base, payload) {
  return request(base, `${LLM_ADMIN}/providers`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function updateLlmProvider(base, id, payload) {
  return request(base, `${LLM_ADMIN}/providers/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export async function createLlmAccount(base, providerId, payload) {
  return request(
    base,
    `${LLM_ADMIN}/providers/${encodeURIComponent(providerId)}/accounts`,
    { method: "POST", body: JSON.stringify(payload) },
  );
}

export async function updateLlmAccount(base, accountId, payload) {
  return request(base, `${LLM_ADMIN}/accounts/${encodeURIComponent(accountId)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export async function listLlmModels(base) {
  return request(base, `${LLM_ADMIN}/models`);
}

export async function createLlmModel(base, payload) {
  return request(base, `${LLM_ADMIN}/models`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function listLlmInstances(base) {
  return request(base, `${LLM_ADMIN}/instances`);
}

export async function createLlmInstance(base, payload) {
  return request(base, `${LLM_ADMIN}/instances`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function updateLlmInstance(base, id, payload) {
  return request(base, `${LLM_ADMIN}/instances/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export async function listManagedAgents(base) {
  return request(base, `${LLM_ADMIN}/agents`);
}

export async function updateManagedAgent(base, id, payload) {
  return request(base, `${LLM_ADMIN}/agents/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

/** Atomically replaces an agent's priority-ordered LLM mappings. */
export async function replaceAgentMappings(base, id, mappings) {
  return request(base, `${LLM_ADMIN}/agents/${encodeURIComponent(id)}/mappings`, {
    method: "PUT",
    body: JSON.stringify(mappings),
  });
}

export async function listSkills(base) {
  return request(base, `${LLM_ADMIN}/skills`);
}

/** Newest-first audit trail entries, optionally filtered and paged. */
export async function listAuditEntries(base, { table, rowId, limit = 20, offset = 0 } = {}) {
  const params = new URLSearchParams();
  if (table) params.set("table", table);
  if (rowId != null) params.set("rowId", String(rowId));
  params.set("limit", String(limit));
  params.set("offset", String(offset));
  const query = params.toString();
  return request(base, `${LLM_ADMIN}/audit${query ? `?${query}` : ""}`);
}

export async function createSkill(base, payload) {
  return request(base, `${LLM_ADMIN}/skills`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function updateSkill(base, id, payload) {
  return request(base, `${LLM_ADMIN}/skills/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

/** Atomically replaces an agent's priority-ordered skill attachments. */
export async function replaceAgentSkills(base, id, skills) {
  return request(base, `${LLM_ADMIN}/agents/${encodeURIComponent(id)}/skills`, {
    method: "PUT",
    body: JSON.stringify(skills),
  });
}

export async function listTools(base) {
  return request(base, `${LLM_ADMIN}/tools`);
}

/** Atomically replaces an agent's tool attachments. */
export async function replaceAgentTools(base, id, tools) {
  return request(base, `${LLM_ADMIN}/agents/${encodeURIComponent(id)}/tools`, {
    method: "PUT",
    body: JSON.stringify(tools),
  });
}

// --- Agentic loops (/api/v1/loops) ---------------------------------------

const LOOPS = "/api/v1/loops";

export async function listLoops(base) {
  return request(base, LOOPS);
}

/** Creates a loop from snake_case fields: name, system_prompt, and friends. */
export async function createLoop(base, payload) {
  return request(base, LOOPS, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function updateLoop(base, name, payload) {
  return request(base, `${LOOPS}/${encodeURIComponent(name)}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export async function deleteLoop(base, name) {
  return request(base, `${LOOPS}/${encodeURIComponent(name)}`, {
    method: "DELETE",
  });
}

/** Deep-copies a loop and all its steps under a new name; runs stay on the source. */
export async function cloneLoop(base, name, payload) {
  return request(base, `${LOOPS}/${encodeURIComponent(name)}/clone`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function listLoopSteps(base, name) {
  return request(base, `${LOOPS}/${encodeURIComponent(name)}/steps`);
}

export async function addLoopStep(base, name, payload) {
  return request(base, `${LOOPS}/${encodeURIComponent(name)}/steps`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function updateLoopStep(base, name, key, payload) {
  return request(
    base,
    `${LOOPS}/${encodeURIComponent(name)}/steps/${encodeURIComponent(key)}`,
    {
      method: "PUT",
      body: JSON.stringify(payload),
    },
  );
}

export async function deleteLoopStep(base, name, key) {
  return request(
    base,
    `${LOOPS}/${encodeURIComponent(name)}/steps/${encodeURIComponent(key)}`,
    { method: "DELETE" },
  );
}

/** Atomically replaces every step of a loop (the editor's save). */
export async function replaceLoopSteps(base, name, rows) {
  return request(base, `${LOOPS}/${encodeURIComponent(name)}/steps`, {
    method: "PUT",
    body: JSON.stringify(rows),
  });
}

/** Recent executions of a loop with derived status (read-only). */
export async function listLoopRuns(base, name) {
  return request(base, `${LOOPS}/${encodeURIComponent(name)}/runs`);
}

/** Ordered conditional edges out of a loop's steps (camelCase on the wire). */
export async function listLoopRoutes(base, name) {
  return request(base, `${LOOPS}/${encodeURIComponent(name)}/routes`);
}

/**
 * Atomically replaces every route of a loop. Rows are snake_case on the wire
 * (from_step_key, priority, condition_outcome, condition_kind, condition_text,
 * condition_tool_failed, condition_exact as an object or null, to_step_key).
 */
export async function replaceLoopRoutes(base, name, rows) {
  return request(base, `${LOOPS}/${encodeURIComponent(name)}/routes`, {
    method: "PUT",
    body: JSON.stringify(rows),
  });
}

// --- Task graph (/api/graph, /api/sessions/{id}/tasks, /api/tasks/{id}) ---

function graphQuery(limit) {
  const params = new URLSearchParams();
  if (Number.isInteger(limit) && limit > 0) params.set("limit", String(limit));
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** First-paint snapshot: active projects (or recent fallback) + provider accounts. */
export async function getGraphSnapshot(base, limit = 20) {
  return request(base, `/api/graph/snapshot${graphQuery(limit)}`);
}

/** Sessions of one project, most recently active first. */
export async function listGraphProjectSessions(base, projectId, limit = 50) {
  return request(
    base,
    `/api/graph/projects/${encodeURIComponent(projectId)}/sessions${graphQuery(limit)}`,
  );
}

/** Tasks of one session, ordered by created_at (newest last), capped. */
export async function listSessionTasks(base, sessionId, limit = 50) {
  return request(
    base,
    `/api/sessions/${encodeURIComponent(sessionId)}/tasks${graphQuery(limit)}`,
  );
}

/** Full ledger row for one task (payload/result capped server-side). */
export async function getTaskDetail(base, taskId) {
  return request(base, `/api/tasks/${encodeURIComponent(taskId)}`);
}

/** Replace one task's request payload and flag it user-overridden. */
export async function overrideTaskPayload(base, taskId, payload) {
  return request(base, `/api/tasks/${encodeURIComponent(taskId)}/payload`, {
    method: "PUT",
    body: JSON.stringify({ payload }),
  });
}

/** Archived request payloads for one task, newest first. */
export async function listPayloadVersions(base, taskId) {
  return request(base, `/api/tasks/${encodeURIComponent(taskId)}/payload-versions`);
}

/** Re-run one terminal task as a fresh clone; `test` runs the model call only. */
export async function resubmitTask(base, taskId, test = false) {
  return request(base, `/api/tasks/${encodeURIComponent(taskId)}/resubmit`, {
    method: "POST",
    body: JSON.stringify({ test }),
  });
}

/** Park one live task: the server stops its run and holds the row until resumed. */
export async function pauseTask(base, taskId) {
  return request(base, `/api/tasks/${encodeURIComponent(taskId)}/pause`, {
    method: "POST",
  });
}

/** Resume one paused task in place; the response carries the same task id. */
export async function resumeTask(base, taskId) {
  return request(base, `/api/tasks/${encodeURIComponent(taskId)}/resume`, {
    method: "POST",
  });
}

/** Soft-delete one terminal task. */
export async function deleteTask(base, taskId) {
  return request(base, `/api/tasks/${encodeURIComponent(taskId)}`, {
    method: "DELETE",
  });
}

/** Soft-delete several terminal tasks at once; the response lists the hidden ids. */
export async function bulkDeleteTasks(base, taskIds) {
  return request(base, "/api/tasks/bulk-delete", {
    method: "POST",
    body: JSON.stringify(taskIds),
  });
}

const GRAPH_EVENT_TYPES = [
  "heartbeat",
  "task.created",
  "task.updated",
  "session.created",
  "project.created",
  "project.updated",
  "project.deleted",
];

/**
 * Opens the graph SSE stream. Returns the EventSource so the caller (the
 * mounted Task Graph view) can close it on unmount. The server emits a
 * named `heartbeat` event every 25s (a same-named comment alone would
 * never surface), so liveness is tracked by the caller via
 * onOpen/onEvent/onError timestamps.
 */
export function openGraphEvents(base, { onEvent, onError, onOpen } = {}) {
  const root = normalizeBase(base);
  const source = new EventSource(`${root}/api/graph/events`);
  source.onopen = () => onOpen?.();
  source.onerror = (event) => onError?.(event);
  const handler = (event) => {
    let data = null;
    try {
      data = event.data ? JSON.parse(event.data) : null;
    } catch {
      data = event.data ?? null;
    }
    onEvent?.({ type: event.type, data });
  };
  for (const type of GRAPH_EVENT_TYPES) source.addEventListener(type, handler);
  source.onmessage = handler;
  return source;
}

const CLIENT_ID_KEY = "zenith:client-id";

/** Stable per-browser client id, minted once and reused for server settings. */
export function getClientId() {
  try {
    let id = window.localStorage.getItem(CLIENT_ID_KEY);
    if (!id) {
      id =
        window.crypto?.randomUUID?.() ??
        `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      window.localStorage.setItem(CLIENT_ID_KEY, id);
    }
    return id;
  } catch {
    return null;
  }
}

function clientHeaders(clientId) {
  return {
    "Content-Type": "application/json",
    ...(clientId ? { "X-Client-Id": clientId } : {}),
  };
}

export async function saveClientSettings(base, clientId, report) {
  return request(base, "/api/settings/client", {
    method: "PUT",
    headers: clientHeaders(clientId),
    body: JSON.stringify(report ?? {}),
  });
}

export async function getClientSettings(base, clientId) {
  return request(base, "/api/settings/client", {
    headers: clientHeaders(clientId),
  });
}

/** Loop card layout for this client; null when never saved. */
export async function getLoopLayout(base, clientId, loopName) {
  try {
    const row = await request(
      base,
      `/api/settings/loops/${encodeURIComponent(loopName)}/layout`,
      { headers: clientHeaders(clientId) },
    );
    return row?.cardLayout ? JSON.parse(row.cardLayout) : null;
  } catch (err) {
    if (err?.status === 404) return null;
    throw err;
  }
}

export async function saveLoopLayout(base, clientId, loopName, layout) {
  return request(
    base,
    `/api/settings/loops/${encodeURIComponent(loopName)}/layout`,
    {
      method: "PUT",
      headers: clientHeaders(clientId),
      body: JSON.stringify({ cardLayout: JSON.stringify(layout ?? {}) }),
    },
  );
}
