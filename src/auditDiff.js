/**
 * Field- and line-level diffing for audit snapshots. Snapshots are DB rows
 * serialized as JSON, so keys arrive in snake_case while live "compare with
 * current" values use the client's camelCase DTOs — keys are normalized
 * before comparing, and surrogate `id` keys are dropped (they churn on
 * every delete+insert replace cycle and carry no meaning).
 */

const TRUNCATED_SUFFIX = "[…truncated]";
const LONG_TEXT_LENGTH = 120;
const MAX_DIFF_LINES = 400;

export function isTruncated(value) {
  return typeof value === "string" && value.endsWith(TRUNCATED_SUFFIX);
}

export function isLongText(value) {
  return typeof value === "string" && (value.includes("\n") || value.length > LONG_TEXT_LENGTH);
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Parse a stored old/new blob; missing/blank becomes undefined. */
export function parseSnapshot(value) {
  if (value == null) return undefined;
  if (typeof value !== "string") return value;
  if (!value.trim()) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return { __raw: value };
  }
}

function toSnakeKey(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

/** Normalize one snapshot for comparison: snake_case keys, no surrogate ids. */
export function normalizeSnapshot(value) {
  if (Array.isArray(value)) return value.map(normalizeSnapshot);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "id") continue;
      out[toSnakeKey(key)] = normalizeSnapshot(entry);
    }
    return out;
  }
  return value;
}

function sameValue(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) => sameValue(a[key], b[key]));
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameValue(item, b[index]));
  }
  return false;
}

/**
 * Diff two normalized snapshots. Returns one of:
 * { kind: "fields", fields: [{ key, status, before, after }] } where
 * status is added|removed|changed|unchanged,
 * { kind: "list", rows: [{ index, status, fields }] } for arrays, compared
 * positionally (priority order is the meaningful order for mappings),
 * { kind: "text", before, after, hunks } for scalars and mismatched shapes.
 */
export function diffSnapshots(before, after) {
  const a = normalizeSnapshot(before);
  const b = normalizeSnapshot(after);
  if (Array.isArray(a) || Array.isArray(b)) {
    return diffLists(Array.isArray(a) ? a : [], Array.isArray(b) ? b : []);
  }
  if (isPlainObject(a) || isPlainObject(b)) {
    return {
      kind: "fields",
      fields: diffFields(isPlainObject(a) ? a : {}, isPlainObject(b) ? b : {}),
    };
  }
  return { kind: "text", before: a ?? null, after: b ?? null, hunks: lineDiff(String(a ?? ""), String(b ?? "")) };
}

function diffFields(before, after) {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return keys.map((key) => {
    const hasBefore = Object.prototype.hasOwnProperty.call(before, key);
    const hasAfter = Object.prototype.hasOwnProperty.call(after, key);
    const beforeValue = hasBefore ? before[key] : undefined;
    const afterValue = hasAfter ? after[key] : undefined;
    let status = "unchanged";
    if (!hasBefore) status = "added";
    else if (!hasAfter) status = "removed";
    else if (!sameValue(beforeValue, afterValue)) status = "changed";
    return { key, status, before: beforeValue, after: afterValue };
  });
}

function diffLists(before, after) {
  const rows = [];
  const count = Math.max(before.length, after.length);
  for (let index = 0; index < count; index += 1) {
    const hasBefore = index < before.length;
    const hasAfter = index < after.length;
    if (!hasBefore) {
      rows.push({ index, status: "added", fields: addedFields(after[index]) });
    } else if (!hasAfter) {
      rows.push({ index, status: "removed", fields: removedFields(before[index]) });
    } else if (sameValue(before[index], after[index])) {
      rows.push({ index, status: "unchanged", fields: [] });
    } else {
      const fields = isPlainObject(before[index]) || isPlainObject(after[index])
        ? diffFields(
            isPlainObject(before[index]) ? before[index] : {},
            isPlainObject(after[index]) ? after[index] : {},
          )
        : [{ key: `#${index}`, status: "changed", before: before[index], after: after[index] }];
      rows.push({ index, status: "changed", fields });
    }
  }
  return { kind: "list", rows };
}

function addedFields(value) {
  if (!isPlainObject(value)) return [{ key: "value", status: "added", before: undefined, after: value }];
  return Object.entries(value).map(([key, after]) => ({ key, status: "added", before: undefined, after }));
}

function removedFields(value) {
  if (!isPlainObject(value)) return [{ key: "value", status: "removed", before: value, after: undefined }];
  return Object.entries(value).map(([key, before]) => ({ key, status: "removed", before, after: undefined }));
}

/**
 * Unified per-line diff via LCS. Capped at MAX_DIFF_LINES per side; beyond
 * that the tails are cut and `truncated` is set so the UI can say so.
 */
export function lineDiff(beforeText, afterText) {
  let beforeLines = String(beforeText ?? "").split("\n");
  let afterLines = String(afterText ?? "").split("\n");
  let truncated = false;
  if (beforeLines.length > MAX_DIFF_LINES || afterLines.length > MAX_DIFF_LINES) {
    beforeLines = beforeLines.slice(0, MAX_DIFF_LINES);
    afterLines = afterLines.slice(0, MAX_DIFF_LINES);
    truncated = true;
  }
  const n = beforeLines.length;
  const m = afterLines.length;
  const widths = new Uint32Array((n + 1) * (m + 1));
  const at = (i, j) => widths[i * (m + 1) + j];
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      widths[i * (m + 1) + j] = beforeLines[i] === afterLines[j]
        ? at(i + 1, j + 1) + 1
        : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const hunks = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (beforeLines[i] === afterLines[j]) {
      hunks.push({ type: " ", text: beforeLines[i] });
      i += 1;
      j += 1;
    } else if (at(i + 1, j) >= at(i, j + 1)) {
      hunks.push({ type: "-", text: beforeLines[i] });
      i += 1;
    } else {
      hunks.push({ type: "+", text: afterLines[j] });
      j += 1;
    }
  }
  while (i < n) {
    hunks.push({ type: "-", text: beforeLines[i] });
    i += 1;
  }
  while (j < m) {
    hunks.push({ type: "+", text: afterLines[j] });
    j += 1;
  }
  return { hunks, truncated };
}

/**
 * Pair unified line-diff hunks into aligned left/right rows for side-by-side
 * rendering. Consecutive changed lines between unchanged anchors are paired
 * row-by-row so replacements sit directly opposite each other.
 */
export function pairLineDiffHunks(hunks) {
  const rows = [];
  let leftLine = 1;
  let rightLine = 1;
  let idx = 0;

  while (idx < hunks.length) {
    const hunk = hunks[idx];
    if (hunk.type === " ") {
      rows.push({
        type: "same",
        leftLine,
        rightLine,
        leftText: hunk.text,
        rightText: hunk.text,
      });
      leftLine += 1;
      rightLine += 1;
      idx += 1;
      continue;
    }

    const dels = [];
    const adds = [];
    while (idx < hunks.length && (hunks[idx].type === "-" || hunks[idx].type === "+")) {
      if (hunks[idx].type === "-") dels.push(hunks[idx].text);
      else adds.push(hunks[idx].text);
      idx += 1;
    }

    const span = Math.max(dels.length, adds.length);
    for (let k = 0; k < span; k += 1) {
      const hasLeft = k < dels.length;
      const hasRight = k < adds.length;
      rows.push({
        type: "change",
        leftLine: hasLeft ? leftLine++ : null,
        rightLine: hasRight ? rightLine++ : null,
        leftText: hasLeft ? dels[k] : null,
        rightText: hasRight ? adds[k] : null,
      });
    }
  }

  return rows;
}

