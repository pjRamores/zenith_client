import { useEffect, useMemo, useRef, useState } from "react";

/**
 * Shared fullscreen viewer for JSON or Markdown text fields (task graph
 * payload/result, chat full message). Detects the content kind: JSON gets a
 * collapsible attribute tree, Markdown gets a lightweight rendered view, and
 * anything else falls back to preformatted text. No new dependencies. When
 * onSave is provided, an Edit toggle swaps the rendered view for a textarea;
 * saving calls onSave with the draft and returns to the rendered view.
 */

function detectContentKind(text) {
  if (text == null || String(text).trim() === "") return "empty";
  const trimmed = String(text).trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      // Not JSON; fall through to Markdown/plain-text detection.
    }
  }
  if (/^(#{1,6}\s+|```|>\s|(\s*[-*+]\s)|(\s*\d+\.\s)|(\|.+\|)\s*$)/m.test(trimmed)) {
    return "markdown";
  }
  return "text";
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* Compact collapsible JSON tree. Paths are positional (parent/index), so
 * duplicate or dotted keys can never collide. Everything starts expanded. */
function JsonNode({ name, value, path, depth, collapsed, onToggle }) {
  const compound = Array.isArray(value) || isPlainObject(value);
  if (!compound) {
    return (
      <div className="jv-row">
        {name != null && (
          <>
            <span className="jv-key">{name}</span>
            <span className="jv-sep">: </span>
          </>
        )}
        <JsonScalar value={value} />
      </div>
    );
  }
  const entries = Array.isArray(value)
    ? value.map((item, index) => [String(index), item])
    : Object.entries(value);
  const isCollapsed = collapsed.has(path);
  const label = Array.isArray(value) ? `Array[${entries.length}]` : `Object{${entries.length}}`;
  return (
    <div className="jv-node">
      <div className="jv-row">
        <button
          type="button"
          className="jv-toggle"
          aria-expanded={!isCollapsed}
          aria-label={`${isCollapsed ? "Expand" : "Collapse"} ${name ?? "root"}`}
          onClick={() => onToggle(path)}
        >
          <span aria-hidden="true">{isCollapsed ? "▸" : "▾"}</span>
        </button>
        {name != null && (
          <>
            <span className="jv-key">{name}</span>
            <span className="jv-sep">: </span>
          </>
        )}
        <span className="jv-preview">{label}</span>
      </div>
      {!isCollapsed && (
        <div className="jv-children">
          {entries.map(([key, item], index) => (
            <JsonNode
              key={`${path}/${index}`}
              name={Array.isArray(value) ? null : key}
              value={item}
              path={`${path}/${index}`}
              depth={depth + 1}
              collapsed={collapsed}
              onToggle={onToggle}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function JsonScalar({ value }) {
  if (value === null) return <span className="jv-null">null</span>;
  if (typeof value === "string") return <span className="jv-string">"{value}"</span>;
  if (typeof value === "number") return <span className="jv-number">{String(value)}</span>;
  if (typeof value === "boolean") return <span className="jv-bool">{String(value)}</span>;
  return <span>{String(value)}</span>;
}

function collectPaths(value, path, into) {
  if (Array.isArray(value) || isPlainObject(value)) {
    into.push(path);
    const entries = Array.isArray(value) ? value : Object.values(value);
    entries.forEach((item, index) => collectPaths(item, `${path}/${index}`, into));
  }
  return into;
}

function JsonTree({ data }) {
  const [collapsed, setCollapsed] = useState(() => new Set());
  const toggle = (path) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };
  return (
    <div className="jv-tree">
      <div className="jv-toolbar">
        <button type="button" className="mini" onClick={() => setCollapsed(new Set())}>
          Expand all
        </button>
        <button
          type="button"
          className="mini"
          onClick={() => setCollapsed(new Set(collectPaths(data, "", [])))}
        >
          Collapse all
        </button>
      </div>
      <JsonNode name={null} value={data} path="" depth={0} collapsed={collapsed} onToggle={toggle} />
    </div>
  );
}

/* Minimal Markdown renderer for the doc shapes in this app (scope/PRD docs,
 * chat replies): headings, fences, tables, lists, quotes, rules, paragraphs,
 * plus inline code, bold, italic, and links. No raw HTML is ever injected. */
const INLINE_TOKEN = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\n]+\))/g;

function renderInline(text, keyPrefix) {
  const parts = String(text).split(INLINE_TOKEN);
  return parts.map((part, index) => {
    const key = `${keyPrefix}-${index}`;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return <code key={key}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={key}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return <em key={key}>{part.slice(1, -1)}</em>;
    }
    const link = /^\[([^\]\n]+)\]\(([^)\n]+)\)$/.exec(part);
    if (link && /^(https?:\/\/|mailto:|\/|#)/.test(link[2])) {
      return (
        <a key={key} href={link[2]} target="_blank" rel="noreferrer">
          {link[1]}
        </a>
      );
    }
    return <span key={key}>{part}</span>;
  });
}

function isTableSeparator(line) {
  return /^\|?[\s:|-]+\|[\s:|-]*$/.test(line.trim()) && line.includes("|");
}

function renderMarkdown(text) {
  const lines = String(text).split("\n");
  const blocks = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (/^\s*$/.test(line)) {
      index += 1;
      continue;
    }
    const fence = /^(\s*)```(\w*)\s*$/.exec(line);
    if (fence) {
      const code = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      index += 1;
      blocks.push(
        <pre key={blocks.length} className="md-code">
          <code>{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const Tag = `h${heading[1].length}`;
      blocks.push(<Tag key={blocks.length}>{renderInline(heading[2], `h-${blocks.length}`)}</Tag>);
      index += 1;
      continue;
    }
    if (
      line.trim().startsWith("|")
      && index + 1 < lines.length
      && isTableSeparator(lines[index + 1])
    ) {
      const splitCells = (row) => row
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((cell) => cell.trim());
      const header = splitCells(line);
      index += 2;
      const rows = [];
      while (index < lines.length && lines[index].trim().startsWith("|")) {
        rows.push(splitCells(lines[index]));
        index += 1;
      }
      blocks.push(
        <table key={blocks.length} className="md-table">
          <thead>
            <tr>
              {header.map((cell, cellIndex) => (
                <th key={cellIndex}>{renderInline(cell, `th-${blocks.length}-${cellIndex}`)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, cellIndex) => (
                  <td key={cellIndex}>{renderInline(cell, `td-${blocks.length}-${rowIndex}-${cellIndex}`)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
      continue;
    }
    if (/^(\s*)(---|\*\*\*|___)\s*$/.test(line)) {
      blocks.push(<hr key={blocks.length} />);
      index += 1;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const quoted = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        quoted.push(lines[index].replace(/^\s*>\s?/, ""));
        index += 1;
      }
      blocks.push(
        <blockquote key={blocks.length}>
          {quoted.map((quotedLine, quotedIndex) => (
            <span key={quotedIndex}>
              {renderInline(quotedLine, `q-${blocks.length}-${quotedIndex}`)}
              {quotedIndex < quoted.length - 1 && <br />}
            </span>
          ))}
        </blockquote>,
      );
      continue;
    }
    const listMatch = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (listMatch) {
      const ordered = /^\d+\.$/.test(listMatch[2]);
      const items = [];
      const baseIndent = listMatch[1].length;
      while (index < lines.length) {
        const itemMatch = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(lines[index]);
        if (!itemMatch || itemMatch[1].length < baseIndent) break;
        items.push(itemMatch[3]);
        index += 1;
      }
      const ListTag = ordered ? "ol" : "ul";
      blocks.push(
        <ListTag key={blocks.length} className="md-list">
          {items.map((item, itemIndex) => (
            <li key={itemIndex}>{renderInline(item, `li-${blocks.length}-${itemIndex}`)}</li>
          ))}
        </ListTag>,
      );
      continue;
    }
    const paragraph = [line];
    index += 1;
    while (
      index < lines.length
      && !/^\s*$/.test(lines[index])
      && !/^(#{1,6}\s+|```|>|\s*([-+]|\d+\.)\s+|\|.+\|\s*$)/.test(lines[index])
    ) {
      paragraph.push(lines[index]);
      index += 1;
    }
    blocks.push(
      <p key={blocks.length}>
        {paragraph.map((paragraphLine, lineIndex) => (
          <span key={lineIndex}>
            {renderInline(paragraphLine, `p-${blocks.length}-${lineIndex}`)}
            {lineIndex < paragraph.length - 1 && <br />}
          </span>
        ))}
      </p>,
    );
  }
  return blocks;
}

export default function FullscreenViewer({ title, text, onClose, onSave }) {
  const editable = typeof onSave === "function";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef(null);
  const kind = useMemo(() => detectContentKind(text), [text]);
  const parsed = useMemo(() => {
    if (kind !== "json") return null;
    try {
      return JSON.parse(String(text).trim());
    } catch {
      return null;
    }
  }, [kind, text]);

  function startEdit() {
    setDraft(String(text ?? ""));
    setEditing(true);
  }

  function cancelEdit() {
    setEditing(false);
    setSaving(false);
  }

  async function saveEdit() {
    if (saving) return;
    setSaving(true);
    try {
      await onSave(draft);
    } finally {
      setSaving(false);
    }
    setEditing(false);
  }

  async function copyContent() {
    const value = String(editing ? draft : (text ?? ""));
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        // Fallback for non-secure contexts without the async API.
        const ta = document.createElement("textarea");
        ta.value = value;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable: leave the button unchanged.
    }
  }

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== "Escape") return;
      if (editing) {
        setEditing(false);
        setSaving(false);
      } else onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editing, onClose]);

  return (
    <div
      className="fs-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title || "Full screen viewer"}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="fs-modal">
        <div className="fs-head">
          <div className="fs-title-wrap">
            <h3>{title || "Full screen"}</h3>
            {kind !== "empty" && <span className="fs-kind">{kind.toUpperCase()}</span>}
          </div>
          <div className="fs-actions">
            <button
              type="button"
              className="mini"
              onClick={copyContent}
              disabled={editing ? !draft : text == null || String(text) === ""}
            >
              {copied ? "Copied" : "Copy"}
            </button>
            {editable && !editing && (
              <button type="button" className="mini" onClick={startEdit}>
                Edit
              </button>
            )}
            <span className="action-divider" aria-hidden="true" />
            {editing ? (
              <>
                <button
                  type="button"
                  className="mini"
                  onClick={cancelEdit}
                  disabled={saving}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="mini is-primary"
                  onClick={saveEdit}
                  disabled={saving}
                >
                  {saving ? "Saving…" : "Save"}
                </button>
              </>
            ) : (
              <button type="button" className="mini" onClick={onClose}>
                Close
              </button>
            )}
          </div>
        </div>
        <div className={editing ? "fs-body fs-body-edit" : "fs-body"}>
          {editing ? (
            <textarea
              className="fs-edit"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              aria-label="Edit content"
            />
          ) : (
            <>
              {kind === "json" && parsed !== null && <JsonTree data={parsed} />}
              {kind === "markdown" && <div className="md-doc">{renderMarkdown(text)}</div>}
              {kind === "text" && <pre className="fs-pre">{String(text)}</pre>}
              {kind === "empty" && <p className="muted">Nothing to show.</p>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
