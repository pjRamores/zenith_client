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

export async function postChat(base, payload) {
  return request(base, "/api/chat", {
    method: "POST",
    body: JSON.stringify(payload),
  });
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
 * Incremental parser for the `text/event-stream` frames the API emits.
 * `data` is JSON-decoded when possible; unknown fields and comments are
 * ignored apart from the optional heartbeat callback.
 */
function createSseParser(onEvent, onHeartbeat) {
  let buffer = "";
  let eventName = "";
  let dataLines = [];

  function dispatch() {
    if (dataLines.length === 0) {
      eventName = "";
      return;
    }
    const payload = dataLines.join("\n");
    const name = eventName || "message";
    dataLines = [];
    eventName = "";
    let data = payload;
    if (payload.length > 0) {
      try {
        data = JSON.parse(payload);
      } catch {
        // Keep the raw text for events that are not JSON.
      }
    }
    onEvent(name, data);
  }

  function handleLine(line) {
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) {
      onHeartbeat?.(line.slice(1).trim());
      return;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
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
      dispatch();
    },
  };
}

/**
 * Runs one chat turn over `POST /api/chat/stream` and resolves with the final
 * `result` payload (the same shape as `POST /api/chat`). `onEvent` receives
 * each event as `(name, data)` so the UI can show `accepted`, `planned`,
 * `running`, `progress`, `completed`, `preview`/`preview-reset` and `done`;
 * `error` or `failed` events become a rejected promise.
 */
export async function streamChat(base, payload, options = {}) {
  const { onEvent, onHeartbeat, signal } = options;
  const root = normalizeBase(base);
  const res = await fetch(`${root}/api/chat/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok) {
    const error = new Error(errorMessage(res.status, await readResponseBody(res)));
    error.status = res.status;
    throw error;
  }

  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream")) {
    const body = await readResponseBody(res);
    // Some proxies answer the stream path with a plain JSON reply; accept it.
    if (body && typeof body === "object" && typeof body.reply === "string") {
      return body;
    }
    const error = new Error(
      "This backend does not stream chat responses (expected text/event-stream).",
    );
    error.streamUnsupported = true;
    throw error;
  }

  let result = null;
  let streamError = null;
  const parser = createSseParser(
    (name, data) => {
      if (name === "result") {
        result = data;
      } else if (name === "done") {
        // Servers that close the progress channel with the reply in hand.
        if (!result && data && typeof data.reply === "string") {
          result = data;
        }
      } else if (name === "error" || name === "failed") {
        const message =
          typeof data === "string"
            ? data
            : data && typeof data === "object"
              ? data.message || data.detail || data.error
              : null;
        streamError = new Error(
          typeof message === "string" && message.trim()
            ? message
            : "The chat stream failed.",
        );
      }
      onEvent?.(name, data);
    },
    (comment) => onHeartbeat?.(comment),
  );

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

  if (streamError) throw streamError;
  return result;
}

export async function listProjects(base) {
  return request(base, "/api/projects");
}

export async function createProject(base, name) {
  return request(base, "/api/projects", {
    method: "POST",
    body: JSON.stringify(nameBody(name)),
  });
}

export async function renameProject(base, id, name) {
  return request(base, `/api/projects/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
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
