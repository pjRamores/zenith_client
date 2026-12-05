import { useCallback, useEffect, useState } from "react";

import { listAuditEntries } from "./api.js";
import {
  diffSnapshots,
  isLongText,
  isTruncated,
  lineDiff,
  parseSnapshot,
} from "./auditDiff.js";

const PAGE_SIZE = 20;

/** Statuses where the backend simply has no audit endpoint. */
function isMissingApi(error) {
  return [404, 405, 501, 503].includes(error?.status);
}

function formatWhen(value) {
  if (!value) return "unknown time";
  const date = new Date(`${value}`.includes("T") ? value : `${value}Z`);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function actionLabel(action) {
  if (action === "INSERT") return "created";
  if (action === "UPDATE") return "updated";
  if (action === "DELETE") return "deleted";
  return (action || "changed").toLowerCase();
}

function FieldValue({ value }) {
  if (typeof value === "string") return <span className="audit-value">{value}</span>;
  if (value === undefined || value === null) return <span className="audit-missing">—</span>;
  return <code className="audit-value">{JSON.stringify(value)}</code>;
}

function LongTextDiff({ before, after }) {
  const { hunks, truncated } = lineDiff(before ?? "", after ?? "");
  return (
    <div className="audit-hunks">
      {truncated && (
        <p className="muted">Long text truncated for diffing; showing the first part.</p>
      )}
      {hunks.map((hunk, index) => (
        <div key={`${hunk.type}-${index}`} className={`audit-hunk audit-hunk-${hunk.type.trim() || "same"}`}>
          {hunk.type === "-" ? (
            <del>{hunk.text === "" ? " " : hunk.text}</del>
          ) : hunk.type === "+" ? (
            <ins>{hunk.text === "" ? " " : hunk.text}</ins>
          ) : (
            <span>{hunk.text === "" ? " " : hunk.text}</span>
          )}
        </div>
      ))}
    </div>
  );
}

function FieldRow({ field, showUnchanged }) {
  const [beforeTruncated, afterTruncated] = [isTruncated(field.before), isTruncated(field.after)];
  if (field.status === "unchanged" && !showUnchanged) return null;
  return (
    <div className={`audit-field audit-field-${field.status}`}>
      <div className="audit-field-head">
        <code>{field.key}</code>
        <span className="muted">{field.status}</span>
        {(beforeTruncated || afterTruncated) && <span className="muted">(truncated)</span>}
      </div>
      {field.status === "added" && (
        <div className="audit-field-body">
          <ins>
            <FieldValue value={field.after} />
          </ins>
        </div>
      )}
      {field.status === "removed" && (
        <div className="audit-field-body">
          <del>
            <FieldValue value={field.before} />
          </del>
        </div>
      )}
      {field.status === "changed" &&
        (isLongText(field.before) || isLongText(field.after) ? (
          <LongTextDiff before={field.before} after={field.after} />
        ) : (
          <div className="audit-field-body audit-change">
            <del>
              <FieldValue value={field.before} />
            </del>
            <span aria-hidden="true">→</span>
            <ins>
              <FieldValue value={field.after} />
            </ins>
          </div>
        ))}
      {field.status === "unchanged" && (
        <div className="audit-field-body muted">
          <FieldValue value={field.after} />
        </div>
      )}
    </div>
  );
}

function ListRowDiff({ row }) {
  if (row.status !== "changed") {
    return (
      <div className={`audit-field audit-field-${row.status}`}>
        <div className="audit-field-head">
          <code>#{row.index + 1}</code>
          <span className="muted">{row.status}</span>
        </div>
        {row.fields.map((field) => (
          <FieldRow key={field.key} field={field} showUnchanged />
        ))}
      </div>
    );
  }
  return (
    <div className="audit-field audit-field-changed">
      <div className="audit-field-head">
        <code>#{row.index + 1}</code>
        <span className="muted">changed</span>
      </div>
      {row.fields.map((field) => (
        <FieldRow key={field.key} field={field} showUnchanged={false} />
      ))}
    </div>
  );
}

function EntryDiff({ entry, compareWith }) {
  const oldValue = parseSnapshot(entry?.old_values ?? entry?.oldValues);
  const newValue = parseSnapshot(entry?.new_values ?? entry?.newValues);
  const after = compareWith !== undefined ? compareWith : newValue;
  const [showUnchanged, setShowUnchanged] = useState(false);
  if (oldValue === undefined && after === undefined) {
    return <p className="muted">No values recorded for this change.</p>;
  }
  const diff = diffSnapshots(oldValue, after);
  const unchangedCount = diff.kind === "fields"
    ? diff.fields.filter((field) => field.status === "unchanged").length
    : 0;
  return (
    <div>
      {compareWith !== undefined && (
        <p className="muted">Comparing against current values instead of this change&apos;s recorded result.</p>
      )}
      {diff.kind === "text" && (isLongText(diff.before) || isLongText(diff.after) ? (
        <LongTextDiff before={diff.before} after={diff.after} />
      ) : (
        <div className="audit-field audit-field-changed">
          <div className="audit-field-body audit-change">
            <del>
              <FieldValue value={diff.before} />
            </del>
            <span aria-hidden="true">→</span>
            <ins>
              <FieldValue value={diff.after} />
            </ins>
          </div>
        </div>
      ))}
      {diff.kind === "fields" && (
        <>
          {unchangedCount > 0 && (
            <label className="check-row">
              <input
                type="checkbox"
                checked={showUnchanged}
                onChange={(event) => setShowUnchanged(event.target.checked)}
              />
              Show unchanged ({unchangedCount})
            </label>
          )}
          {diff.fields.map((field) => (
            <FieldRow key={field.key} field={field} showUnchanged={showUnchanged} />
          ))}
        </>
      )}
      {diff.kind === "list" && (
        <>
          <p className="muted">
            {diff.rows.length} {diff.rows.length === 1 ? "row" : "rows"} compared in listed order.
          </p>
          {diff.rows.map((row) => (
            <ListRowDiff key={row.index} row={row} />
          ))}
        </>
      )}
    </div>
  );
}

function GroupTimeline({ apiBase, group, current }) {
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const [compareCurrent, setCompareCurrent] = useState(false);

  const load = useCallback(async (offset, append) => {
    if (append) {
      setLoadingMore(true);
    } else {
      setLoading(true);
    }
    setError("");
    try {
      const rows = await listAuditEntries(apiBase, {
        table: group.table,
        rowId: group.rowId,
        limit: PAGE_SIZE,
        offset,
      });
      const list = Array.isArray(rows) ? rows : [];
      setEntries((prev) => (append ? [...prev, ...list] : list));
      setHasMore(list.length === PAGE_SIZE);
      if (!append && list.length > 0) {
        setSelectedId((current) => current ?? list[0].id);
      }
    } catch (err) {
      if (isMissingApi(err)) {
        setUnavailable(true);
      } else {
        setError(err?.message || "Could not load history.");
      }
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, [apiBase, group.table, group.rowId]);

  // GroupTimeline is keyed by group, so this runs once per group mount.
  useEffect(() => {
    load(0, false);
  }, [load]);

  if (loading) return <p className="muted">Loading history…</p>;
  if (unavailable) {
    return (
      <p className="muted">
        Audit history is not available on this backend (the audit endpoint is missing).
      </p>
    );
  }
  if (error) return <p className="error">{error}</p>;
  if (entries.length === 0) return <p className="muted">No recorded changes yet.</p>;

  const selected = entries.find((entry) => entry.id === selectedId) ?? entries[0];
  const canCompare = current !== undefined && current !== null && selected?.action !== "DELETE";

  return (
    <div className="audit-group">
      <h4>{group.label}</h4>
      <ul className="audit-timeline">
        {entries.map((entry) => (
          <li key={entry.id}>
            <button
              type="button"
              className={`audit-entry${entry.id === selected?.id ? " is-active" : ""}`}
              onClick={() => {
                setSelectedId(entry.id);
                setCompareCurrent(false);
              }}
              aria-current={entry.id === selected?.id || undefined}
            >
              <span className={`audit-action audit-action-${String(entry.action || "").toLowerCase()}`}>
                {actionLabel(entry.action)}
              </span>
              <span className="tabular">{formatWhen(entry.occurred_at ?? entry.occurredAt)}</span>
              {entry.source ? <span className="muted">{entry.source}</span> : null}
            </button>
          </li>
        ))}
      </ul>
      {hasMore && (
        <button
          type="button"
          className="mini"
          disabled={loadingMore}
          onClick={() => void load(entries.length, true)}
        >
          {loadingMore ? "Loading…" : "Load more"}
        </button>
      )}
      {selected && (
        <div className="audit-diff">
          {canCompare && (
            <label className="check-row">
              <input
                type="checkbox"
                checked={compareCurrent}
                onChange={(event) => setCompareCurrent(event.target.checked)}
              />
              Compare with current values
            </label>
          )}
          <EntryDiff entry={selected} compareWith={compareCurrent ? current : undefined} />
        </div>
      )}
    </div>
  );
}

export default function AuditHistoryDrawer({ apiBase, title, subtitle, groups, onClose }) {
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="audit-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="audit-drawer">
        <div className="audit-drawer-head">
          <div>
            <h3>{title}</h3>
            {subtitle ? <p className="audit-drawer-subtitle">{subtitle}</p> : null}
          </div>
          <button type="button" className="mini" onClick={onClose}>
            Close
          </button>
        </div>
        {groups.map((group) => (
          <GroupTimeline
            key={group.key}
            apiBase={apiBase}
            group={group}
            current={group.current}
          />
        ))}
      </div>
    </div>
  );
}
