const DEFAULT_API_BASE =
  import.meta.env.VITE_API_BASE || "http://localhost:8081";

export function getDefaultApiBase() {
  return DEFAULT_API_BASE.replace(/\/$/, "");
}

function normalizeBase(base) {
  return (base || DEFAULT_API_BASE).trim().replace(/\/$/, "");
}

export async function checkHealth(base) {
  const root = normalizeBase(base);
  const res = await fetch(`${root}/api/health`);
  if (!res.ok) {
    throw new Error(`Health check failed: HTTP ${res.status}`);
  }
  return res.json();
}

function errorMessage(status, body) {
  if (body && typeof body === "object" && typeof body.message === "string") {
    return body.message;
  }
  if (typeof body === "string" && body.length > 0 && body.length < 500) {
    return body;
  }
  return `Chat failed: HTTP ${status}`;
}

export async function postChat(base, payload) {
  const root = normalizeBase(base);
  const res = await fetch(`${root}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    throw new Error(errorMessage(res.status, body));
  }
  return body;
}
