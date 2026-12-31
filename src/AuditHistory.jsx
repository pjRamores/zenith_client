import { useCallback, useEffect, useRef, useState } from "react";

import { listAuditEntries } from "./api.js";
import {
  diffSnapshots,
  isLongText,
  isTruncated,
  lineDiff,
  pairLineDiffHunks,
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

/**
 * Groups consecutive changed units into navigable difference blocks. Returns the block index per unit
 * (-1 for unchanged) plus the total block count, so inline hunks and side-by-side rows agree.
 */
function changeBlockIndexes(isChanged) {
  const indexes = new Array(isChanged.length).fill(-1);
  let current = -1;
  let count = 0;
  for (let index = 0; index < isChanged.length; index += 1) {
    if (!isChanged[index]) {
      current = -1;
      continue;
    }
    if (current === -1) current = count++;
    indexes[index] = current;
  }
  return { indexes, count };
}

export function LongTextDiff({ before, after, viewMode, afterLabel = "After", toolbar = false }) {
  const { hunks, truncated } = lineDiff(before ?? "", after ?? "");
  const { indexes: hunkBlocks, count: blockCount } = changeBlockIndexes(
    hunks.map((hunk) => hunk.type !== " "),
  );
  const [activeBlock, setActiveBlock] = useState(0);
  const blockRefs = useRef(new Map());
  // Derived, not reset by effect: a new comparison clamps a stale index instead of cascading a render.
  const safeActive = blockCount === 0 ? 0 : Math.min(activeBlock, blockCount - 1);

  const goToBlock = (index) => {
    if (blockCount === 0) return;
    const next = ((index % blockCount) + blockCount) % blockCount;
    setActiveBlock(next);
    const target = blockRefs.current.get(next);
    if (target) target.scrollIntoView({ block: "start" });
  };
  const blockRef = (block) => (element) => {
    if (element) blockRefs.current.set(block, element);
    else blockRefs.current.delete(block);
  };
  const navLabel =
    blockCount === 0 ? "No differences" : blockCount === 1 ? "1 difference" : `${blockCount} differences`;

  if (viewMode === "side-by-side") {
    const rows = pairLineDiffHunks(hunks);
    const { indexes: rowBlocks } = changeBlockIndexes(rows.map((row) => row.type === "change"));
    return (
      <div className="audit-split-hunks">
        {toolbar && (
          <div className="diff-nav">
            <span className="muted">{navLabel}</span>
            {blockCount > 0 && (
              <>
                <button type="button" className="mini" disabled={blockCount < 2} onClick={() => goToBlock(safeActive - 1)}>
                  ‹ Prev
                </button>
                <span className="muted tabular">
                  {safeActive + 1} / {blockCount}
                </span>
                <button type="button" className="mini" disabled={blockCount < 2} onClick={() => goToBlock(safeActive + 1)}>
                  Next ›
                </button>
              </>
            )}
          </div>
        )}
        {truncated && (
          <p className="muted audit-truncated-note">
            Long text truncated for diffing; showing the first part.
          </p>
        )}
        <div className="audit-split-hunk-grid" role="table" aria-label="Side-by-side text comparison">
          {rows.map((row, index) => {
            const leftState =
              row.type === "change"
                ? row.leftText !== null
                  ? "del"
                  : "empty"
                : "same";
            const rightState =
              row.type === "change"
                ? row.rightText !== null
                  ? "add"
                  : "empty"
                : "same";
            const block = rowBlocks[index];
            const firstOfBlock = toolbar && block !== -1 && (index === 0 || rowBlocks[index - 1] !== block);
            const current = toolbar && block !== -1 && block === safeActive;
            return (
              <div
                key={index}
                ref={firstOfBlock ? blockRef(block) : undefined}
                className={`audit-split-hunk-row${current ? " is-current-diff" : ""}`}
                role="row"
              >
                <div
                  className={`audit-split-hunk-cell audit-split-hunk-${leftState}`}
                  role="cell"
                  aria-label={`Before line ${row.leftLine ?? "empty"}`}
                >
                  <span className="audit-line-num tabular" aria-hidden="true">
                    {row.leftLine ?? ""}
                  </span>
                  <span className="audit-line-code">
                    {leftState === "del" ? (
                      <del>{row.leftText === "" ? " " : row.leftText}</del>
                    ) : leftState === "empty" ? (
                      <span className="audit-missing" aria-hidden="true" />
                    ) : (
                      <span>{row.leftText === "" ? " " : row.leftText}</span>
                    )}
                  </span>
                </div>
                <div
                  className={`audit-split-hunk-cell audit-split-hunk-${rightState}`}
                  role="cell"
                  aria-label={`${afterLabel} line ${row.rightLine ?? "empty"}`}
                >
                  <span className="audit-line-num tabular" aria-hidden="true">
                    {row.rightLine ?? ""}
                  </span>
                  <span className="audit-line-code">
                    {rightState === "add" ? (
                      <ins>{row.rightText === "" ? " " : row.rightText}</ins>
                    ) : rightState === "empty" ? (
                      <span className="audit-missing" aria-hidden="true" />
                    ) : (
                      <span>{row.rightText === "" ? " " : row.rightText}</span>
                    )}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="audit-hunks">
      {toolbar && (
        <div className="diff-nav">
          <span className="muted">{navLabel}</span>
          {blockCount > 0 && (
            <>
              <button type="button" className="mini" disabled={blockCount < 2} onClick={() => goToBlock(safeActive - 1)}>
                ‹ Prev
              </button>
              <span className="muted tabular">
                {safeActive + 1} / {blockCount}
              </span>
              <button type="button" className="mini" disabled={blockCount < 2} onClick={() => goToBlock(safeActive + 1)}>
                Next ›
              </button>
            </>
          )}
        </div>
      )}
      {truncated && (
        <p className="muted">Long text truncated for diffing; showing the first part.</p>
      )}
      {hunks.map((hunk, index) => {
        const block = hunkBlocks[index];
        const firstOfBlock = toolbar && block !== -1 && (index === 0 || hunkBlocks[index - 1] !== block);
        const current = toolbar && block !== -1 && block === safeActive;
        return (
          <div
            key={`${hunk.type}-${index}`}
            ref={firstOfBlock ? blockRef(block) : undefined}
            className={`audit-hunk audit-hunk-${hunk.type.trim() || "same"}${current ? " is-current-diff" : ""}`}
          >
            {hunk.type === "-" ? (
              <del>{hunk.text === "" ? " " : hunk.text}</del>
            ) : hunk.type === "+" ? (
              <ins>{hunk.text === "" ? " " : hunk.text}</ins>
            ) : (
              <span>{hunk.text === "" ? " " : hunk.text}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function FieldRow({ field, showUnchanged, viewMode, afterLabel = "After" }) {
  const [beforeTruncated, afterTruncated] = [isTruncated(field.before), isTruncated(field.after)];
  if (field.status === "unchanged" && !showUnchanged) return null;

  const isSideBySide = viewMode === "side-by-side";
  const hasLongAdded = field.status === "added" && isLongText(field.after);
  const hasLongRemoved = field.status === "removed" && isLongText(field.before);
  const hasLongChanged =
    field.status === "changed" && (isLongText(field.before) || isLongText(field.after));

  if (isSideBySide) {
    return (
      <div className={`audit-field audit-field-${field.status}`}>
        <div className="audit-field-head">
          <code>{field.key}</code>
          <span className="audit-field-status">{field.status}</span>
          {(beforeTruncated || afterTruncated) && <span className="muted">(truncated)</span>}
        </div>
        {hasLongChanged || hasLongAdded || hasLongRemoved ? (
          <LongTextDiff
            before={field.status === "added" ? "" : field.before}
            after={field.status === "removed" ? "" : field.after}
            viewMode="side-by-side"
            afterLabel={afterLabel}
          />
        ) : (
          <div className="audit-split-field">
            <div
              className={`audit-split-pane ${
                field.status === "added"
                  ? "is-empty"
                  : field.status === "unchanged"
                    ? "is-same"
                    : "is-del"
              }`}
            >
              <span className="audit-pane-mobile-label">Before</span>
              {field.status === "added" ? (
                <span className="audit-missing">—</span>
              ) : field.status === "unchanged" ? (
                <FieldValue value={field.before} />
              ) : (
                <del>
                  <FieldValue value={field.before} />
                </del>
              )}
            </div>
            <div
              className={`audit-split-pane ${
                field.status === "removed"
                  ? "is-empty"
                  : field.status === "unchanged"
                    ? "is-same"
                    : "is-add"
              }`}
            >
              <span className="audit-pane-mobile-label">{afterLabel}</span>
              {field.status === "removed" ? (
                <span className="audit-missing">—</span>
              ) : field.status === "unchanged" ? (
                <FieldValue value={field.after} />
              ) : (
                <ins>
                  <FieldValue value={field.after} />
                </ins>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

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
          <LongTextDiff before={field.before} after={field.after} viewMode="inline" />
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

function ListRowDiff({ row, viewMode, afterLabel = "After" }) {
  if (row.status !== "changed") {
    return (
      <div className={`audit-field audit-field-${row.status}`}>
        <div className="audit-field-head">
          <code className="tabular">#{row.index + 1}</code>
          <span className="audit-field-status">{row.status}</span>
        </div>
        {row.fields.map((field) => (
          <FieldRow
            key={field.key}
            field={field}
            showUnchanged
            viewMode={viewMode}
            afterLabel={afterLabel}
          />
        ))}
      </div>
    );
  }
  return (
    <div className="audit-field audit-field-changed">
      <div className="audit-field-head">
        <code className="tabular">#{row.index + 1}</code>
        <span className="audit-field-status">changed</span>
      </div>
      {row.fields.map((field) => (
        <FieldRow
          key={field.key}
          field={field}
          showUnchanged={false}
          viewMode={viewMode}
          afterLabel={afterLabel}
        />
      ))}
    </div>
  );
}

function EntryDiff({ entry, compareWith, viewMode = "side-by-side" }) {
  const oldValue = parseSnapshot(entry?.old_values ?? entry?.oldValues);
  const newValue = parseSnapshot(entry?.new_values ?? entry?.newValues);
  const after = compareWith !== undefined ? compareWith : newValue;
  const [showUnchanged, setShowUnchanged] = useState(false);

  if (oldValue === undefined && after === undefined) {
    return <p className="muted">No values recorded for this change.</p>;
  }

  const diff = diffSnapshots(oldValue, after);
  const afterLabel = compareWith !== undefined ? "Current" : "After";
  const isSideBySide = viewMode === "side-by-side";
  const unchangedCount = diff.kind === "fields"
    ? diff.fields.filter((field) => field.status === "unchanged").length
    : 0;
  const visibleFields = diff.kind === "fields"
    ? diff.fields.filter((field) => showUnchanged || field.status !== "unchanged")
    : [];

  return (
    <div className="audit-diff-body">
      {compareWith !== undefined && (
        <p className="muted">Comparing against current values instead of this change&apos;s recorded result.</p>
      )}
      {diff.kind === "text" && (
        <>
          {isSideBySide && (
            <div className="audit-split-header">
              <span>Before</span>
              <span>{afterLabel}</span>
            </div>
          )}
          {isLongText(diff.before) || isLongText(diff.after) ? (
            <LongTextDiff
              before={diff.before}
              after={diff.after}
              viewMode={viewMode}
              afterLabel={afterLabel}
            />
          ) : isSideBySide ? (
            <div className="audit-field audit-field-changed">
              <div className="audit-split-field">
                <div className="audit-split-pane is-del">
                  <span className="audit-pane-mobile-label">Before</span>
                  <del>
                    <FieldValue value={diff.before} />
                  </del>
                </div>
                <div className="audit-split-pane is-add">
                  <span className="audit-pane-mobile-label">{afterLabel}</span>
                  <ins>
                    <FieldValue value={diff.after} />
                  </ins>
                </div>
              </div>
            </div>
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
          )}
        </>
      )}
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
          {isSideBySide && visibleFields.length > 0 && (
            <div className="audit-split-header">
              <span>Before</span>
              <span>{afterLabel}</span>
            </div>
          )}
          {visibleFields.length === 0 ? (
            <p className="muted">No changed fields.</p>
          ) : (
            diff.fields.map((field) => (
              <FieldRow
                key={field.key}
                field={field}
                showUnchanged={showUnchanged}
                viewMode={viewMode}
                afterLabel={afterLabel}
              />
            ))
          )}
        </>
      )}
      {diff.kind === "list" && (
        <>
          <p className="muted">
            {diff.rows.length} {diff.rows.length === 1 ? "row" : "rows"} compared in listed order.
          </p>
          {isSideBySide && diff.rows.length > 0 && (
            <div className="audit-split-header">
              <span>Before</span>
              <span>{afterLabel}</span>
            </div>
          )}
          {diff.rows.map((row) => (
            <ListRowDiff
              key={row.index}
              row={row}
              viewMode={viewMode}
              afterLabel={afterLabel}
            />
          ))}
        </>
      )}
    </div>
  );
}

function GroupTimeline({ apiBase, group, current, viewMode }) {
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
        setSelectedId((currentId) => currentId ?? list[0].id);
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
          <EntryDiff
            entry={selected}
            compareWith={compareCurrent ? current : undefined}
            viewMode={viewMode}
          />
        </div>
      )}
    </div>
  );
}

export default function AuditHistoryDrawer({ apiBase, title, subtitle, groups, onClose }) {
  const [diffViewMode, setDiffViewMode] = useState("side-by-side");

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
      <div className={`audit-drawer${diffViewMode === "side-by-side" ? " is-side-by-side" : ""}`}>
        <div className="audit-drawer-head">
          <div>
            <h3>{title}</h3>
            {subtitle ? <p className="audit-drawer-subtitle">{subtitle}</p> : null}
          </div>
          <div className="audit-drawer-actions">
            <div className="audit-view-toggle" role="group" aria-label="Comparison view">
              <button
                type="button"
                className={`audit-view-btn${diffViewMode === "side-by-side" ? " is-active" : ""}`}
                aria-pressed={diffViewMode === "side-by-side"}
                onClick={() => setDiffViewMode("side-by-side")}
              >
                Side-by-side
              </button>
              <button
                type="button"
                className={`audit-view-btn${diffViewMode === "inline" ? " is-active" : ""}`}
                aria-pressed={diffViewMode === "inline"}
                onClick={() => setDiffViewMode("inline")}
              >
                Inline
              </button>
            </div>
            <button type="button" className="mini" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
        {groups.map((group) => (
          <GroupTimeline
            key={group.key}
            apiBase={apiBase}
            group={group}
            current={group.current}
            viewMode={diffViewMode}
          />
        ))}
      </div>
    </div>
  );
}

