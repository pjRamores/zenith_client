import { useCallback, useEffect, useRef, useState } from "react";
import { checkHealth, getDefaultApiBase, postChat } from "./api.js";
import "./App.css";

function newConversationId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `conv-${Date.now()}`;
}

function App() {
  const [apiBase, setApiBase] = useState(getDefaultApiBase());
  const [health, setHealth] = useState({ state: "checking", agent: "" });
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [conversationId, setConversationId] = useState(newConversationId());
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [error, setError] = useState("");
  const listRef = useRef(null);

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

  async function send(e) {
    e.preventDefault();
    const text = input.trim();
    if (!text || sending) return;
    setError("");
    const userMessage = { role: "user", content: text };
    setMessages((prev) => [...prev, userMessage]);
    setInput("");
    setSending(true);
    try {
      const payload = { message: text, conversationId };
      if (provider.trim()) payload.provider = provider.trim();
      if (model.trim()) payload.model = model.trim();
      const data = await postChat(apiBase, payload);
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: data.reply || "(empty reply)",
          actions: data.actions || [],
          provider: data.provider || "",
          model: data.model || "",
        },
      ]);
    } catch (err) {
      setError(err.message || "Chat failed.");
    } finally {
      setSending(false);
    }
  }

  function startNewChat() {
    setMessages([]);
    setError("");
    setConversationId(newConversationId());
  }

  return (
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
        {messages.length === 0 && (
          <p className="empty">
            Ask anything to start. Try <code>help</code> to see what Zenith can
            do.
          </p>
        )}
        {messages.map((m, i) => (
          <article key={i} className={`msg msg-${m.role}`}>
            <div className="bubble">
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
          </article>
        ))}
        {sending && (
          <article className="msg msg-assistant">
            <div className="bubble typing">Thinking…</div>
          </article>
        )}
      </main>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <form className="composer" onSubmit={send}>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Type a message…"
          aria-label="Chat message"
        />
        <button type="submit" disabled={sending || !input.trim()}>
          {sending ? "Sending…" : "Send"}
        </button>
      </form>
    </div>
  );
}

export default App;
