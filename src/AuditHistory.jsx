import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { listAuditEntries } from "./api.js";
import {
  diffSnapshots,
  inlineTokenDiff,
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

const DIFF_CONTEXT_LINES = 3;

function numberInlineHunks(hunks) {
  let leftLine = 1;
  let rightLine = 1;
  return hunks.map((hunk) => {
    if (hunk.type === "-") {
      return { ...hunk, leftLine: leftLine++, rightLine: null };
    }
    if (hunk.type === "+") {
      return { ...hunk, leftLine: null, rightLine: rightLine++ };
    }
    return { ...hunk, leftLine: leftLine++, rightLine: rightLine++ };
  });
}

function attachInlineTokens(numberedHunks) {
  const result = numberedHunks.map((entry) => ({ ...entry, segments: null }));
  let idx = 0;
  while (idx < result.length) {
    if (result[idx].type === " ") {
      idx += 1;
      continue;
    }
    const dels = [];
    const adds = [];
    while (idx < result.length && result[idx].type !== " ") {
      if (result[idx].type === "-") dels.push(idx);
      else adds.push(idx);
      idx += 1;
    }
    const pairCount = Math.min(dels.length, adds.length);
    for (let k = 0; k < pairCount; k += 1) {
      const tokens = inlineTokenDiff(result[dels[k]].text, result[adds[k]].text);
      if (tokens) {
        result[dels[k]].segments = tokens.left;
        result[adds[k]].segments = tokens.right;
      }
    }
  }
  return result;
}

function foldItems(items, isChanged, context = DIFF_CONTEXT_LINES) {
  const keep = new Array(items.length).fill(false);
  for (let i = 0; i < items.length; i += 1) {
    if (!isChanged(items[i])) continue;
    const from = Math.max(0, i - context);
    const to = Math.min(items.length - 1, i + context);
    for (let j = from; j <= to; j += 1) keep[j] = true;
  }
  const out = [];
  let hiddenCount = 0;
  let i = 0;
  while (i < items.length) {
    if (keep[i]) {
      out.push({ kind: "item", item: items[i], index: i });
      i += 1;
      continue;
    }
    let j = i;
    while (j < items.length && !keep[j]) j += 1;
    const run = j - i;
    if (run >= 3) {
      out.push({ kind: "fold", count: run, key: `fold-${i}` });
      hiddenCount += run;
    } else {
      for (let k = i; k < j; k += 1) {
        out.push({ kind: "item", item: items[k], index: k });
      }
    }
    i = j;
  }
  return { entries: out, hiddenCount };
}

function renderTokenSegments(segments, fallbackText, kind) {
  if (!segments) {
    return fallbackText === "" ? " " : fallbackText;
  }
  const cls = kind === "del" ? "diff-tok-del" : "diff-tok-add";
  return segments.map((seg, idx) =>
    seg.changed ? (
      <mark key={idx} className={cls}>
        {seg.text === "" ? " " : seg.text}
      </mark>
    ) : (
      <span key={idx}>{seg.text}</span>
    ),
  );
}

export function LongTextDiff({
  before,
  after,
  viewMode,
  beforeLabel = "Before",
  afterLabel = "After",
  toolbar = false,
  fullBleed = false,
}) {
  const { hunks, truncated } = useMemo(
    () => lineDiff(before ?? "", after ?? ""),
    [before, after],
  );
  const stats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const hunk of hunks) {
      if (hunk.type === "+") added += 1;
      else if (hunk.type === "-") removed += 1;
    }
    return { added, removed };
  }, [hunks]);

  const inlineLines = useMemo(
    () => attachInlineTokens(numberInlineHunks(hunks)),
    [hunks],
  );
  const splitRows = useMemo(() => pairLineDiffHunks(hunks), [hunks]);

  const { indexes: hunkBlocks, count: blockCount } = useMemo(
    () => changeBlockIndexes(hunks.map((hunk) => hunk.type !== " ")),
    [hunks],
  );
  const { indexes: rowBlocks } = useMemo(
    () => changeBlockIndexes(splitRows.map((row) => row.type === "change")),
    [splitRows],
  );

  const [activeBlock, setActiveBlock] = useState(0);
  const [changesOnly, setChangesOnly] = useState(false);
  const blockRefs = useRef(new Map());
  // Derived, not reset by effect: a new comparison clamps a stale index instead of cascading a render.
  const safeActive = blockCount === 0 ? 0 : Math.min(activeBlock, blockCount - 1);

  const goToBlock = (index) => {
    if (blockCount === 0) return;
    const next = ((index % blockCount) + blockCount) % blockCount;
    setActiveBlock(next);
    const target = blockRefs.current.get(next);
    if (target) target.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  const blockRef = (block) => (element) => {
    if (element) blockRefs.current.set(block, element);
    else blockRefs.current.delete(block);
  };

  const splitFolded = useMemo(
    () => foldItems(splitRows, (row) => row.type === "change"),
    [splitRows],
  );
  const inlineFolded = useMemo(
    () => foldItems(inlineLines, (hunk) => hunk.type !== " "),
    [inlineLines],
  );
  const foldableCount =
    viewMode === "side-by-side" ? splitFolded.hiddenCount : inlineFolded.hiddenCount;
  const effectiveChangesOnly = changesOnly && foldableCount > 0 && blockCount > 0;

  const navLabel =
    blockCount === 0
      ? "No differences"
      : blockCount === 1
        ? "1 difference"
        : `${blockCount} differences`;

  const nav = toolbar ? (
    <div className="diff-nav">
      <div className="diff-nav-left">
        <span className="diff-nav-count">{navLabel}</span>
        {(stats.added > 0 || stats.removed > 0) && (
          <span className="diff-stats tabular" aria-label={`${stats.added} additions, ${stats.removed} deletions`}>
            {stats.added > 0 && <span className="diff-stat-add">+{stats.added}</span>}
            {stats.removed > 0 && <span className="diff-stat-del">−{stats.removed}</span>}
          </span>
        )}
      </div>
      <div className="diff-nav-right">
        {blockCount > 0 && foldableCount > 0 && (
          <button
            type="button"
            className={`mini diff-fold-toggle${effectiveChangesOnly ? " is-active" : ""}`}
            aria-pressed={effectiveChangesOnly}
            onClick={() => setChangesOnly((prev) => !prev)}
          >
            {effectiveChangesOnly ? "Show all lines" : "Changes only"}
          </button>
        )}
        {blockCount > 0 && (
          <div className="diff-stepper" role="group" aria-label="Navigate differences">
            <button
              type="button"
              className="mini diff-step-btn"
              disabled={blockCount < 2}
              onClick={() => goToBlock(safeActive - 1)}
              title="Previous difference"
            >
              ‹ Prev
            </button>
            <span className="diff-step-pos tabular">
              {safeActive + 1} / {blockCount}
            </span>
            <button
              type="button"
              className="mini diff-step-btn"
              disabled={blockCount < 2}
              onClick={() => goToBlock(safeActive + 1)}
              title="Next difference"
            >
              Next ›
            </button>
          </div>
        )}
      </div>
    </div>
  ) : null;

  if (viewMode === "side-by-side") {
    const displayEntries = effectiveChangesOnly
      ? splitFolded.entries
      : splitRows.map((item, index) => ({ kind: "item", item, index }));
    return (
      <div className={`diff-viewer${fullBleed ? " is-full-bleed" : ""}`}>
        {nav}
        {toolbar && (
          <div className="diff-split-cols" aria-hidden="true">
            <div className="diff-split-col">
              <span className="diff-col-dot is-del" />
              <span>{beforeLabel}</span>
            </div>
            <div className="diff-split-col">
              <span className="diff-col-dot is-add" />
              <span>{afterLabel}</span>
            </div>
          </div>
        )}
        <div className={`audit-split-hunks${fullBleed ? " is-full-bleed" : ""}`}>
          {truncated && (
            <p className="muted audit-truncated-note">
              Long text truncated for diffing; showing the first part.
            </p>
          )}
          <div className="audit-split-hunk-grid" role="table" aria-label="Side-by-side text comparison">
            {displayEntries.map((entry) => {
              if (entry.kind === "fold") {
                return (
                  <button
                    key={entry.key}
                    type="button"
                    className="diff-fold-row"
                    onClick={() => setChangesOnly(false)}
                    title="Expand all unchanged lines"
                  >
                    <span className="diff-fold-label tabular">
                      ⋯ {entry.count} unchanged {entry.count === 1 ? "line" : "lines"} — click to expand
                    </span>
                  </button>
                );
              }
              const row = entry.item;
              const index = entry.index;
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
              const tokens =
                leftState === "del" && rightState === "add"
                  ? inlineTokenDiff(row.leftText, row.rightText)
                  : null;
              const block = rowBlocks[index];
              const isFirstOfBlock = block !== -1 && (index === 0 || rowBlocks[index - 1] !== block);
              const isLastOfBlock =
                block !== -1 && (index === splitRows.length - 1 || rowBlocks[index + 1] !== block);
              const current = toolbar && block !== -1 && block === safeActive;
              const rowClass = [
                "audit-split-hunk-row",
                current ? "is-current-diff" : "",
                current && isFirstOfBlock ? "is-diff-start" : "",
                current && isLastOfBlock ? "is-diff-end" : "",
              ]
                .filter(Boolean)
                .join(" ");
              return (
                <div
                  key={index}
                  ref={toolbar && isFirstOfBlock ? blockRef(block) : undefined}
                  className={rowClass}
                  role="row"
                >
                  <div
                    className={`audit-split-hunk-cell audit-split-hunk-${leftState}`}
                    role="cell"
                    aria-label={`${beforeLabel} line ${row.leftLine ?? "empty"}`}
                  >
                    <span className="audit-line-num tabular" aria-hidden="true">
                      {row.leftLine ?? ""}
                    </span>
                    <span className="diff-gutter-sign" aria-hidden="true">
                      {leftState === "del" ? "−" : ""}
                    </span>
                    <span className="audit-line-code">
                      {leftState === "del" ? (
                        <del>{renderTokenSegments(tokens?.left, row.leftText, "del")}</del>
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
                    <span className="diff-gutter-sign" aria-hidden="true">
                      {rightState === "add" ? "+" : ""}
                    </span>
                    <span className="audit-line-code">
                      {rightState === "add" ? (
                        <ins>{renderTokenSegments(tokens?.right, row.rightText, "add")}</ins>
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
      </div>
    );
  }

  const displayInline = effectiveChangesOnly
    ? inlineFolded.entries
    : inlineLines.map((item, index) => ({ kind: "item", item, index }));

  return (
    <div className={`diff-viewer${fullBleed ? " is-full-bleed" : ""}`}>
      {nav}
      <div className={`audit-hunks${fullBleed ? " is-full-bleed" : ""}`}>
        {truncated && (
          <p className="muted audit-truncated-note">
            Long text truncated for diffing; showing the first part.
          </p>
        )}
        <div className="audit-hunk-grid">
          {displayInline.map((entry) => {
            if (entry.kind === "fold") {
              return (
                <button
                  key={entry.key}
                  type="button"
                  className="diff-fold-row"
                  onClick={() => setChangesOnly(false)}
                  title="Expand all unchanged lines"
                >
                  <span className="diff-fold-label tabular">
                    ⋯ {entry.count} unchanged {entry.count === 1 ? "line" : "lines"} — click to expand
                  </span>
                </button>
              );
            }
            const hunk = entry.item;
            const index = entry.index;
            const state = hunk.type === "-" ? "del" : hunk.type === "+" ? "add" : "same";
            const block = hunkBlocks[index];
            const isFirstOfBlock = block !== -1 && (index === 0 || hunkBlocks[index - 1] !== block);
            const isLastOfBlock =
              block !== -1 && (index === hunks.length - 1 || hunkBlocks[index + 1] !== block);
            const current = toolbar && block !== -1 && block === safeActive;
            const rowClass = [
              "audit-hunk",
              `audit-hunk-${state}`,
              current ? "is-current-diff" : "",
              current && isFirstOfBlock ? "is-diff-start" : "",
              current && isLastOfBlock ? "is-diff-end" : "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <div
                key={`${hunk.type}-${index}`}
                ref={toolbar && isFirstOfBlock ? blockRef(block) : undefined}
                className={rowClass}
              >
                <span className="audit-line-num tabular" aria-hidden="true">
                  {hunk.leftLine ?? ""}
                </span>
                <span className="audit-line-num tabular" aria-hidden="true">
                  {hunk.rightLine ?? ""}
                </span>
                <span className="diff-gutter-sign" aria-hidden="true">
                  {hunk.type === "-" ? "−" : hunk.type === "+" ? "+" : ""}
                </span>
                <span className="audit-line-code">
                  {state === "del" ? (
                    <del>{renderTokenSegments(hunk.segments, hunk.text, "del")}</del>
                  ) : state === "add" ? (
                    <ins>{renderTokenSegments(hunk.segments, hunk.text, "add")}</ins>
                  ) : (
                    <span>{hunk.text === "" ? " " : hunk.text}</span>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      </div>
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
        <span className="audit-field-status">{field.status}</span>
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
            <del className="audit-change-chip is-del">
              <FieldValue value={field.before} />
            </del>
            <span className="audit-change-arrow" aria-hidden="true">→</span>
            <ins className="audit-change-chip is-add">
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

