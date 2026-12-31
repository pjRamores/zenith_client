import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  indexPathForKeyPath,
  indexPathForTreePath,
  keyPathAtLine,
  keyPathForIndexPath,
  lineForKeyPath,
  treePathForIndexPath,
} from "./jsonPathSync.js";

/**
 * Shared fullscreen viewer & editor for JSON, Markdown, and plain text fields
 * (task graph payload/result, agent prompts, loop instructions, chat replies).
 * No external dependencies and no raw HTML injection.
 *
 * When onSave is provided, an Edit toggle switches to a line-numbered editor
 * with optional live Split preview (JSON tree / rendered Markdown), Format /
 * Minify actions for JSON, Tab indentation, and Ctrl/Cmd+S saving.
 */

const MARKDOWN_HINT = /^(#{1,6}\s+|```|>\s|(\s*[-*+]\s)|(\s*\d+\.\s)|(\|.+\|)\s*$)/m;

/* Shared Markdown heuristic for top-level detection and per-value toggles. */
function looksLikeMarkdown(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return false;
  return MARKDOWN_HINT.test(trimmed);
}

function detectContentKind(text) {
  if (text == null || String(text).trim() === "") return "empty";
  const trimmed = String(text).trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      // Not valid JSON; fall through to Markdown / plain-text detection.
    }
  }
  if (looksLikeMarkdown(trimmed)) {
    return "markdown";
  }
  return "text";
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* Parses a string only when it holds a JSON object or array. Scalars
 * ("123", "null") and invalid JSON yield null: no expand affordance. */
function tryParseJsonObjectOrArray(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) || isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/* Node count with an early exit so huge subtrees stay cheap to measure. */
const NESTED_AUTO_EXPAND_NODES = 300;
const NESTED_MAX_DEPTH = 10;
/* Markdown and code strings longer than the limit default to raw (toggle stays available). */
const MD_AUTO_FORMAT_CHARS = 32768;

/* Extension to language, mirroring the backend filename mapping so both sides agree. */
const CODE_LANGUAGE_BY_EXTENSION = {
  swift: "swift",
  py: "python",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  md: "markdown",
  markdown: "markdown",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  xml: "xml",
  plist: "xml",
  xib: "xml",
  storyboard: "xml",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  rb: "ruby",
  go: "go",
  rs: "rust",
  c: "c",
  h: "c",
  cpp: "cpp",
  hpp: "cpp",
  cc: "cpp",
  cs: "csharp",
  php: "php",
  sql: "sql",
};

function languageFromExtension(filename) {
  if (typeof filename !== "string") return null;
  const dot = filename.lastIndexOf(".");
  if (dot < 0 || dot === filename.length - 1) return null;
  return CODE_LANGUAGE_BY_EXTENSION[filename.slice(dot + 1).toLowerCase()] ?? null;
}

/* Explicit language hint from sibling keys ({... language: "swift", content: "..." }). */
function languageFromHint(parent) {
  if (parent == null || typeof parent !== "object" || Array.isArray(parent)) return null;
  if (typeof parent.language === "string" && parent.language.trim()) {
    const clean = parent.language.trim().toLowerCase().replace(/[^a-z0-9+#-]/g, "").slice(0, 20);
    if (clean) return clean;
  }
  const file = typeof parent.filename === "string"
    ? parent.filename
    : (typeof parent.path === "string" ? parent.path : null);
  return languageFromExtension(file);
}

/* Conservative code sniffing for hint-less strings: distinctive markers plus
 * structural shape (balanced braces, semicolon/colon line endings, tag pairs).
 * Returns { language } ("code" when code-like but unidentifiable), else null. */
function sniffCodeLanguage(text) {
  if (typeof text !== "string") return null;
  const lines = text.split("\n");
  const first = (lines[0] || "").trim();
  if (first.startsWith("#!")) {
    const interpreter = first.slice(2).trim().split(/[/\s]+/).pop().toLowerCase();
    const mapped = {
      python: "python", python3: "python", node: "javascript", nodejs: "javascript",
      sh: "shell", bash: "shell", zsh: "shell", dash: "shell", ruby: "ruby",
      perl: "perl", php: "php",
    }[interpreter];
    return { language: mapped ?? "code" };
  }
  const trimmed = text.trim();
  if (/^<[\w!?][^<>]*>/.test(trimmed)
    && (/<\/[\w:.-]+\s*>\s*$/.test(trimmed) || /\/>\s*$/.test(trimmed))) {
    return { language: /^<(!doctype html|html)\b/i.test(trimmed) ? "html" : "xml" };
  }
  const hasBraces = text.includes("{") && text.includes("}");
  let semiLines = 0;
  let colonLines = 0;
  for (const line of lines) {
    if (/;\s*$/.test(line)) semiLines += 1;
    if (/:\s*$/.test(line)) colonLines += 1;
  }
  if (!hasBraces && semiLines < 2 && colonLines < 2) return null;
  const families = [
    ["php", [/<\?php/]],
    ["sql", [/\b(SELECT\s|INSERT\s+INTO|UPDATE\s|DELETE\s+FROM|CREATE\s+TABLE)\b/i]],
    ["go", [/^package\s+\w+/m]],
    ["kotlin", [/\bfun\b/]],
    ["swift", [/\bfunc\b/, /@(main|State|Binding|Published|Environment|Observable)\b/]],
    ["csharp", [/\bnamespace\b/, /\busing\s+System\b/]],
    ["java", [/\bpublic\s+class\b/, /\bSystem\.out\b/, /\bimport\s+java\./]],
    ["cpp", [/\bstd::/, /#include\s*[<"]/]],
    ["c", [/#include\b/]],
    ["typescript", [/:\s*(string|number|boolean|void|any)\b/, /\binterface\s+\w+/]],
    ["javascript", [/=>/, /\bconsole\./, /\brequire\s*\(/, /\bmodule\.exports\b/]],
    ["python", [/\bdef\s+\w+\s*\(/, /\bif\s+__name__\s*==/, /^ *from\s+\S+\s+import\b/m]],
    ["ruby", [/^\s*def\b/m, /\bputs\b/, /\battr_accessor\b/]],
    ["rust", [/\bfn\b/, /\blet\s+mut\b/, /\.unwrap\(\)/]],
    ["shell", [/^\s*(fi|done|esac)\b/m, /\bexport\s+\w+=/]],
  ];
  for (const [language, patterns] of families) {
    if (patterns.some((pattern) => pattern.test(text))) return { language };
  }
  return { language: "code" };
}

function countNodes(value, budget = NESTED_AUTO_EXPAND_NODES + 1) {
  if (!Array.isArray(value) && !isPlainObject(value)) return 1;
  let total = 1;
  const entries = Array.isArray(value) ? value : Object.values(value);
  for (const item of entries) {
    total += countNodes(item, budget);
    if (total > budget) return total;
  }
  return total;
}

function formatBytes(chars) {
  if (chars < 1024) return `${chars} B`;
  if (chars < 1024 * 1024) return `${(chars / 1024).toFixed(1)} KB`;
  return `${(chars / (1024 * 1024)).toFixed(2)} MB`;
}

async function writeClipboard(value) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return true;
  }
  const ta = document.createElement("textarea");
  ta.value = value;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  return ok;
}

function countStats(text, kind, parsedJson) {
  const raw = String(text ?? "");
  const chars = raw.length;
  const lines = raw === "" ? 0 : raw.split("\n").length;
  if (kind === "json" && parsedJson !== null) {
    if (Array.isArray(parsedJson)) {
      return { lines, chars, extra: `${parsedJson.length} item${parsedJson.length === 1 ? "" : "s"}` };
    }
    if (isPlainObject(parsedJson)) {
      const keys = Object.keys(parsedJson).length;
      return { lines, chars, extra: `${keys} key${keys === 1 ? "" : "s"}` };
    }
  }
  const words = raw.trim() ? raw.trim().split(/\s+/).length : 0;
  return { lines, chars, extra: `${words} word${words === 1 ? "" : "s"}` };
}

function parseJsonSafe(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { ok: false, data: null, error: "Empty input" };
  try {
    return { ok: true, data: JSON.parse(trimmed), error: null };
  } catch (err) {
    return { ok: false, data: null, error: err?.message || "Invalid JSON" };
  }
}

/* Safe token-based JSON syntax highlighter for Raw view (React elements only). */
const JSON_TOKEN =
  /("(?:\\.|[^"\\])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\],:])/g;

function renderHighlightedJsonLine(line, lineIndex) {
  const parts = line.split(JSON_TOKEN);
  return parts.map((part, idx) => {
    if (!part) return null;
    const key = `${lineIndex}-${idx}`;
    if (/^"(?:\\.|[^"\\])*"\s*:$/.test(part)) {
      const colonIdx = part.lastIndexOf(":");
      return (
        <span key={key}>
          <span className="jv-tok-key">{part.slice(0, colonIdx)}</span>
          <span className="jv-tok-punct">{part.slice(colonIdx)}</span>
        </span>
      );
    }
    if (part.startsWith('"')) return <span key={key} className="jv-tok-string">{part}</span>;
    if (part === "true" || part === "false") return <span key={key} className="jv-tok-bool">{part}</span>;
    if (part === "null") return <span key={key} className="jv-tok-null">{part}</span>;
    if (/^-?\d/.test(part)) return <span key={key} className="jv-tok-number">{part}</span>;
    if (/^[{}[\],:]$/.test(part)) return <span key={key} className="jv-tok-punct">{part}</span>;
    return <span key={key}>{part}</span>;
  });
}

function LineNumberedCode({ text, highlightJson = false }) {
  const lines = useMemo(() => String(text ?? "").split("\n"), [text]);
  return (
    <div className="fs-code-view">
      <div className="fs-gutter" aria-hidden="true">
        {lines.map((_, i) => (
          <div key={i} className="fs-gutter-line">
            {i + 1}
          </div>
        ))}
      </div>
      <pre className="fs-code-content">
        <code>
          {lines.map((line, i) => (
            <div key={i} className="fs-code-line">
              {highlightJson ? renderHighlightedJsonLine(line, i) : (line || " ")}
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
}

/* Search helper for JSON tree: returns matched node paths & ancestor paths to expand. */
function collectJsonMatches(value, name, path, query, matched, expand) {
  if (!query) return false;
  const q = query.toLowerCase();
  const keyMatch = name != null && String(name).toLowerCase().includes(q);
  const compound = Array.isArray(value) || isPlainObject(value);
  if (!compound) {
    const valMatch = String(value).toLowerCase().includes(q);
    if (keyMatch || valMatch) {
      matched.add(path);
      return true;
    }
    return false;
  }
  const entries = Array.isArray(value)
    ? value.map((item, idx) => [String(idx), item])
    : Object.entries(value);
  let childHit = false;
  entries.forEach(([k, item], idx) => {
    if (collectJsonMatches(item, Array.isArray(value) ? null : k, `${path}/${idx}`, query, matched, expand)) {
      childHit = true;
    }
  });
  if (keyMatch) matched.add(path);
  if (childHit) expand.add(path);
  return keyMatch || childHit;
}

function collectPaths(value, path, into) {
  if (Array.isArray(value) || isPlainObject(value)) {
    into.push(path);
    const entries = Array.isArray(value) ? value : Object.values(value);
    entries.forEach((item, index) => collectPaths(item, `${path}/${index}`, into));
  }
  return into;
}

function JsonScalar({ value }) {
  if (value === null) return <span className="jv-null">null</span>;
  if (typeof value === "string") return <span className="jv-string">&quot;{value}&quot;</span>;
  if (typeof value === "number") return <span className="jv-number">{String(value)}</span>;
  if (typeof value === "boolean") return <span className="jv-bool">{String(value)}</span>;
  return <span>{String(value)}</span>;
}

function JsonCopyButton({ value, label }) {
  const [ok, setOk] = useState(false);
  const timerRef = useRef(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  async function onCopy(event) {
    event.stopPropagation();
    try {
      const serialized = typeof value === "string" ? value : JSON.stringify(value, null, 2);
      await writeClipboard(serialized);
      setOk(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setOk(false), 1200);
    } catch {
      // Clipboard unavailable.
    }
  }

  return (
    <button
      type="button"
      className={`jv-copy-btn${ok ? " is-copied" : ""}`}
      onClick={onCopy}
      title={ok ? "Copied" : `Copy ${label}`}
      aria-label={ok ? "Copied" : `Copy ${label}`}
    >
      {ok ? (
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="3.5 8.5 6.5 11.5 12.5 4.5" />
        </svg>
      ) : (
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
          <path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7" />
        </svg>
      )}
    </button>
  );
}

/* Embedded JSON string expanded inline: its own collapse set (paths are
 * namespaced under `${path}/$json` so they never collide with sibling
 * state), parent search/copy context passed through. */
function JsonNestedTree({
  value,
  path,
  depth,
  isLast,
  matchedPaths,
  expandPaths,
  filtering,
  autoExpand,
  highlightPath,
  onSelectPath,
}) {
  const [collapsed, setCollapsed] = useState(() =>
    autoExpand ? new Set() : new Set(collectPaths(value, path, [])),
  );
  const toggle = (target) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(target)) next.delete(target);
      else next.add(target);
      return next;
    });
  };
  return (
    <div className="jv-nested">
      <JsonNode
        name={null}
        arrayIndex={null}
        value={value}
        path={path}
        depth={depth}
        isLast={isLast}
        collapsed={collapsed}
        matchedPaths={matchedPaths}
        expandPaths={expandPaths}
        filtering={filtering}
        onToggle={toggle}
        highlightPath={highlightPath}
        onSelectPath={onSelectPath}
      />
    </div>
  );
}

function JsonNode({
  name,
  arrayIndex,
  value,
  path,
  depth,
  isLast,
  collapsed,
  matchedPaths,
  expandPaths,
  filtering,
  onToggle,
  parentValue,
  highlightPath,
  onSelectPath,
}) {
  const linked = highlightPath != null && highlightPath !== "" && path === highlightPath;
  const linkable = typeof onSelectPath === "function" && path !== "";
  const selectPath = linkable ? () => onSelectPath(path) : undefined;
  /* Embedded formatted values for plain strings, highest precision first:
   * JSON, then an explicit language hint from sibling keys, then Markdown,
   * then content sniffing. View mode defaults to formatted, except oversized
   * values which default to raw (toggle always stays available). */
  const nestedParsed = useMemo(
    () => (depth < NESTED_MAX_DEPTH && typeof value === "string"
      ? tryParseJsonObjectOrArray(value)
      : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [value],
  );
  const hintedLanguage = useMemo(
    () => (nestedParsed == null && typeof value === "string"
      ? languageFromHint(parentValue)
      : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [value, nestedParsed, parentValue],
  );
  const markdownText = useMemo(
    () => (nestedParsed == null && hintedLanguage == null && depth < NESTED_MAX_DEPTH
      && typeof value === "string" && looksLikeMarkdown(value) ? value : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [value, nestedParsed, hintedLanguage],
  );
  const codeInfo = useMemo(
    () => {
      if (nestedParsed != null || typeof value !== "string") return null;
      if (hintedLanguage) return { language: hintedLanguage, source: "hint" };
      if (markdownText != null) return null;
      return sniffCodeLanguage(value);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [value, nestedParsed, hintedLanguage, markdownText],
  );
  const [viewMode, setViewMode] = useState(() => {
    if (nestedParsed != null) {
      return countNodes(nestedParsed) <= NESTED_AUTO_EXPAND_NODES ? "formatted" : "raw";
    }
    if (codeInfo != null || markdownText != null) {
      return String(value ?? "").length <= MD_AUTO_FORMAT_CHARS ? "formatted" : "raw";
    }
    return "raw";
  });
  const compound = Array.isArray(value) || isPlainObject(value);
  const isMatch = filtering && matchedPaths.has(path);
  const comma = !isLast ? <span className="jv-punct">,</span> : null;

  if (!compound) {
    const toggleable = nestedParsed != null || markdownText != null || codeInfo != null;
    const showFormatted = toggleable && viewMode === "formatted";
    const formatLabel = nestedParsed != null ? "JSON" : (codeInfo != null ? codeInfo.language : "MD");
    return (
      <>
        <div
          className={`jv-row${isMatch ? " is-match" : ""}${linked ? " is-linked" : ""}`}
          data-jv-path={path}
        >
          <span className="jv-toggle-spacer" aria-hidden="true" />
          {name != null && (
            <>
              <span
                className={`jv-key${linkable ? " is-linkable" : ""}`}
                onClick={selectPath}
              >&quot;{name}&quot;</span>
              <span className="jv-sep">: </span>
            </>
          )}
          {arrayIndex != null && (
            <span
              className={`jv-index${linkable ? " is-linkable" : ""}`}
              onClick={selectPath}
            >{arrayIndex}</span>
          )}
          {(!toggleable || !showFormatted) && <JsonScalar value={value} />}
          {toggleable && (
            <span className="jv-view-toggle" role="group" aria-label="String view">
              <button
                type="button"
                className={`jv-view-btn${showFormatted ? " is-active" : ""}`}
                onClick={() => setViewMode("formatted")}
                title={`Show as ${formatLabel}`}
                aria-pressed={showFormatted}
              >
                {formatLabel}
              </button>
              <button
                type="button"
                className={`jv-view-btn${!showFormatted ? " is-active" : ""}`}
                onClick={() => setViewMode("raw")}
                title="Show raw string"
                aria-pressed={!showFormatted}
              >
                raw
              </button>
            </span>
          )}
          {comma}
          <JsonCopyButton value={value} label={name ?? "value"} />
        </div>
        {toggleable && showFormatted && nestedParsed != null && (
          <JsonNestedTree
            value={nestedParsed}
            path={`${path}/$json`}
            depth={depth + 1}
            isLast
            matchedPaths={matchedPaths}
            expandPaths={expandPaths}
            filtering={filtering}
            autoExpand={countNodes(nestedParsed) <= NESTED_AUTO_EXPAND_NODES}
            highlightPath={highlightPath}
            onSelectPath={onSelectPath}
          />
        )}
        {toggleable && showFormatted && markdownText != null && (
          <div className="jv-nested">
            <div className="md-doc">{renderMarkdown(markdownText)}</div>
          </div>
        )}
        {toggleable && showFormatted && markdownText == null && codeInfo != null && (
          <div className="jv-nested">
            <MdCodeBlock language={codeInfo.language} code={value} />
          </div>
        )}
      </>
    );
  }

  const isArr = Array.isArray(value);
  const entries = isArr
    ? value.map((item, index) => [String(index), item])
    : Object.entries(value);
  const openBrace = isArr ? "[" : "{";
  const closeBrace = isArr ? "]" : "}";
  const countLabel = isArr
    ? `${entries.length} item${entries.length === 1 ? "" : "s"}`
    : `${entries.length} key${entries.length === 1 ? "" : "s"}`;

  const isCollapsed = filtering
    ? !expandPaths.has(path) && entries.length > 0 && collapsed.has(path)
    : collapsed.has(path);

  if (entries.length === 0) {
    return (
      <div
        className={`jv-row${isMatch ? " is-match" : ""}${linked ? " is-linked" : ""}`}
        data-jv-path={path}
      >
        <span className="jv-toggle-spacer" aria-hidden="true" />
        {name != null && (
          <>
            <span
              className={`jv-key${linkable ? " is-linkable" : ""}`}
              onClick={selectPath}
            >&quot;{name}&quot;</span>
            <span className="jv-sep">: </span>
          </>
        )}
        {arrayIndex != null && (
          <span
            className={`jv-index${linkable ? " is-linkable" : ""}`}
            onClick={selectPath}
          >{arrayIndex}</span>
        )}
        <span className="jv-punct">{openBrace}{closeBrace}</span>
        {comma}
      </div>
    );
  }

  return (
    <div className="jv-node">
      <div
        className={`jv-row is-branch${isMatch ? " is-match" : ""}${linked ? " is-linked" : ""}`}
        data-jv-path={path}
      >
        <button
          type="button"
          className={`jv-toggle${isCollapsed ? " is-collapsed" : ""}`}
          aria-expanded={!isCollapsed}
          aria-label={`${isCollapsed ? "Expand" : "Collapse"} ${name ?? "root"}`}
          onClick={() => onToggle(path)}
        >
          <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="3 4.5 6 7.5 9 4.5" />
          </svg>
        </button>
        {name != null && (
          <>
            <span
              className={`jv-key${linkable ? " is-linkable" : ""}`}
              onClick={selectPath}
            >&quot;{name}&quot;</span>
            <span className="jv-sep">: </span>
          </>
        )}
        {arrayIndex != null && (
          <span
            className={`jv-index${linkable ? " is-linkable" : ""}`}
            onClick={selectPath}
          >{arrayIndex}</span>
        )}
        <span className="jv-punct">{openBrace}</span>
        {isCollapsed ? (
          <button
            type="button"
            className="jv-preview-btn"
            onClick={() => onToggle(path)}
          >
            {countLabel}
          </button>
        ) : (
          <span className="jv-meta">{countLabel}</span>
        )}
        {isCollapsed && (
          <>
            <span className="jv-punct">{closeBrace}</span>
            {comma}
          </>
        )}
        <JsonCopyButton value={value} label={name ?? "object"} />
      </div>
      {!isCollapsed && (
        <>
          <div className="jv-children">
            {entries.map(([key, item], index) => (
              <JsonNode
                key={`${path}/${index}`}
                name={isArr ? null : key}
                arrayIndex={isArr ? index : null}
                value={item}
                path={`${path}/${index}`}
                depth={depth + 1}
                isLast={index === entries.length - 1}
                collapsed={collapsed}
                matchedPaths={matchedPaths}
                expandPaths={expandPaths}
                filtering={filtering}
                onToggle={onToggle}
                parentValue={value}
                highlightPath={highlightPath}
                onSelectPath={onSelectPath}
              />
            ))}
          </div>
          <div className="jv-row jv-close-row">
            <span className="jv-toggle-spacer" aria-hidden="true" />
            <span className="jv-punct">{closeBrace}</span>
            {comma}
          </div>
        </>
      )}
    </div>
  );
}

/* Centers a row in its scroll container with plain scrollTop math: deterministic
 * under backdrop-filter and entry animations, where scrollIntoView misbehaves. */
function scrollRowIntoView(scroller, row) {
  if (!scroller || !row) return;
  const apply = () => {
    const scrollerRect = scroller.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    scroller.scrollTop = Math.max(0,
      scroller.scrollTop + (rowRect.top - scrollerRect.top)
        - Math.max(0, (scroller.clientHeight - rowRect.height) / 2));
  };
  apply();
  requestAnimationFrame(apply);
}

function JsonTree({ data, compact = false, highlightPath, onSelectPath }) {
  const [collapsed, setCollapsed] = useState(() => new Set());
  const [query, setQuery] = useState("");
  const trimmedQuery = query.trim();
  const scrollRef = useRef(null);

  useEffect(() => {
    if (!highlightPath) return;
    setCollapsed((prev) => {
      const parts = highlightPath.split("/").filter((part) => part !== "");
      const ancestors = [""];
      for (let index = 0; index < parts.length - 1; index += 1) {
        ancestors.push(`/${parts.slice(0, index + 1).join("/")}`);
      }
      if (!ancestors.some((ancestor) => prev.has(ancestor))) return prev;
      const next = new Set(prev);
      ancestors.forEach((ancestor) => next.delete(ancestor));
      return next;
    });
  }, [highlightPath]);

  /* Runs after every expansion commit, so the row exists even when the
   * highlight just forced collapsed ancestors open. Manual collapse toggles
   * never yank the scroll back: only a fresh highlight seeks. */
  const scrolledRef = useRef(null);
  useLayoutEffect(() => {
    if (!highlightPath) {
      scrolledRef.current = null;
      return;
    }
    if (scrolledRef.current === highlightPath) return;
    const rows = scrollRef.current?.querySelectorAll("[data-jv-path]");
    const row = rows
      ? Array.from(rows).find((element) => element.getAttribute("data-jv-path") === highlightPath)
      : null;
    if (!row) return;
    scrollRowIntoView(scrollRef.current, row);
    scrolledRef.current = highlightPath;
  }, [highlightPath, collapsed]);

  const { matchedPaths, expandPaths } = useMemo(() => {
    const matched = new Set();
    const expand = new Set();
    if (trimmedQuery) {
      collectJsonMatches(data, null, "", trimmedQuery, matched, expand);
    }
    return { matchedPaths: matched, expandPaths: expand };
  }, [data, trimmedQuery]);

  const toggle = (path) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <div className={`jv-tree${compact ? " is-compact" : ""}`}>
      <div className="jv-toolbar">
        <div className="jv-search-wrap">
          <svg className="jv-search-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <circle cx="7" cy="7" r="4.5" />
            <line x1="10.5" y1="10.5" x2="14" y2="14" />
          </svg>
          <input
            type="search"
            className="jv-search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search keys or values…"
            aria-label="Filter JSON keys or values"
          />
          {trimmedQuery && (
            <span className="jv-match-count tabular">
              {matchedPaths.size} {matchedPaths.size === 1 ? "match" : "matches"}
            </span>
          )}
        </div>
        <div className="jv-toolbar-btns">
          <button type="button" className="mini" onClick={() => setCollapsed(new Set())}>
            Expand
          </button>
          <button
            type="button"
            className="mini"
            onClick={() => setCollapsed(new Set(collectPaths(data, "", [])))}
          >
            Collapse
          </button>
        </div>
      </div>
      <div className="jv-scroll" ref={scrollRef}>
        <JsonNode
          name={null}
          arrayIndex={null}
          value={data}
          path=""
          depth={0}
          isLast
          collapsed={collapsed}
          matchedPaths={matchedPaths}
          expandPaths={expandPaths}
          filtering={Boolean(trimmedQuery)}
          onToggle={toggle}
          highlightPath={highlightPath}
          onSelectPath={onSelectPath}
        />
      </div>
    </div>
  );
}

/* Safe code fence block with language badge and Copy button. */
function MdCodeBlock({ language, code }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  async function onCopy() {
    try {
      await writeClipboard(code);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable.
    }
  }

  return (
    <div className="md-code-wrap">
      <div className="md-code-head">
        <span className="md-code-lang">{language || "code"}</span>
        <button type="button" className="md-code-copy" onClick={onCopy}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="md-code">
        <code>{code}</code>
      </pre>
    </div>
  );
}

/* Minimal Markdown renderer (no raw HTML injection): headings, fences with
 * copy header, tables, task lists, lists, quotes, rules, paragraphs, inline
 * code, bold, italic, and safe links. */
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
  const lines = String(text ?? "").split("\n");
  const blocks = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (/^\s*$/.test(line)) {
      index += 1;
      continue;
    }
    const fence = /^(\s*)```([\w.+-]*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[2] || "";
      const code = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      index += 1;
      blocks.push(
        <MdCodeBlock key={blocks.length} language={lang} code={code.join("\n")} />,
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
        <div key={blocks.length} className="md-table-wrap">
          <table className="md-table">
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
          </table>
        </div>,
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
      const hasTask = !ordered && items.some((item) => /^\[[ xX]\]\s/.test(item));
      blocks.push(
        <ListTag key={blocks.length} className={`md-list${hasTask ? " is-task-list" : ""}`}>
          {items.map((item, itemIndex) => {
            const taskMatch = !ordered ? /^\[([ xX])\]\s+(.*)$/.exec(item) : null;
            if (taskMatch) {
              const checked = taskMatch[1].toLowerCase() === "x";
              return (
                <li key={itemIndex} className={`md-task-item${checked ? " is-checked" : ""}`}>
                  <span className={`md-checkbox${checked ? " is-checked" : ""}`} aria-hidden="true">
                    {checked && (
                      <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="2.5 6.2 5 8.7 9.5 3.3" />
                      </svg>
                    )}
                  </span>
                  <span>{renderInline(taskMatch[2], `li-${blocks.length}-${itemIndex}`)}</span>
                </li>
              );
            }
            return (
              <li key={itemIndex}>{renderInline(item, `li-${blocks.length}-${itemIndex}`)}</li>
            );
          })}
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

/* Line-numbered monospace editor with synchronized scroll gutter & Tab/Shift+Tab indent.
 * Optional cursor-link props: onCursorActivity reports the 0-based caret line on
 * selection, click, and key movement; activeLine highlights that gutter row. */
function CodeEditorPane({ value, onChange, onSaveShortcut, placeholder, activeLine, onCursorActivity }) {
  const gutterRef = useRef(null);
  const taRef = useRef(null);
  const lineCount = useMemo(() => Math.max(1, String(value ?? "").split("\n").length), [value]);

  function handleScroll(event) {
    if (gutterRef.current) gutterRef.current.scrollTop = event.target.scrollTop;
  }

  function reportCursor(event) {
    if (typeof onCursorActivity !== "function") return;
    const caret = event.target.selectionStart ?? 0;
    onCursorActivity(String(value ?? "").slice(0, caret).split("\n").length - 1);
  }

  function handleKeyDown(event) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      onSaveShortcut?.();
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      const el = event.target;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const current = el.value;
      if (event.shiftKey) {
        const lineStart = current.lastIndexOf("\n", start - 1) + 1;
        const before = current.slice(0, lineStart);
        const target = current.slice(lineStart);
        const strip = target.startsWith("  ") ? 2 : target.startsWith("\t") || target.startsWith(" ") ? 1 : 0;
        if (strip > 0) {
          const next = before + target.slice(strip);
          onChange(next);
          requestAnimationFrame(() => {
            el.selectionStart = Math.max(lineStart, start - strip);
            el.selectionEnd = Math.max(lineStart, end - strip);
          });
        }
      } else {
        const next = `${current.slice(0, start)}  ${current.slice(end)}`;
        onChange(next);
        requestAnimationFrame(() => {
          el.selectionStart = start + 2;
          el.selectionEnd = start + 2;
        });
      }
    }
  }

  return (
    <div className="fs-editor-shell">
      <div ref={gutterRef} className="fs-editor-gutter" aria-hidden="true">
        {Array.from({ length: lineCount }, (_, idx) => (
          <div key={idx} className={`fs-gutter-line${idx === activeLine ? " is-active" : ""}`}>
            {idx + 1}
          </div>
        ))}
      </div>
      <textarea
        ref={taRef}
        className="fs-edit"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onScroll={handleScroll}
        onSelect={reportCursor}
        onClick={reportCursor}
        onKeyUp={reportCursor}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        spellCheck={false}
        aria-label="Edit content"
      />
    </div>
  );
}

export default function FullscreenViewer({ title, text, onClose, onSave }) {
  const editable = typeof onSave === "function";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [copied, setCopied] = useState(false);
  const [viewMode, setViewMode] = useState("rendered"); // "rendered" | "raw"
  const [editMode, setEditMode] = useState("split"); // "write" | "split" | "preview"
  const copyTimerRef = useRef(null);
  const modalRef = useRef(null);
  const [linkedPath, setLinkedPath] = useState(null);
  const [activeLine, setActiveLine] = useState(null);
  const pendingAnchorRef = useRef(null);

  const sourceText = String(text ?? "");
  const activeText = editing ? draft : sourceText;
  const kind = useMemo(() => detectContentKind(sourceText), [sourceText]);
  const draftKind = useMemo(() => {
    const trimmed = String(draft ?? "").trim();
    if (kind === "json" || trimmed.startsWith("{") || trimmed.startsWith("[")) return "json";
    return detectContentKind(draft);
  }, [kind, draft]);
  const effectiveKind = editing ? draftKind : kind;

  const parsedSource = useMemo(() => {
    if (kind !== "json") return null;
    return parseJsonSafe(sourceText).data;
  }, [kind, sourceText]);

  const draftJson = useMemo(() => {
    if (!editing || draftKind !== "json") return null;
    return parseJsonSafe(draft);
  }, [editing, draftKind, draft]);

  const rawPrettyJson = useMemo(() => {
    if (kind !== "json" || parsedSource === null) return sourceText;
    return JSON.stringify(parsedSource, null, 2);
  }, [kind, parsedSource, sourceText]);

  const stats = useMemo(
    () => countStats(activeText, effectiveKind, editing ? draftJson?.data ?? null : parsedSource),
    [activeText, effectiveKind, editing, draftJson, parsedSource],
  );

  const isDirty = editing && draft !== sourceText;
  const canSplitPreview = effectiveKind === "json" || effectiveKind === "markdown";

  /* Where the user was looking before switching to edit: tree row path or raw
   * line index. Read from the still-mounted view DOM, applied after edit mounts. */
  function captureViewAnchor() {
    const root = modalRef.current;
    if (!root) return null;
    const scroller = root.querySelector(".jv-scroll");
    if (scroller) {
      const top = scroller.getBoundingClientRect().top;
      const bottom = top + scroller.clientHeight;
      const rows = scroller.querySelectorAll("[data-jv-path]");
      for (const element of rows) {
        const rect = element.getBoundingClientRect();
        if (rect.bottom > top + 4 && rect.top < bottom) {
          const path = element.getAttribute("data-jv-path");
          if (path) return { type: "path", path };
        }
      }
      return null;
    }
    const code = root.querySelector(".fs-code-view");
    if (code) {
      const body = root.querySelector(".fs-body");
      const viewport = (body ?? code).getBoundingClientRect();
      const lines = code.querySelectorAll(".fs-code-line");
      for (let index = 0; index < lines.length; index += 1) {
        const rect = lines[index].getBoundingClientRect();
        if (rect.bottom > viewport.top + 4 && rect.top < viewport.bottom) {
          return { type: "line", line: index };
        }
      }
    }
    return null;
  }

  function startEdit() {
    setSaveError("");
    pendingAnchorRef.current = captureViewAnchor();
    const initial = kind === "json" && parsedSource !== null
      ? JSON.stringify(parsedSource, null, 2)
      : sourceText;
    setDraft(initial);
    setEditMode(kind === "json" || kind === "markdown" ? "split" : "write");
    setEditing(true);
  }

  function cancelEdit() {
    // Keep the linked position: returning to view restores the scroll there.
    setEditing(false);
    setSaving(false);
  }

  /* Split-view scroll sync for JSON: the editor caret and the tree stay on the same value. */
  const syncJson =
    editing && canSplitPreview && draftKind === "json" && draftJson?.ok === true;

  function handleEditorCursor(line) {
    if (!syncJson) return;
    setActiveLine(line);
    const keyPath = keyPathAtLine(draft, line);
    const indexPath = keyPath ? indexPathForKeyPath(draftJson.data, keyPath) : null;
    setLinkedPath(indexPath ? treePathForIndexPath(indexPath) : null);
  }

  function focusEditorLine(line, treePath) {
    const ta = modalRef.current?.querySelector("textarea.fs-edit");
    if (!ta) return false;
    const lines = String(draft).split("\n");
    if (!Number.isInteger(line) || line < 0 || line >= lines.length) return false;
    let start = 0;
    for (let index = 0; index < line; index += 1) {
      start += lines[index].length + 1;
    }
    const end = Math.min(ta.value.length, start + (lines[line] ?? "").length);
    const scrollToLine = () => {
      ta.focus({ preventScroll: true });
      ta.selectionStart = start;
      ta.selectionEnd = end;
      const lineHeight = parseFloat(window.getComputedStyle(ta).lineHeight) || 0;
      if (lineHeight > 0) {
        ta.scrollTop = Math.max(0, line * lineHeight - ta.clientHeight / 2);
      }
    };
    scrollToLine();
    // A second pass after paint covers late layout (fonts, wrapping): the
    // selection is already exact, this only guarantees visibility.
    requestAnimationFrame(() => {
      if (document.activeElement === ta) scrollToLine();
    });
    setActiveLine(line);
    setLinkedPath(treePath ?? null);
    return true;
  }

  function handlePreviewSelect(treePath) {
    if (!syncJson) return;
    // Nested formatted strings live in a reparsed document with their own line
    // numbers: map the click back to the host string's own source line.
    const marker = treePath.indexOf("/$json");
    const hostPath = (marker < 0 ? treePath : treePath.slice(0, marker)) || "";
    if (!hostPath) return;
    const indexPath = indexPathForTreePath(hostPath);
    const keyPath = indexPath ? keyPathForIndexPath(draftJson.data, indexPath) : null;
    const line = keyPath ? lineForKeyPath(draft, keyPath) : null;
    if (line == null) return;
    focusEditorLine(line, hostPath);
  }

  /* After switching to edit, land the editor where the user was looking. After
   * switching back to view, restore the raw-code scroll the same way (the tree
   * view restores itself through highlightPath). */
  useEffect(() => {
    if (!editing) {
      if (activeLine == null) return;
      const code = modalRef.current?.querySelector(".fs-code-view");
      const rows = code?.querySelectorAll(".fs-code-line");
      const row = rows != null && activeLine < rows.length ? rows[activeLine] : null;
      if (!row) return;
      let scroller = row.parentElement;
      while (scroller && scroller !== modalRef.current) {
        const style = window.getComputedStyle(scroller);
        if (/(auto|scroll)/.test(style.overflowY || "")
          && scroller.scrollHeight > scroller.clientHeight + 1) {
          break;
        }
        scroller = scroller.parentElement;
      }
      if (scroller && scroller !== modalRef.current) {
        scrollRowIntoView(scroller, row);
      }
      return;
    }
    const anchor = pendingAnchorRef.current;
    pendingAnchorRef.current = null;
    if (!anchor) return;
    const canLink = draftKind === "json" && draftJson?.ok === true;
    if (anchor.type === "path" && canLink) {
      const indexPath = indexPathForTreePath(anchor.path);
      const keyPath = indexPath ? keyPathForIndexPath(draftJson.data, indexPath) : null;
      const line = keyPath ? lineForKeyPath(draft, keyPath) : null;
      if (line == null) return;
      const linked = treePathForIndexPath(indexPath);
      focusEditorLine(line, linked);
      return;
    }
    if (anchor.type === "line") {
      const line = Math.min(anchor.line, String(draft).split("\n").length - 1);
      let linked = null;
      if (canLink) {
        const keyPath = keyPathAtLine(draft, line);
        const indexPath = keyPath ? indexPathForKeyPath(draftJson.data, keyPath) : null;
        linked = indexPath ? treePathForIndexPath(indexPath) : null;
      }
      focusEditorLine(line, linked);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  async function saveEdit() {
    if (saving || !isDirty) return;
    setSaving(true);
    setSaveError("");
    try {
      await onSave(draft);
    } catch (err) {
      setSaveError(err?.message || String(err));
      return;
    } finally {
      setSaving(false);
    }
    setEditing(false);
  }

  function formatDraftJson(minified = false) {
    if (!draftJson?.ok) return;
    setDraft(minified ? JSON.stringify(draftJson.data) : JSON.stringify(draftJson.data, null, 2));
  }

  async function copyContent() {
    const value = editing ? draft : (viewMode === "raw" && kind === "json" ? rawPrettyJson : sourceText);
    try {
      await writeClipboard(value);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable.
    }
  }

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== "Escape") return;
      if (editing) {
        setEditing(false);
        setSaving(false);
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editing, onClose]);

  const kindLabel = effectiveKind === "markdown" ? "Markdown" : effectiveKind.toUpperCase();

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
      <div className="fs-modal" ref={modalRef}>
        <div className="fs-head">
          <div className="fs-title-wrap">
            <h3 title={title || "Full screen"}>{title || "Full screen"}</h3>
            {effectiveKind !== "empty" && (
              <span className={`fs-kind kind-${effectiveKind}`}>{kindLabel}</span>
            )}
            {isDirty && <span className="fs-dirty-dot" title="Unsaved changes">Modified</span>}
          </div>

          <div className="fs-actions">
            {!editing && (kind === "json" || kind === "markdown") && (
              <div className="fs-segmented" role="group" aria-label="View mode">
                <button
                  type="button"
                  className={viewMode === "rendered" ? "is-active" : ""}
                  onClick={() => setViewMode("rendered")}
                >
                  {kind === "json" ? "Tree" : "Rendered"}
                </button>
                <button
                  type="button"
                  className={viewMode === "raw" ? "is-active" : ""}
                  onClick={() => setViewMode("raw")}
                >
                  {kind === "json" ? "Raw" : "Source"}
                </button>
              </div>
            )}

            {editing && canSplitPreview && (
              <div className="fs-segmented" role="group" aria-label="Editor layout">
                <button
                  type="button"
                  className={editMode === "write" ? "is-active" : ""}
                  onClick={() => setEditMode("write")}
                >
                  Write
                </button>
                <button
                  type="button"
                  className={editMode === "split" ? "is-active" : ""}
                  onClick={() => setEditMode("split")}
                >
                  Split
                </button>
                <button
                  type="button"
                  className={editMode === "preview" ? "is-active" : ""}
                  onClick={() => setEditMode("preview")}
                >
                  Preview
                </button>
              </div>
            )}

            {editing && draftKind === "json" && (
              <div className="fs-format-group">
                <button
                  type="button"
                  className="mini"
                  disabled={!draftJson?.ok}
                  onClick={() => formatDraftJson(false)}
                  title={draftJson?.ok ? "Pretty-print JSON (2 spaces)" : "Fix JSON syntax to format"}
                >
                  Format
                </button>
                <button
                  type="button"
                  className="mini"
                  disabled={!draftJson?.ok}
                  onClick={() => formatDraftJson(true)}
                  title={draftJson?.ok ? "Minify JSON to one line" : "Fix JSON syntax to minify"}
                >
                  Minify
                </button>
              </div>
            )}

            <button
              type="button"
              className={`mini fs-copy-btn${copied ? " is-copied" : ""}`}
              onClick={copyContent}
              disabled={editing ? !draft : sourceText === ""}
            >
              {copied ? "Copied!" : "Copy"}
            </button>

            {editable && !editing && (
              <button type="button" className="mini" onClick={startEdit}>
                Edit
              </button>
            )}

            <span className="action-divider" aria-hidden="true" />

            {editing ? (
              <>
                {saveError && (
                  <span className="form-error" role="alert">
                    {saveError}
                  </span>
                )}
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
                  disabled={saving || !isDirty}
                  title={!isDirty ? "Edit the content to enable Save" : undefined}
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

        <div
          className={
            editing
              ? `fs-body fs-body-edit mode-${canSplitPreview ? editMode : "write"}`
              : `fs-body kind-${kind}${viewMode === "raw" ? " is-raw" : ""}`
          }
        >
          {editing ? (
            <>
              {(editMode !== "preview" || !canSplitPreview) && (
                <div className="fs-pane fs-pane-editor">
                  <CodeEditorPane
                    value={draft}
                    onChange={setDraft}
                    onSaveShortcut={saveEdit}
                    activeLine={syncJson ? activeLine : null}
                    onCursorActivity={syncJson ? handleEditorCursor : undefined}
                    placeholder={
                      draftKind === "json"
                        ? '{\n  "key": "value"\n}'
                        : "Write Markdown or plain text…"
                    }
                  />
                </div>
              )}
              {canSplitPreview && editMode !== "write" && (
                <div className="fs-pane fs-pane-preview">
                  {draftKind === "json" ? (
                    draftJson?.ok ? (
                      <JsonTree
                        data={draftJson.data}
                        compact={editMode === "split"}
                        highlightPath={syncJson ? linkedPath : undefined}
                        onSelectPath={syncJson ? handlePreviewSelect : undefined}
                      />
                    ) : (
                      <div className="fs-json-error" role="alert">
                        <strong>JSON syntax error</strong>
                        <p>{draftJson?.error}</p>
                      </div>
                    )
                  ) : draft.trim() ? (
                    <div className="md-doc">{renderMarkdown(draft)}</div>
                  ) : (
                    <p className="muted fs-preview-empty">Preview appears here as you type…</p>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              {kind === "json" && parsedSource !== null && (
                viewMode === "raw"
                  ? <LineNumberedCode text={rawPrettyJson} highlightJson />
                  : <JsonTree data={parsedSource} highlightPath={linkedPath} />
              )}
              {kind === "markdown" && (
                viewMode === "raw"
                  ? <LineNumberedCode text={sourceText} />
                  : <div className="md-doc">{renderMarkdown(sourceText)}</div>
              )}
              {kind === "text" && <LineNumberedCode text={sourceText} />}
              {kind === "empty" && (
                <div className="fs-empty-state">
                  <p className="muted">Nothing to show.</p>
                  {editable && (
                    <button type="button" className="mini" onClick={startEdit}>
                      Start writing
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <footer className="fs-foot">
          <div className="fs-foot-left tabular">
            <span>{stats.lines} {stats.lines === 1 ? "line" : "lines"}</span>
            <span className="fs-foot-sep" aria-hidden="true">·</span>
            <span>{stats.extra}</span>
            <span className="fs-foot-sep" aria-hidden="true">·</span>
            <span>{formatBytes(stats.chars)}</span>
          </div>
          <div className="fs-foot-right">
            {editing && draftKind === "json" && (
              <span className={`fs-validity ${draftJson?.ok ? "is-valid" : "is-invalid"}`}>
                {draftJson?.ok ? "Valid JSON" : draftJson?.error}
              </span>
            )}
            {editing && (
              <span className="fs-shortcut-hint">Ctrl/⌘+S save · Tab indent · Esc cancel</span>
            )}
            {!editing && (
              <span className="fs-shortcut-hint">Esc close</span>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
