/**
 * Key-path bridge between pretty-printed JSON text and the structural JSON
 * tree. The tree addresses nodes by positional index path ("/0/2"); editors
 * work in source lines. Both directions below tolerate malformed JSON by
 * degrading to null instead of throwing.
 *
 * A key path is an array of string keys and numeric array indices, e.g.
 * ["messages", 0, "role"]. An index path is the positional equivalent used
 * to build tree paths: "/0/2".
 */

function unescapeKey(raw) {
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw;
  }
}

function indentOf(line) {
  const match = /^(\s*)/.exec(line);
  return match ? match[1].length : 0;
}

/**
 * One entry per source line: the key path of the value that starts on that
 * line, or null when the line carries no addressable value. Understands
 * pretty-printed JSON (objects, arrays, nested opens); anything else yields
 * nulls rather than guesses.
 */
export function scanJsonPaths(text) {
  const lines = String(text ?? "").split("\n");
  const paths = new Array(lines.length).fill(null);
  const stack = []; // {indent, key, isArray, nextIndex}
  const keysOf = () => stack.map((frame) => frame.key);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const indent = indentOf(line);
    const trimmed = line.trim();
    if (!trimmed) continue;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    if (/^[}\]]/.test(trimmed)) continue;
    const keyMatch = /^"((?:[^"\\]|\\.)*)"\s*:/.exec(trimmed);
    if (keyMatch) {
      const key = unescapeKey(keyMatch[1]);
      paths[index] = [...keysOf(), key];
      const opener = /[{[]\s*,?\s*$/.exec(trimmed);
      if (opener) {
        stack.push({ indent, key, isArray: opener[0][0] === "[", nextIndex: 0 });
      }
      continue;
    }
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const opener = /^([{[])/.exec(trimmed);
    if (opener && parent && parent.isArray) {
      const element = parent.nextIndex;
      parent.nextIndex += 1;
      paths[index] = [...keysOf(), element];
      stack.push({ indent, key: element, isArray: opener[1] === "[", nextIndex: 0 });
      continue;
    }
    if (parent && parent.isArray && !opener) {
      const element = parent.nextIndex;
      parent.nextIndex += 1;
      paths[index] = [...keysOf(), element];
    }
  }
  return paths;
}

/** Key path of the value under a 0-based source line, or null. */
export function keyPathAtLine(text, line) {
  if (!Number.isInteger(line) || line < 0) return null;
  const paths = scanJsonPaths(text);
  return line < paths.length ? paths[line] : null;
}

function samePath(left, right) {
  if (left == null || right == null || left.length !== right.length) return false;
  return left.every((segment, index) => segment === right[index]);
}

/** First 0-based line whose value matches the key path, or null. */
export function lineForKeyPath(text, keyPath) {
  if (!Array.isArray(keyPath) || keyPath.length === 0) return null;
  const paths = scanJsonPaths(text);
  for (let index = 0; index < paths.length; index += 1) {
    if (samePath(paths[index], keyPath)) return index;
  }
  return null;
}

/** Positional index path for a key path against parsed data, or null. */
export function indexPathForKeyPath(data, keyPath) {
  if (!Array.isArray(keyPath)) return null;
  const indices = [];
  let node = data;
  for (const segment of keyPath) {
    if (Array.isArray(node)) {
      const at = typeof segment === "number" ? segment : Number(segment);
      if (!Number.isInteger(at) || at < 0 || at >= node.length) return null;
      indices.push(at);
      node = node[at];
    } else if (node !== null && typeof node === "object") {
      const keys = Object.keys(node);
      const at = keys.indexOf(String(segment));
      if (at < 0) return null;
      indices.push(at);
      node = node[segment];
    } else {
      return null;
    }
  }
  return indices;
}

/** Key path for a positional index path against parsed data, or null. */
export function keyPathForIndexPath(data, indexPath) {
  if (!Array.isArray(indexPath)) return null;
  const keyPath = [];
  let node = data;
  for (const at of indexPath) {
    if (!Number.isInteger(at) || at < 0) return null;
    if (Array.isArray(node)) {
      if (at >= node.length) return null;
      keyPath.push(at);
      node = node[at];
    } else if (node !== null && typeof node === "object") {
      const keys = Object.keys(node);
      if (at >= keys.length) return null;
      keyPath.push(keys[at]);
      node = node[keys[at]];
    } else {
      return null;
    }
  }
  return keyPath;
}

/** Tree path string for a positional index path ("" for the root). */
export function treePathForIndexPath(indexPath) {
  if (!Array.isArray(indexPath) || indexPath.length === 0) return "";
  return `/${indexPath.join("/")}`;
}

/** Positional index path for a tree path string, or null. */
export function indexPathForTreePath(treePath) {
  if (treePath == null || treePath === "") return [];
  if (typeof treePath !== "string" || !treePath.startsWith("/")) return null;
  const parts = treePath.slice(1).split("/");
  const indices = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    indices.push(Number(part));
  }
  return indices;
}
