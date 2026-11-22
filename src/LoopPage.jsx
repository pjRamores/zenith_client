import { useCallback, useEffect, useRef, useState } from "react";
import {
  addLoopStep,
  createLoop,
  deleteLoop,
  deleteLoopStep,
  listLoopSteps,
  listLoops,
  listManagedAgents,
  updateLoop,
  updateLoopStep,
} from "./api.js";

/** Drag payloads: one carries a step to connect, the other a new agent. */
const STEP_MIME = "application/x-zenith-loop-step";
const AGENT_MIME = "application/x-zenith-loop-agent";
const ORCHESTRATOR = "__orchestrator__";
const LOOP_SELECTION_KEY = "zenith:loop-selection";

const ROLE_LABELS = {
  orchestrator: "Orchestrator",
  agent: "Agent",
  sub_agent: "Sub agent",
};

const SAMPLE_AGENTS = [
  { id: "sample-1", beanName: "PlannerAgent" },
  { id: "sample-2", beanName: "ArchitectAgent" },
  { id: "sample-3", beanName: "ImplementerAgent" },
  { id: "sample-4", beanName: "ReviewerAgent" },
  { id: "sample-5", beanName: "QaVerifierAgent" },
];

const SAMPLE_LOOPS = [
  {
    name: "feature-delivery-loop",
    description:
      "Multi-agent feature loop with planning, implementation, code review, and QA verification.",
    systemPrompt:
      "Coordinate each step cleanly. Route review rejections back to implementation and escalate repeated QA failures.",
    queue: "zenith.feature.tasks",
    deadLetterQueue: "zenith.feature.tasks.dlq",
    maxAttempts: 3,
    drainSettleMs: 3000,
    drainTimeoutMs: 0,
    startTaskConsumer: true,
    active: true,
  },
];

const SAMPLE_STEPS = [
  {
    stepKey: "plan",
    name: "Plan Scope",
    agentName: "PlannerAgent",
    role: "orchestrator",
    stepOrder: 1,
    instruction: "Break down the user specification into concrete implementation tasks.",
    targetFile: "docs/plan.md",
    specFile: "specs/feature.md",
    onSuccessNext: "implement",
    onErrorNext: "",
    drainBefore: false,
    finalStep: false,
    active: true,
  },
  {
    stepKey: "implement",
    name: "Implement Changes",
    agentName: "ImplementerAgent",
    role: "agent",
    stepOrder: 2,
    instruction: "Apply code edits cleanly and keep unit coverage passing.",
    targetFile: "src/feature.ts",
    specFile: "docs/plan.md",
    onSuccessNext: "review",
    onErrorNext: "",
    drainBefore: true,
    finalStep: false,
    active: true,
  },
  {
    stepKey: "review",
    name: "Code Review",
    agentName: "ReviewerAgent",
    role: "sub_agent",
    stepOrder: 3,
    instruction: "Audit diff for correctness, security, and edge cases.",
    targetFile: "",
    specFile: "",
    onSuccessNext: "qa-verify",
    onErrorNext: "implement",
    drainBefore: false,
    finalStep: false,
    active: true,
  },
  {
    stepKey: "qa-verify",
    name: "QA Verification",
    agentName: "QaVerifierAgent",
    role: "agent",
    stepOrder: 4,
    instruction: "Run end-to-end checks and verify acceptance criteria.",
    targetFile: "tests/feature.spec.ts",
    specFile: "specs/feature.md",
    onSuccessNext: "",
    onErrorNext: "implement",
    drainBefore: true,
    finalStep: true,
    active: true,
  },
];

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function errorText(error) {
  return error?.message || "Request failed.";
}

/** True when the backend simply does not expose the loop endpoints. */
function isMissingApi(error) {
  return error?.status === 404 || error?.status === 405 || error?.status === 501;
}

function baseKey(base) {
  return (base || "").trim().replace(/\/$/, "");
}

function readSavedLoop(base) {
  try {
    const saved = JSON.parse(
      window.localStorage.getItem(LOOP_SELECTION_KEY) || "null",
    );
    return saved && saved.base === baseKey(base) && typeof saved.name === "string"
      ? saved.name
      : "";
  } catch {
    return "";
  }
}

function saveSavedLoop(base, name) {
  try {
    window.localStorage.setItem(
      LOOP_SELECTION_KEY,
      JSON.stringify({ base: baseKey(base), name }),
    );
  } catch {
    // Private mode or a full quota: remembering the loop is best-effort.
  }
}

function compareSteps(a, b) {
  const order = (Number(a?.stepOrder) || 0) - (Number(b?.stepOrder) || 0);
  if (order !== 0) return order;
  return String(a?.stepKey || "").localeCompare(String(b?.stepKey || ""));
}

function orderedSteps(steps) {
  return asArray(steps).slice().sort(compareSteps);
}

function roleValue(role) {
  const value = String(role || "agent").toLowerCase();
  return ROLE_LABELS[value] ? value : "agent";
}

/** Parses an optional millisecond field; blank or invalid means "unset". */
function numberOrNull(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function roleLabel(role) {
  return ROLE_LABELS[roleValue(role)];
}

function stepTitle(step) {
  return step?.name || step?.stepKey || step?.agentName || "Step";
}

/** Turns an agent bean name into a readable step name, such as "Ios Swift Ui". */
function stepTitleFor(agentName) {
  const base = String(agentName || "Step")
    .replace(/Agent$/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim();
  return base || String(agentName || "Step");
}

/** A unique step key for an agent, such as "ios-swift-ui" or "ios-swift-ui-2". */
function uniqueStepKey(agentName, steps) {
  const base =
    String(agentName || "")
      .replace(/Agent$/, "")
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "step";
  const used = new Set(asArray(steps).map((step) => step.stepKey));
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

/** True when a drag carries the given payload type. */
function hasType(event, type) {
  return Array.from(event.dataTransfer?.types || []).includes(type);
}

function clamp(value, min, max) {
  return min <= max ? Math.max(min, Math.min(max, value)) : (min + max) / 2;
}

function pointInBox(x, y, box, pad = 0) {
  return (
    x > box.x - pad &&
    x < box.x + box.w + pad &&
    y > box.y - pad &&
    y < box.y + box.h + pad
  );
}

function segmentHitsBox(x1, y1, x2, y2, box, pad = 0) {
  const left = box.x - pad;
  const right = box.x + box.w + pad;
  const top = box.y - pad;
  const bottom = box.y + box.h + pad;
  if (Math.abs(y1 - y2) < 0.05) {
    return (
      y1 > top &&
      y1 < bottom &&
      Math.max(x1, x2) > left &&
      Math.min(x1, x2) < right
    );
  }
  if (Math.abs(x1 - x2) < 0.05) {
    return (
      x1 > left &&
      x1 < right &&
      Math.max(y1, y2) > top &&
      Math.min(y1, y2) < bottom
    );
  }
  const steps = 16;
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    const px = x1 + (x2 - x1) * t;
    const py = y1 + (y2 - y1) * t;
    if (px > left && px < right && py > top && py < bottom) return true;
  }
  return false;
}

function cubicPoint(sx, sy, c1x, c1y, c2x, c2y, tx, ty, t) {
  const u = 1 - t;
  return {
    x:
      u * u * u * sx +
      3 * u * u * t * c1x +
      3 * u * t * t * c2x +
      t * t * t * tx,
    y:
      u * u * u * sy +
      3 * u * u * t * c1y +
      3 * u * t * t * c2y +
      t * t * t * ty,
  };
}

function cubicMidpoint(sx, sy, c1x, c1y, c2x, c2y, tx, ty) {
  return cubicPoint(sx, sy, c1x, c1y, c2x, c2y, tx, ty, 0.5);
}

function getSidePort(box, side, laneOffset = 0) {
  const shift = laneOffset * 20;
  switch (side) {
    case "top":
      return {
        side,
        x: clamp(box.x + box.w / 2 + shift, box.x + 18, box.x + box.w - 18),
        y: box.y,
        nx: 0,
        ny: -1,
      };
    case "right":
      return {
        side,
        x: box.x + box.w,
        y: clamp(box.y + box.h / 2 + shift, box.y + 18, box.y + box.h - 18),
        nx: 1,
        ny: 0,
      };
    case "bottom":
      return {
        side,
        x: clamp(box.x + box.w / 2 + shift, box.x + 18, box.x + box.w - 18),
        y: box.y + box.h,
        nx: 0,
        ny: 1,
      };
    case "left":
    default:
      return {
        side: "left",
        x: box.x,
        y: clamp(box.y + box.h / 2 + shift, box.y + 18, box.y + box.h - 18),
        nx: -1,
        ny: 0,
      };
  }
}

function buildRoundedSvgPath(points, radius = 12) {
  if (!points || points.length < 2) return null;
  const clean = [points[0]];
  for (let i = 1; i < points.length; i += 1) {
    const prev = clean[clean.length - 1];
    const curr = points[i];
    if (Math.hypot(curr.x - prev.x, curr.y - prev.y) < 0.5) continue;
    if (clean.length >= 2) {
      const p0 = clean[clean.length - 2];
      const cross =
        (prev.x - p0.x) * (curr.y - prev.y) - (prev.y - p0.y) * (curr.x - prev.x);
      const dot =
        (prev.x - p0.x) * (curr.x - prev.x) + (prev.y - p0.y) * (curr.y - prev.y);
      if (Math.abs(cross) < 0.5 && dot >= 0) {
        clean[clean.length - 1] = curr;
        continue;
      }
    }
    clean.push(curr);
  }
  if (clean.length < 2) return null;

  let d = `M ${clean[0].x.toFixed(1)} ${clean[0].y.toFixed(1)}`;
  for (let i = 1; i < clean.length - 1; i += 1) {
    const pPrev = clean[i - 1];
    const pCurr = clean[i];
    const pNext = clean[i + 1];
    const len1 = Math.hypot(pCurr.x - pPrev.x, pCurr.y - pPrev.y);
    const len2 = Math.hypot(pNext.x - pCurr.x, pNext.y - pCurr.y);
    const r = Math.min(radius, len1 * 0.45, len2 * 0.45);
    if (r < 1) {
      d += ` L ${pCurr.x.toFixed(1)} ${pCurr.y.toFixed(1)}`;
      continue;
    }
    const ax = pCurr.x - ((pCurr.x - pPrev.x) / len1) * r;
    const ay = pCurr.y - ((pCurr.y - pPrev.y) / len1) * r;
    const bx = pCurr.x + ((pNext.x - pCurr.x) / len2) * r;
    const by = pCurr.y + ((pNext.y - pCurr.y) / len2) * r;
    d += ` L ${ax.toFixed(1)} ${ay.toFixed(1)} Q ${pCurr.x.toFixed(1)} ${pCurr.y.toFixed(1)}, ${bx.toFixed(1)} ${by.toFixed(1)}`;
  }
  const last = clean[clean.length - 1];
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;

  // Place midpoint chip on the longest interior segment (or longest overall) so it stays clear of cards.
  let bestLen = -1;
  let midX = (clean[0].x + last.x) / 2;
  let midY = (clean[0].y + last.y) / 2;
  let maxX = clean[0].x;
  let maxY = clean[0].y;
  for (let i = 0; i < clean.length; i += 1) {
    maxX = Math.max(maxX, clean[i].x);
    maxY = Math.max(maxY, clean[i].y);
    if (i < clean.length - 1) {
      const a = clean[i];
      const b = clean[i + 1];
      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      const interiorWeight = i > 0 && i < clean.length - 2 ? 1.25 : 1;
      if (segLen * interiorWeight > bestLen) {
        bestLen = segLen * interiorWeight;
        midX = (a.x + b.x) / 2;
        midY = (a.y + b.y) / 2;
      }
    }
  }

  return { d, midX, midY, maxX: maxX + 18, maxY: maxY + 18 };
}

function addCorridorMidpoints(intervals, coords) {
  const sorted = intervals.slice().sort((a, b) => a[0] - b[0]);
  let maxEnd = -Infinity;
  for (const [start, end] of sorted) {
    if (maxEnd > -Infinity && start > maxEnd + 2) {
      coords.push((maxEnd + start) / 2);
    }
    maxEnd = Math.max(maxEnd, end);
  }
}

function findOrthogonalShortestPath(
  from,
  to,
  obstacles,
  laneOffset,
  pad,
) {
  const otherObstacles = obstacles.filter((obs) => obs !== from && obs !== to);
  const sides = ["top", "right", "bottom", "left"];
  const stubDist = 14 + Math.abs(laneOffset) * 6;
  const laneShift = laneOffset * 6;

  const starts = [];
  const goals = [];
  for (const side of sides) {
    const fp = getSidePort(from, side, laneOffset);
    const fs = {
      x: Math.round((fp.x + fp.nx * stubDist) * 2) / 2,
      y: Math.round((fp.y + fp.ny * stubDist) * 2) / 2,
      port: fp,
      dirX: fp.nx,
      dirY: fp.ny,
    };
    if (!otherObstacles.some((obs) => pointInBox(fs.x, fs.y, obs, Math.max(2, pad - 2)))) {
      starts.push(fs);
    }

    const tp = getSidePort(to, side, laneOffset);
    const ts = {
      x: Math.round((tp.x + tp.nx * stubDist) * 2) / 2,
      y: Math.round((tp.y + tp.ny * stubDist) * 2) / 2,
      port: tp,
      dirX: -tp.nx,
      dirY: -tp.ny,
    };
    if (!otherObstacles.some((obs) => pointInBox(ts.x, ts.y, obs, Math.max(2, pad - 2)))) {
      goals.push(ts);
    }
  }
  if (starts.length === 0 || goals.length === 0) return null;

  let minX = Math.min(from.x, to.x);
  let maxX = Math.max(from.x + from.w, to.x + to.w);
  let minY = Math.min(from.y, to.y);
  let maxY = Math.max(from.y + from.h, to.y + to.h);
  for (const obs of obstacles) {
    minX = Math.min(minX, obs.x);
    maxX = Math.max(maxX, obs.x + obs.w);
    minY = Math.min(minY, obs.y);
    maxY = Math.max(maxY, obs.y + obs.h);
  }

  const corridorPad = pad + 6;
  const rawXs = [
    Math.max(8, minX - 28 + laneShift),
    maxX + 28 + laneShift,
  ];
  const rawYs = [
    Math.max(8, minY - 28 + laneShift),
    maxY + 28 + laneShift,
  ];
  const xIntervals = [];
  const yIntervals = [];

  for (const obs of obstacles) {
    rawXs.push(Math.max(6, obs.x - corridorPad + laneShift));
    rawXs.push(obs.x + obs.w + corridorPad + laneShift);
    rawYs.push(Math.max(6, obs.y - corridorPad + laneShift));
    rawYs.push(obs.y + obs.h + corridorPad + laneShift);
    xIntervals.push([obs.x, obs.x + obs.w]);
    yIntervals.push([obs.y, obs.y + obs.h]);
  }
  addCorridorMidpoints(xIntervals, rawXs);
  addCorridorMidpoints(yIntervals, rawYs);

  for (const s of starts) {
    rawXs.push(s.x);
    rawYs.push(s.y);
  }
  for (const g of goals) {
    rawXs.push(g.x);
    rawYs.push(g.y);
  }

  const dedupeSorted = (arr) => {
    const sorted = arr.slice().sort((a, b) => a - b);
    const out = [];
    for (const v of sorted) {
      if (out.length === 0 || v - out[out.length - 1] > 1.5) out.push(v);
    }
    return out;
  };
  const xs = dedupeSorted(rawXs);
  const ys = dedupeSorted(rawYs);

  const findIndex = (arr, target) => {
    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < arr.length; i += 1) {
      const diff = Math.abs(arr[i] - target);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    }
    return best;
  };

  const blockedAt = (x1, y1, x2, y2) => {
    for (const obs of obstacles) {
      const obsPad = obs === from || obs === to ? 2 : pad;
      if (segmentHitsBox(x1, y1, x2, y2, obs, obsPad)) return true;
    }
    return false;
  };

  const cols = xs.length;
  const rows = ys.length;
  const goalMap = new Map();
  for (const g of goals) {
    const gx = findIndex(xs, g.x);
    const gy = findIndex(ys, g.y);
    const list = goalMap.get(gy * cols + gx) || [];
    list.push(g);
    goalMap.set(gy * cols + gx, list);
  }

  const minGoalDist = (x, y) => {
    let best = Infinity;
    for (const g of goals) {
      const d = Math.abs(x - g.x) + Math.abs(y - g.y);
      if (d < best) best = d;
    }
    return best;
  };

  // State key encodes (iy * cols + ix) * 4 + dirIndex
  const DIRS = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  const dirIndexFor = (dx, dy) =>
    dx > 0 ? 0 : dx < 0 ? 1 : dy > 0 ? 2 : 3;

  const dist = new Map();
  const prev = new Map();
  const open = [];

  for (const s of starts) {
    const sx = findIndex(xs, s.x);
    const sy = findIndex(ys, s.y);
    const dIdx = dirIndexFor(s.dirX, s.dirY);
    const state = (sy * cols + sx) * 4 + dIdx;
    dist.set(state, stubDist);
    prev.set(state, { parent: -1, startPort: s.port });
    open.push({
      state,
      ix: sx,
      iy: sy,
      dIdx,
      g: stubDist,
      f: stubDist + minGoalDist(xs[sx], ys[sy]),
    });
  }

  const closed = new Set();
  while (open.length > 0) {
    let bestIdx = 0;
    for (let i = 1; i < open.length; i += 1) {
      if (open[i].f < open[bestIdx].f) bestIdx = i;
    }
    const current = open.splice(bestIdx, 1)[0];
    if (closed.has(current.state)) continue;
    closed.add(current.state);

    const cellKey = current.iy * cols + current.ix;
    const cellGoals = goalMap.get(cellKey);
    if (cellGoals) {
      let chosenGoal = cellGoals[0];
      let minEndTurn = Infinity;
      for (const g of cellGoals) {
        const gDir = dirIndexFor(g.dirX, g.dirY);
        const turnPenalty = gDir === current.dIdx ? 0 : 12;
        if (turnPenalty < minEndTurn) {
          minEndTurn = turnPenalty;
          chosenGoal = g;
        }
      }
      const pathPts = [];
      let cursor = current.state;
      let startPort = null;
      while (cursor !== -1) {
        const cell = Math.floor(cursor / 4);
        const iy = Math.floor(cell / cols);
        const ix = cell % cols;
        pathPts.unshift({ x: xs[ix], y: ys[iy] });
        const meta = prev.get(cursor);
        if (meta?.startPort) startPort = meta.startPort;
        cursor = meta?.parent ?? -1;
      }
      if (startPort) pathPts.unshift({ x: startPort.x, y: startPort.y });
      pathPts.push({ x: chosenGoal.port.x, y: chosenGoal.port.y });
      return buildRoundedSvgPath(pathPts, 12);
    }

    const cx = xs[current.ix];
    const cy = ys[current.iy];

    for (let nextDir = 0; nextDir < 4; nextDir += 1) {
      const [dx, dy] = DIRS[nextDir];
      const nx = current.ix + dx;
      const ny = current.iy + dy;
      if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
      const tx = xs[nx];
      const ty = ys[ny];
      if (blockedAt(cx, cy, tx, ty)) continue;

      const stepCost = Math.abs(tx - cx) + Math.abs(ty - cy);
      const turnCost = nextDir === current.dIdx ? 0 : 18;
      const nextG = current.g + stepCost + turnCost;
      const nextState = (ny * cols + nx) * 4 + nextDir;
      if (nextG < (dist.get(nextState) ?? Infinity)) {
        dist.set(nextState, nextG);
        prev.set(nextState, { parent: current.state });
        open.push({
          state: nextState,
          ix: nx,
          iy: ny,
          dIdx: nextDir,
          g: nextG,
          f: nextG + minGoalDist(tx, ty),
        });
      }
    }
  }
  return null;
}

/**
 * Computes the shortest collision-free SVG route and midpoint between two node boxes.
 * Uses direct smooth Bezier when clear, and automatically routes around obstacle cards
 * via an orthogonal corridor shortest-path finder when cards would otherwise overlap.
 */
function computeEdgeGeometry(from, to, obstacles = [], laneOffset = 0) {
  if (!from || !to) return null;
  const allObstacles = obstacles.length > 0 ? obstacles : [from, to];
  const otherObstacles = allObstacles.filter((obs) => obs !== from && obs !== to);

  if (from === to) {
    const spread = 68 + Math.abs(laneOffset) * 20;
    const sx = from.x + from.w - 28;
    const sy = from.y;
    const tx = from.x + from.w;
    const ty = from.y + from.h * 0.56;
    const c1x = from.x + from.w + spread;
    const c1y = sy - 38;
    const c2x = from.x + from.w + spread;
    const c2y = ty + 24;
    const mid = cubicMidpoint(sx, sy, c1x, c1y, c2x, c2y, tx, ty);
    return {
      d: `M ${sx} ${sy} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${tx} ${ty}`,
      midX: mid.x,
      midY: mid.y,
      maxX: Math.max(c1x, c2x) + 16,
      maxY: Math.max(sy, ty, c2y) + 16,
    };
  }

  // Phase 1: Try direct smooth Bezier across candidate port pairs that don't intersect any card.
  const sides = ["top", "right", "bottom", "left"];
  let bestDirect = null;
  let bestDirectScore = Infinity;

  for (const fSide of sides) {
    const fp = getSidePort(from, fSide, laneOffset);
    for (const tSide of sides) {
      const tp = getSidePort(to, tSide, laneOffset);
      const dx = tp.x - fp.x;
      const dy = tp.y - fp.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 1) continue;

      const bend = clamp(dist * 0.44, 24, 96);
      const c1x = fp.x + fp.nx * bend;
      const c1y = fp.y + fp.ny * bend;
      const c2x = tp.x + tp.nx * bend;
      const c2y = tp.y + tp.ny * bend;

      let collided = false;
      let maxX = Math.max(fp.x, tp.x);
      let maxY = Math.max(fp.y, tp.y);
      const samples = 26;
      for (let i = 1; i < samples; i += 1) {
        const pt = cubicPoint(fp.x, fp.y, c1x, c1y, c2x, c2y, tp.x, tp.y, i / samples);
        maxX = Math.max(maxX, pt.x);
        maxY = Math.max(maxY, pt.y);
        if (pointInBox(pt.x, pt.y, from, 2) || pointInBox(pt.x, pt.y, to, 2)) {
          collided = true;
          break;
        }
        for (const obs of otherObstacles) {
          if (pointInBox(pt.x, pt.y, obs, 11)) {
            collided = true;
            break;
          }
        }
        if (collided) break;
      }
      if (collided) continue;

      const outDot = fp.nx * dx + fp.ny * dy;
      const inDot = -(tp.nx * dx + tp.ny * dy);
      const penalty = (outDot < -4 ? 48 : 0) + (inDot < -4 ? 48 : 0);
      const score = dist + penalty;
      if (score < bestDirectScore) {
        bestDirectScore = score;
        const mid = cubicMidpoint(fp.x, fp.y, c1x, c1y, c2x, c2y, tp.x, tp.y);
        bestDirect = {
          d: `M ${fp.x.toFixed(1)} ${fp.y.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${tp.x.toFixed(1)} ${tp.y.toFixed(1)}`,
          midX: mid.x,
          midY: mid.y,
          maxX: maxX + 16,
          maxY: maxY + 16,
        };
      }
    }
  }

  if (bestDirect) return bestDirect;

  // Phase 2: Route around obstacle cards using shortest orthogonal corridor path.
  const routed =
    findOrthogonalShortestPath(from, to, allObstacles, laneOffset, 9) ||
    findOrthogonalShortestPath(from, to, allObstacles, laneOffset, 3);
  if (routed) return routed;

  // Phase 3: Ultimate fallback if cards overlap directly on top of each other.
  const fp = getSidePort(from, "bottom", laneOffset);
  const tp = getSidePort(to, "top", laneOffset);
  const midY = Math.min(fp.y, tp.y) - 56 - Math.abs(laneOffset) * 18;
  const mid = cubicMidpoint(fp.x, fp.y, fp.x, midY, tp.x, midY, tp.x, tp.y);
  return {
    d: `M ${fp.x} ${fp.y} C ${fp.x} ${midY}, ${tp.x} ${midY}, ${tp.x} ${tp.y}`,
    midX: mid.x,
    midY: mid.y,
    maxX: Math.max(fp.x, tp.x) + 18,
    maxY: Math.max(fp.y, tp.y) + 18,
  };
}

/** Rubber-band curve from a step box's bottom port to the live cursor point. */
function rubberBandPath(from, cursor) {
  if (!from || !cursor) return "";
  const sx = from.x + from.w / 2;
  const sy = from.y + from.h;
  const tx = cursor.x;
  const ty = cursor.y;
  const dy = Math.abs(ty - sy);
  const bend = Math.max(32, dy * 0.45);
  const c1y = sy + bend;
  const c2y = ty >= sy ? ty - bend : ty + bend;
  return `M ${sx} ${sy} C ${sx} ${c1y}, ${tx} ${c2y}, ${tx} ${ty}`;
}

/** Finds an open canvas coordinate when adding a step via button while in free layout. */
function findOpenCanvasSlot(layout, steps, boxes) {
  const occupied = steps.map((step) => {
    const pos = layout[step.stepKey];
    const box = boxes.steps[step.stepKey];
    return {
      x: pos?.x ?? box?.x ?? 24,
      y: pos?.y ?? box?.y ?? 160,
      w: box?.w ?? 248,
      h: box?.h ?? 156,
    };
  });
  const startY = boxes.orchestrator
    ? Math.round(boxes.orchestrator.y + boxes.orchestrator.h + 28)
    : 156;
  const colWidth = 272;
  const rowHeight = 186;
  for (let row = 0; row < 12; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      const candidateX = 24 + col * colWidth;
      const candidateY = startY + row * rowHeight;
      const overlaps = occupied.some(
        (box) =>
          candidateX < box.x + box.w + 18 &&
          candidateX + 248 + 18 > box.x &&
          candidateY < box.y + box.h + 18 &&
          candidateY + 156 + 18 > box.y,
      );
      if (!overlaps) return { x: candidateX, y: candidateY };
    }
  }
  return { x: 24, y: startY + occupied.length * 40 };
}

function NewLoopForm({ busy, onCreate }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [queue, setQueue] = useState("");
  const [deadLetter, setDeadLetter] = useState("");
  const [maxAttempts, setMaxAttempts] = useState("3");
  const [drainSettle, setDrainSettle] = useState("");
  const [drainTimeout, setDrainTimeout] = useState("");
  const [startTaskConsumer, setStartTaskConsumer] = useState(false);
  const [formError, setFormError] = useState("");

  async function submit(event) {
    event.preventDefault();
    setFormError("");
    if (!name.trim()) {
      setFormError("A loop name is required.");
      return;
    }
    if (!systemPrompt.trim()) {
      setFormError("A system prompt is required.");
      return;
    }
    const created = await onCreate({
      name: name.trim(),
      description: description.trim() || null,
      system_prompt: systemPrompt.trim(),
      queue: queue.trim() || null,
      dead_letter_queue: deadLetter.trim() || null,
      max_attempts: Math.max(1, Number(maxAttempts) || 1),
      drain_settle_ms: numberOrNull(drainSettle),
      drain_timeout_ms: numberOrNull(drainTimeout),
      start_task_consumer: startTaskConsumer,
    });
    if (created) {
      setName("");
      setDescription("");
      setSystemPrompt("");
      setQueue("");
      setDeadLetter("");
      setMaxAttempts("3");
      setDrainSettle("");
      setDrainTimeout("");
      setStartTaskConsumer(false);
      setOpen(false);
    }
  }

  return (
    <section className="loop-new">
      <button
        type="button"
        className="mini"
        onClick={() => setOpen((value) => !value)}
        disabled={busy}
      >
        {open ? "Cancel" : "New loop"}
      </button>
      {open && (
        <form className="admin-form" onSubmit={submit}>
          <label>
            Name
            <input
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="ios-app"
              spellCheck={false}
            />
          </label>
          <label>
            System prompt
            <textarea
              className="prompt"
              value={systemPrompt}
              onChange={(event) => setSystemPrompt(event.target.value)}
              placeholder="How the orchestrator should run this loop…"
            />
          </label>
          <div className="form-row">
            <label>
              Queue
              <input
                type="text"
                value={queue}
                onChange={(event) => setQueue(event.target.value)}
                placeholder="zenith.ios.loop"
                spellCheck={false}
              />
            </label>
            <label>
              Dead-letter queue
              <input
                type="text"
                value={deadLetter}
                onChange={(event) => setDeadLetter(event.target.value)}
                placeholder="zenith.ios.loop.dead"
                spellCheck={false}
              />
            </label>
          </div>
          <div className="form-row">
            <label>
              Max attempts
              <input
                type="number"
                min="1"
                value={maxAttempts}
                onChange={(event) => setMaxAttempts(event.target.value)}
              />
            </label>
            <label>
              Description
              <input
                type="text"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="What this loop builds"
              />
            </label>
          </div>
          <details className="loop-advanced">
            <summary>Drain settings</summary>
            <div className="form-row">
              <label>
                Drain settle (ms)
                <input
                  type="number"
                  min="0"
                  value={drainSettle}
                  onChange={(event) => setDrainSettle(event.target.value)}
                  placeholder="3000"
                />
              </label>
              <label>
                Drain timeout (ms)
                <input
                  type="number"
                  min="0"
                  value={drainTimeout}
                  onChange={(event) => setDrainTimeout(event.target.value)}
                  placeholder="0 = wait indefinitely"
                />
              </label>
            </div>
            <label className="check-row">
              <input
                type="checkbox"
                checked={startTaskConsumer}
                onChange={(event) =>
                  setStartTaskConsumer(event.target.checked)
                }
              />
              Start in-process task consumer
            </label>
          </details>
          {formError && (
            <p className="form-error" role="alert">
              {formError}
            </p>
          )}
          <div className="form-actions">
            <button type="submit" className="primary" disabled={busy}>
              Create loop
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

function AgentPalette({ agents, busy, onAdd, onDragAgentStart, onDragAgentEnd }) {
  return (
    <section className="loop-palette">
      <div className="section-head">
        <h4>Agents</h4>
        <span className="muted tabular">{agents.length}</span>
      </div>
      <p className="muted">
        Drag an agent onto the canvas to drop it at a position, or click Add.
      </p>
      {agents.length === 0 ? (
        <p className="muted">
          No agents discovered. The LLM admin API may be unavailable.
        </p>
      ) : (
        <ul className="loop-agent-list">
          {agents.map((agent) => (
            <li key={agent.id ?? agent.beanName}>
              <div
                className="loop-agent-chip"
                data-agent={agent.beanName}
                draggable={!busy}
                onDragStart={(event) => {
                  event.dataTransfer.setData(AGENT_MIME, agent.beanName);
                  event.dataTransfer.setData("text/plain", `agent:${agent.beanName}`);
                  event.dataTransfer.effectAllowed = "copy";
                  onDragAgentStart?.(agent.beanName);
                }}
                onDragEnd={() => {
                  onDragAgentEnd?.();
                }}
                title={`Drag ${agent.beanName} onto the canvas`}
              >
                <span className="loop-agent-grip" aria-hidden="true">
                  ⠿
                </span>
                <span className="loop-agent-name">{agent.beanName}</span>
                <button
                  type="button"
                  className="mini"
                  disabled={busy}
                  onClick={() => onAdd(agent.beanName)}
                >
                  Add
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function LoopGraph({
  loop,
  steps,
  busy,
  selectedStepKey,
  draggingAgentName,
  pendingPlacement,
  onClearPendingPlacement,
  onSelectStep,
  onEditStep,
  onSelectLoop,
  onConnect,
  onClearConnection,
  onClearSingleConnection,
  onAddAgent,
}) {
  const viewportRef = useRef(null);
  const canvasRef = useRef(null);
  const orchestratorRef = useRef(null);
  const nodeRefs = useRef(new Map());
  const lastClickRef = useRef({ key: null, time: 0 });
  const movingRef = useRef(false);
  const draggingStepRef = useRef(null);

  const [boxes, setBoxes] = useState({
    orchestrator: null,
    steps: {},
    maxRight: 720,
    maxBottom: 480,
  });
  const [viewportSize, setViewportSize] = useState({
    width: 720,
    height: 480,
  });
  const [zoom, setZoom] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [dragging, setDragging] = useState(null);
  const [dropTarget, setDropTarget] = useState(null);
  const [dropRoute, setDropRoute] = useState("success");
  const [agentDropActive, setAgentDropActive] = useState(false);
  const [connecting, setConnecting] = useState(null);
  const [layout, setLayout] = useState(() => {
    try {
      const raw = window.localStorage.getItem(
        `zenith:loop-layout:${loop?.name || ""}`,
      );
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  });
  const [moving, setMoving] = useState(null);

  const layoutRef = useRef(layout);

  function updateZoom(next) {
    const clamped = Math.min(1.5, Math.max(0.5, next));
    setZoom(Math.round(clamped * 10) / 10);
  }

  useEffect(() => {
    if (!isFullscreen) return undefined;
    function onKeyDown(event) {
      if (event.key === "Escape") {
        setIsFullscreen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isFullscreen]);

  useEffect(() => {
    layoutRef.current = layout;
    if (!loop?.name) return;
    try {
      window.localStorage.setItem(
        `zenith:loop-layout:${loop.name}`,
        JSON.stringify(layout),
      );
    } catch {
      // ignore quota errors
    }
  }, [layout, loop?.name]);

  const hasLayout = Object.keys(layout).length > 0;

  // Place newly created steps either at the dropped coordinates or an open slot.
  useEffect(() => {
    if (!pendingPlacement) return;
    const { stepKey, position } = pendingPlacement;
    if (!steps.some((step) => step.stepKey === stepKey)) return;

    if (position || Object.keys(layoutRef.current).length > 0) {
      const canvas = canvasRef.current;
      const seeded = { ...layoutRef.current };
      if (Object.keys(seeded).length === 0 && canvas) {
        const canvasRect = canvas.getBoundingClientRect();
        for (const [key, element] of nodeRefs.current) {
          if (!element || key === stepKey) continue;
          const rect = element.getBoundingClientRect();
          seeded[key] = {
            x: Math.max(16, Math.round((rect.left - canvasRect.left) / zoom)),
            y: Math.max(16, Math.round((rect.top - canvasRect.top) / zoom)),
          };
        }
      }
      const nextPos =
        position ||
        findOpenCanvasSlot(
          seeded,
          steps.filter((s) => s.stepKey !== stepKey),
          boxes,
        );
      seeded[stepKey] = {
        x: Math.max(16, Math.round(nextPos.x)),
        y: Math.max(16, Math.round(nextPos.y)),
      };
      layoutRef.current = seeded;
      setLayout(seeded);
    }
    onClearPendingPlacement?.();
  }, [pendingPlacement, steps, boxes, zoom, onClearPendingPlacement]);

  const measure = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const base = canvas.getBoundingClientRect();
    const stepBoxes = {};
    let maxRight = 0;
    let maxBottom = 0;

    const orchestratorElement = orchestratorRef.current;
    let orchestrator = null;
    if (orchestratorElement) {
      const rect = orchestratorElement.getBoundingClientRect();
      orchestrator = {
        x: (rect.left - base.left) / zoom,
        y: (rect.top - base.top) / zoom,
        w: rect.width / zoom,
        h: rect.height / zoom,
      };
      maxRight = Math.max(maxRight, orchestrator.x + orchestrator.w + 20);
      maxBottom = Math.max(maxBottom, orchestrator.y + orchestrator.h + 24);
    }

    for (const [key, element] of nodeRefs.current) {
      if (!element) continue;
      const rect = element.getBoundingClientRect();
      const x = (rect.left - base.left) / zoom;
      const y = (rect.top - base.top) / zoom;
      const w = rect.width / zoom;
      const h = rect.height / zoom;
      stepBoxes[key] = { x, y, w, h };
      maxRight = Math.max(maxRight, x + w + 28);
      maxBottom = Math.max(maxBottom, y + h + 36);
    }

    setBoxes((previous) => {
      if (
        previous &&
        Math.round(previous.maxRight) === Math.round(maxRight) &&
        Math.round(previous.maxBottom) === Math.round(maxBottom) &&
        JSON.stringify(previous.orchestrator) === JSON.stringify(orchestrator) &&
        JSON.stringify(previous.steps) === JSON.stringify(stepBoxes)
      ) {
        return previous;
      }
      return { orchestrator, steps: stepBoxes, maxRight, maxBottom };
    });
  }, [zoom]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return undefined;
    let frame = 0;

    const syncViewportAndMeasure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const w = viewport.clientWidth;
        const h = viewport.clientHeight;
        if (w > 0 && h > 0) {
          setViewportSize((prev) =>
            prev.width === w && prev.height === h ? prev : { width: w, height: h },
          );
        }
        measure();
      });
    };

    syncViewportAndMeasure();
    window.addEventListener("resize", syncViewportAndMeasure);
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(syncViewportAndMeasure)
        : null;
    observer?.observe(viewport);

    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", syncViewportAndMeasure);
      observer?.disconnect();
    };
  }, [measure, steps, loop?.name, layout, zoom]);

  // Card position dragging (Pointer Events via the ⠿ move handle).
  useEffect(() => {
    if (!moving) return;
    function handleMove(event) {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const nextX = Math.max(
        16,
        Math.round((event.clientX - rect.left) / zoom - moving.offsetX),
      );
      const nextY = Math.max(
        16,
        Math.round((event.clientY - rect.top) / zoom - moving.offsetY),
      );
      setLayout((previous) => {
        const next = {
          ...previous,
          [moving.key]: { x: nextX, y: nextY },
        };
        layoutRef.current = next;
        return next;
      });
    }
    function handleUp() {
      movingRef.current = false;
      setMoving(null);
    }
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
    };
  }, [moving, zoom]);

  // Port-to-card connection dragging (Pointer Events from ok / err ports).
  useEffect(() => {
    if (!connecting) return;

    function resolveTarget(clientX, clientY) {
      const el = document.elementFromPoint(clientX, clientY);
      if (!el) return null;
      const stepEl = el.closest("[data-step-key]");
      if (stepEl) {
        const targetKey = stepEl.getAttribute("data-step-key");
        const isInactive = stepEl.getAttribute("data-step-inactive") === "true";
        if (targetKey && !isInactive && targetKey !== connecting.sourceKey) {
          return targetKey;
        }
        return null;
      }
      if (el.closest("[data-orchestrator='true']")) {
        return ORCHESTRATOR;
      }
      return null;
    }

    function handleMove(event) {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const x = (event.clientX - rect.left) / zoom;
      const y = (event.clientY - rect.top) / zoom;
      const target = resolveTarget(event.clientX, event.clientY);
      setDropTarget(target);
      setDropRoute(connecting.route);
      setConnecting((prev) =>
        prev ? { ...prev, cursor: { x, y }, moved: true } : null,
      );
    }

    function handleUp(event) {
      const target = resolveTarget(event.clientX, event.clientY);
      const { sourceKey, route } = connecting;
      setConnecting(null);
      setDropTarget(null);
      setDropRoute("success");
      if (target === ORCHESTRATOR) {
        onClearSingleConnection(sourceKey, route);
      } else if (target && target !== sourceKey) {
        onConnect(sourceKey, target, route);
      }
    }

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
    };
  }, [connecting, zoom, onConnect, onClearSingleConnection]);

  const activeSteps = steps.filter((step) => step.active !== false);
  const activeKeys = new Set(activeSteps.map((step) => step.stepKey));
  const rawEdges = [];
  if (activeSteps.length > 0) {
    rawEdges.push({
      id: "start",
      from: ORCHESTRATOR,
      to: activeSteps[0].stepKey,
      kind: "order",
      explicit: false,
    });
  }
  for (let index = 0; index < activeSteps.length; index += 1) {
    const step = activeSteps[index];
    const defaultNext =
      index < activeSteps.length - 1 ? activeSteps[index + 1] : null;
    if (step.onSuccessNext && activeKeys.has(step.onSuccessNext)) {
      rawEdges.push({
        id: `success:${step.stepKey}->${step.onSuccessNext}`,
        from: step.stepKey,
        to: step.onSuccessNext,
        kind: "success",
        explicit: true,
      });
    } else if (!step.finalStep && defaultNext) {
      rawEdges.push({
        id: `order:${step.stepKey}->${defaultNext.stepKey}`,
        from: step.stepKey,
        to: defaultNext.stepKey,
        kind: "order",
        explicit: false,
      });
    }
    if (step.onErrorNext && activeKeys.has(step.onErrorNext)) {
      rawEdges.push({
        id: `error:${step.stepKey}->${step.onErrorNext}`,
        from: step.stepKey,
        to: step.onErrorNext,
        kind: "error",
        explicit: true,
      });
    }
  }

  // Separate edges that share the same unordered node pair so arrows never overlap.
  const pairBuckets = new Map();
  for (const edge of rawEdges) {
    const pairKey = [edge.from, edge.to].sort().join("<->");
    const list = pairBuckets.get(pairKey) || [];
    list.push(edge);
    pairBuckets.set(pairKey, list);
  }
  const edges = rawEdges.map((edge) => {
    const pairKey = [edge.from, edge.to].sort().join("<->");
    const group = pairBuckets.get(pairKey) || [edge];
    const index = group.indexOf(edge);
    const laneOffset =
      group.length > 1 ? index - (group.length - 1) / 2 : 0;
    return { ...edge, laneOffset };
  });

  function startStepDrag(event, step) {
    if (
      busy ||
      step.active === false ||
      movingRef.current ||
      event.target.closest(".loop-move-handle, .loop-port, button")
    ) {
      event.preventDefault();
      return;
    }
    draggingStepRef.current = step.stepKey;
    event.dataTransfer.setData(STEP_MIME, step.stepKey);
    event.dataTransfer.setData("text/plain", step.stepKey);
    event.dataTransfer.effectAllowed = "linkMove";
    setDragging({
      key: step.stepKey,
      route: event.shiftKey ? "error" : "success",
    });
  }

  function isStepDragEvent(event) {
    return Boolean(draggingStepRef.current) || hasType(event, STEP_MIME);
  }

  function isAgentDragEvent(event) {
    return Boolean(draggingAgentName) || hasType(event, AGENT_MIME);
  }

  function overStep(event, step) {
    if (isAgentDragEvent(event)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setAgentDropActive(true);
      return;
    }
    if (!isStepDragEvent(event) || step.active === false) return;
    event.preventDefault();
    event.stopPropagation();
    const sourceKey = draggingStepRef.current || dragging?.key;
    event.dataTransfer.dropEffect = sourceKey === step.stepKey ? "none" : "link";
    if (sourceKey !== step.stepKey) {
      setDropTarget(step.stepKey);
      setDropRoute(event.shiftKey ? "error" : "success");
    }
  }

  function leaveStep(event, step) {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    setDropTarget((previous) => (previous === step.stepKey ? null : previous));
  }

  function dropOnStep(event, step) {
    if (isAgentDragEvent(event)) {
      dropOnCanvas(event);
      return;
    }
    if (!isStepDragEvent(event)) return;
    const source =
      event.dataTransfer.getData(STEP_MIME) || draggingStepRef.current;
    const route = event.shiftKey ? "error" : "success";
    event.preventDefault();
    event.stopPropagation();
    draggingStepRef.current = null;
    setDragging(null);
    setDropTarget(null);
    setDropRoute("success");
    if (!source || source === step.stepKey || step.active === false) return;
    onConnect(source, step.stepKey, route);
  }

  function overOrchestrator(event) {
    if (isAgentDragEvent(event)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setAgentDropActive(true);
      return;
    }
    if (!isStepDragEvent(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "link";
    setDropTarget(ORCHESTRATOR);
    setDropRoute("success");
  }

  function leaveOrchestrator(event) {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    setDropTarget((previous) =>
      previous === ORCHESTRATOR ? null : previous,
    );
  }

  function dropOnOrchestrator(event) {
    if (isAgentDragEvent(event)) {
      dropOnCanvas(event);
      return;
    }
    if (!isStepDragEvent(event)) return;
    const source =
      event.dataTransfer.getData(STEP_MIME) || draggingStepRef.current;
    event.preventDefault();
    event.stopPropagation();
    draggingStepRef.current = null;
    setDragging(null);
    setDropTarget(null);
    if (source) onClearConnection(source);
  }

  function overCanvas(event) {
    if (!isAgentDragEvent(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!agentDropActive) setAgentDropActive(true);
  }

  function leaveCanvas(event) {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    setAgentDropActive(false);
  }

  function dropOnCanvas(event) {
    if (!isAgentDragEvent(event)) return;
    const raw = event.dataTransfer.getData(AGENT_MIME);
    const plain = event.dataTransfer.getData("text/plain");
    const agent =
      raw ||
      (plain.startsWith("agent:") ? plain.slice("agent:".length) : "") ||
      draggingAgentName;
    event.preventDefault();
    event.stopPropagation();
    setAgentDropActive(false);
    if (!agent) return;

    const canvas = canvasRef.current;
    let position = null;
    if (canvas) {
      const rect = canvas.getBoundingClientRect();
      position = {
        x: Math.max(16, Math.round((event.clientX - rect.left) / zoom - 115)),
        y: Math.max(16, Math.round((event.clientY - rect.top) / zoom - 55)),
      };
    }
    onAddAgent(agent, position);
  }

  function startMove(event, step) {
    if (event.button !== 0 || busy) return;
    const card = nodeRefs.current.get(step.stepKey);
    const canvas = canvasRef.current;
    if (!card || !canvas) return;
    movingRef.current = true;

    const canvasRect = canvas.getBoundingClientRect();
    if (!hasLayout) {
      const seeded = {};
      for (const [key, element] of nodeRefs.current) {
        const rect = element.getBoundingClientRect();
        seeded[key] = {
          x: Math.max(16, Math.round((rect.left - canvasRect.left) / zoom)),
          y: Math.max(16, Math.round((rect.top - canvasRect.top) / zoom)),
        };
      }
      layoutRef.current = seeded;
      setLayout(seeded);
    }

    const cardRect = card.getBoundingClientRect();
    setMoving({
      key: step.stepKey,
      offsetX: (event.clientX - cardRect.left) / zoom,
      offsetY: (event.clientY - cardRect.top) / zoom,
    });
    event.preventDefault();
    event.stopPropagation();
  }

  function startPortConnect(event, step, route) {
    if (event.button !== 0 || busy || step.active === false) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    setConnecting({
      sourceKey: step.stepKey,
      route,
      cursor: {
        x: (event.clientX - rect.left) / zoom,
        y: (event.clientY - rect.top) / zoom,
      },
      moved: false,
    });
    event.preventDefault();
    event.stopPropagation();
  }

  function resetLayout() {
    layoutRef.current = {};
    setLayout({});
    try {
      window.localStorage.removeItem(`zenith:loop-layout:${loop?.name || ""}`);
    } catch {
      // ignore
    }
  }

  const obstacles = [
    boxes.orchestrator,
    ...Object.values(boxes.steps || {}),
  ].filter(Boolean);

  const edgeGeometries = edges.map((edge) => {
    const from =
      edge.from === ORCHESTRATOR
        ? boxes.orchestrator
        : boxes.steps[edge.from];
    const to = boxes.steps[edge.to];
    return {
      ...edge,
      geom: computeEdgeGeometry(from, to, obstacles, edge.laneOffset),
    };
  });

  const maxEdgeX = edgeGeometries.reduce(
    (max, item) => Math.max(max, item.geom?.maxX || 0),
    0,
  );
  const maxEdgeY = edgeGeometries.reduce(
    (max, item) => Math.max(max, item.geom?.maxY || 0),
    0,
  );

  const baseViewportW = Math.max(480, Math.floor(viewportSize.width / zoom));
  const baseViewportH = Math.max(420, Math.floor(viewportSize.height / zoom));
  const maxLayoutRight = hasLayout
    ? steps.reduce((max, step) => {
        const pos = layout[step.stepKey];
        return pos ? Math.max(max, pos.x + 280) : max;
      }, 0)
    : 0;
  const stageWidth = Math.max(baseViewportW, maxLayoutRight);
  const svgWidth = Math.max(stageWidth, Math.ceil(boxes.maxRight || 0), Math.ceil(maxEdgeX));
  const svgHeight = Math.max(baseViewportH, Math.ceil(boxes.maxBottom || 0), Math.ceil(maxEdgeY));
  const zoomPercent = Math.round(zoom * 100);

  const livePreviewD = connecting
    ? rubberBandPath(boxes.steps[connecting.sourceKey], connecting.cursor)
    : "";

  return (
    <div className={`loop-workspace ${isFullscreen ? "is-fullscreen" : ""}`}>
      <div className="loop-toolbar">
        <div className="loop-toolbar-hints">
          <span>
            Drag <strong>ok →</strong> or <strong>err →</strong> ports between cards to wire routes
          </span>
          <span className="loop-sep" aria-hidden="true">·</span>
          <span>Drag <strong>⠿</strong> handle to move cards</span>
        </div>
        <div className="loop-toolbar-actions">
          <div className="loop-zoom-controls" role="group" aria-label="Canvas zoom">
            <button
              type="button"
              className="loop-zoom-btn"
              onClick={() => updateZoom(zoom - 0.1)}
              disabled={zoom <= 0.5}
              title="Zoom out"
              aria-label="Zoom out"
            >
              −
            </button>
            <button
              type="button"
              className="loop-zoom-reset tabular"
              onClick={() => updateZoom(1)}
              disabled={zoom === 1}
              title="Reset zoom to 100%"
              aria-label={`Reset zoom from ${zoomPercent}% to 100%`}
            >
              {zoomPercent}%
            </button>
            <button
              type="button"
              className="loop-zoom-btn"
              onClick={() => updateZoom(zoom + 0.1)}
              disabled={zoom >= 1.5}
              title="Zoom in"
              aria-label="Zoom in"
            >
              +
            </button>
          </div>
          {hasLayout && (
            <button type="button" className="mini" onClick={resetLayout}>
              Auto-arrange
            </button>
          )}
          <button
            type="button"
            className={`mini loop-fullscreen-btn ${isFullscreen ? "is-active" : ""}`}
            onClick={() => setIsFullscreen((value) => !value)}
            aria-pressed={isFullscreen}
            aria-label={isFullscreen ? "Exit full screen" : "Full screen canvas"}
            title={isFullscreen ? "Exit full screen (Esc)" : "Full screen canvas"}
          >
            {isFullscreen ? (
              <>
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="6 2 6 6 2 6" />
                  <polyline points="14 10 10 10 10 14" />
                  <polyline points="10 2 10 6 14 6" />
                  <polyline points="2 10 6 10 6 14" />
                </svg>
                <span>Exit full screen</span>
              </>
            ) : (
              <>
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="2 6 2 2 6 2" />
                  <polyline points="10 2 14 2 14 6" />
                  <polyline points="14 10 14 14 10 14" />
                  <polyline points="6 14 2 14 2 10" />
                </svg>
                <span>Full screen</span>
              </>
            )}
          </button>
        </div>
      </div>

      <div
        ref={viewportRef}
        className={`loop-canvas-viewport ${agentDropActive ? "is-agent-drop-active" : ""}`}
        style={{
          backgroundSize: `${Math.round(20 * zoom)}px ${Math.round(20 * zoom)}px`,
        }}
        onDragOver={overCanvas}
        onDragLeave={leaveCanvas}
        onDrop={dropOnCanvas}
      >
        <div
          className="loop-canvas-stage"
          style={{
            width: `${Math.ceil(svgWidth * zoom)}px`,
            height: `${Math.ceil(svgHeight * zoom)}px`,
          }}
        >
          <div
            ref={canvasRef}
            className={`loop-canvas ${moving ? "is-moving" : ""} ${
              connecting ? "is-connecting" : ""
            }`}
            style={{
              width: `${stageWidth}px`,
              minHeight: `${baseViewportH}px`,
              transform: `scale(${zoom})`,
              transformOrigin: "0 0",
            }}
            aria-label="Agent flow canvas"
          >
            <svg
              className="loop-edges"
              width={svgWidth}
              height={svgHeight}
              aria-hidden="true"
            >
            <defs>
              <marker
                id="loop-arrow-success"
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="6.5"
                markerHeight="6.5"
                orient="auto-start-reverse"
              >
                <path
                  d="M 0 1 L 10 5 L 0 9 z"
                  className="loop-arrow-head success"
                />
              </marker>
              <marker
                id="loop-arrow-order"
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" className="loop-arrow-head order" />
              </marker>
              <marker
                id="loop-arrow-error"
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="6.5"
                markerHeight="6.5"
                orient="auto-start-reverse"
              >
                <path
                  d="M 0 1 L 10 5 L 0 9 z"
                  className="loop-arrow-head error"
                />
              </marker>
            </defs>
            {edgeGeometries.map((edge) => {
              if (!edge.geom) return null;
              return (
                <path
                  key={edge.id}
                  className={`loop-edge ${edge.kind}`}
                  d={edge.geom.d}
                  markerEnd={`url(#loop-arrow-${edge.kind})`}
                />
              );
            })}
            {connecting && livePreviewD && (
              <path
                className={`loop-edge-preview ${connecting.route}`}
                d={livePreviewD}
                markerEnd={`url(#loop-arrow-${connecting.route})`}
              />
            )}
          </svg>

          {/* Interactive midpoint tags on explicit success/error edges */}
          {edgeGeometries.map((edge) => {
            if (!edge.explicit || !edge.geom) return null;
            return (
              <button
                key={`chip-${edge.id}`}
                type="button"
                className={`loop-edge-chip ${edge.kind}`}
                style={{
                  left: `${Math.round(edge.geom.midX)}px`,
                  top: `${Math.round(edge.geom.midY)}px`,
                }}
                disabled={busy}
                onClick={(event) => {
                  event.stopPropagation();
                  onClearSingleConnection(edge.from, edge.kind);
                }}
                title={`Remove ${edge.kind} route from ${edge.from} to ${edge.to}`}
                aria-label={`Remove ${edge.kind} route from ${edge.from} to ${edge.to}`}
              >
                <span>{edge.kind === "error" ? "err" : "ok"}</span>
                <span aria-hidden="true">×</span>
              </button>
            );
          })}

          <article
            ref={orchestratorRef}
            data-orchestrator="true"
            className={`loop-orchestrator ${
              dropTarget === ORCHESTRATOR ? "is-drop-target" : ""
            } ${selectedStepKey ? "" : "is-selected"}`}
            onClick={onSelectLoop}
            onDragOver={overOrchestrator}
            onDragLeave={leaveOrchestrator}
            onDrop={dropOnOrchestrator}
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onSelectLoop();
              }
            }}
            title="Click to inspect the loop configuration"
          >
            <div className="loop-orchestrator-top">
              <span className="loop-role role-orchestrator">Orchestrator</span>
              <strong>{loop.name}</strong>
              <span className="loop-orchestrator-count tabular">
                {activeSteps.length} active step{activeSteps.length === 1 ? "" : "s"}
              </span>
            </div>
            <span className="loop-orchestrator-note">
              Runs active steps in order unless overridden by an ok or err route.
              Drop a step or wire here to reset its custom route.
            </span>
            {dropTarget === ORCHESTRATOR && (
              <span className="loop-drop-hint">
                Release to reset custom route
              </span>
            )}
          </article>

          <div className={hasLayout ? "loop-steps-free" : "loop-grid"}>
            {steps.map((step) => {
              const key = step.stepKey;
              const inactive = step.active === false;
              const missingSuccess =
                step.onSuccessNext && !activeKeys.has(step.onSuccessNext);
              const missingError =
                step.onErrorNext && !activeKeys.has(step.onErrorNext);
              const isDrop = dropTarget === key;
              return (
                <article
                  key={key}
                  data-step-key={key}
                  data-step-inactive={inactive ? "true" : "false"}
                  ref={(element) => {
                    if (element) nodeRefs.current.set(key, element);
                    else nodeRefs.current.delete(key);
                  }}
                  className={[
                    "loop-node",
                    `role-${roleValue(step.role)}`,
                    selectedStepKey === key ? "is-selected" : "",
                    inactive ? "is-inactive" : "",
                    isDrop
                      ? dropRoute === "error"
                        ? "is-drop-target is-drop-error"
                        : "is-drop-target"
                      : "",
                    dragging?.key === key || connecting?.sourceKey === key
                      ? "is-dragging"
                      : "",
                    moving?.key === key ? "is-moving" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  style={
                    hasLayout
                      ? {
                          position: "absolute",
                          left: `${layout[key]?.x ?? 24}px`,
                          top: `${layout[key]?.y ?? 160}px`,
                        }
                      : undefined
                  }
                  draggable={!busy && !inactive && !moving && !connecting}
                  onDragStart={(event) => startStepDrag(event, step)}
                  onDragEnd={() => {
                    draggingStepRef.current = null;
                    setDragging(null);
                    setDropTarget(null);
                    setDropRoute("success");
                  }}
                  onDragOver={(event) => overStep(event, step)}
                  onDragLeave={(event) => leaveStep(event, step)}
                  onDrop={(event) => dropOnStep(event, step)}
                  onClick={() => {
                    const now = Date.now();
                    if (
                      lastClickRef.current.key === key &&
                      now - lastClickRef.current.time < 350
                    ) {
                      onEditStep(key);
                      lastClickRef.current = { key: null, time: 0 };
                    } else {
                      onSelectStep(key);
                      lastClickRef.current = { key, time: now };
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelectStep(key);
                    }
                  }}
                  tabIndex={0}
                  title={
                    inactive
                      ? "Inactive step — click to inspect"
                      : "Click to select · Double-click to edit"
                  }
                  aria-label={`Step ${stepTitle(step)}. Use the drag handle to move, or drag ok or err port to connect.`}
                >
                  <header className="loop-node-head">
                    <span className={`loop-role role-${roleValue(step.role)}`}>
                      {roleLabel(step.role)}
                    </span>
                    {step.finalStep && <span className="loop-flag">Final</span>}
                    {step.drainBefore && (
                      <span className="loop-flag drain">Drain</span>
                    )}
                    {inactive && <span className="loop-flag muted">Inactive</span>}
                    <button
                      type="button"
                      className="loop-move-handle"
                      disabled={busy}
                      onPointerDown={(event) => startMove(event, step)}
                      onClick={(event) => event.stopPropagation()}
                      title="Drag to move card on canvas"
                      aria-label={`Move ${stepTitle(step)} card`}
                    >
                      ⠿
                    </button>
                  </header>

                  <strong className="loop-node-title">{stepTitle(step)}</strong>
                  <span className="loop-node-agent mono">{step.agentName}</span>
                  <span
                    className={`loop-node-target mono ${
                      step.targetFile ? "" : "muted"
                    }`}
                  >
                    {step.targetFile || "No target file"}
                  </span>

                  <footer className="loop-node-foot">
                    <span className="mono tabular">
                      #{step.stepKey} · {step.stepOrder}
                    </span>
                    <span className="loop-node-routes">
                      <span
                        className={`loop-handoff ${
                          step.onSuccessNext ? "" : "muted"
                        } ${missingSuccess ? "is-missing" : ""}`}
                        title="Route after the step succeeds"
                      >
                        {step.onSuccessNext
                          ? `ok → ${step.onSuccessNext}`
                          : "ok · order"}
                      </span>
                      <span
                        className={`loop-handoff ${
                          step.onErrorNext ? "error" : "muted"
                        } ${missingError ? "is-missing" : ""}`}
                        title="Route after the step fails"
                      >
                        {step.onErrorNext
                          ? `err → ${step.onErrorNext}`
                          : "err · retry"}
                      </span>
                    </span>
                  </footer>

                  {!inactive && (
                    <div className="loop-node-ports">
                      <button
                        type="button"
                        className="loop-port port-success"
                        disabled={busy}
                        onPointerDown={(event) =>
                          startPortConnect(event, step, "success")
                        }
                        onClick={(event) => event.stopPropagation()}
                        title="Drag to another card to set Success route (or Orchestrator to reset)"
                      >
                        <span className="loop-port-dot" aria-hidden="true" />
                        ok →
                      </button>
                      <button
                        type="button"
                        className="loop-port port-error"
                        disabled={busy}
                        onPointerDown={(event) =>
                          startPortConnect(event, step, "error")
                        }
                        onClick={(event) => event.stopPropagation()}
                        title="Drag to another card to set Error route (or Orchestrator to reset)"
                      >
                        <span className="loop-port-dot" aria-hidden="true" />
                        err →
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>

          {steps.length === 0 && (
            <p className="loop-empty">
              Drag an agent from the sidebar onto this canvas to add your first
              step.
            </p>
          )}
          </div>
        </div>
      </div>
    </div>
  );
}

function LoopSettings({ loop, busy, onSave, onDelete }) {
  const [description, setDescription] = useState(loop.description || "");
  const [systemPrompt, setSystemPrompt] = useState(loop.systemPrompt || "");
  const [queue, setQueue] = useState(loop.queue || "");
  const [deadLetter, setDeadLetter] = useState(loop.deadLetterQueue || "");
  const [maxAttempts, setMaxAttempts] = useState(String(loop.maxAttempts ?? 3));
  const [drainSettle, setDrainSettle] = useState(
    loop.drainSettleMs == null ? "" : String(loop.drainSettleMs),
  );
  const [drainTimeout, setDrainTimeout] = useState(
    loop.drainTimeoutMs == null ? "" : String(loop.drainTimeoutMs),
  );
  const [startTaskConsumer, setStartTaskConsumer] = useState(
    Boolean(loop.startTaskConsumer),
  );
  const [active, setActive] = useState(loop.active !== false);
  const [formError, setFormError] = useState("");

  async function submit(event) {
    event.preventDefault();
    setFormError("");
    if (!systemPrompt.trim()) {
      setFormError("The loop system prompt must not be blank.");
      return;
    }
    await onSave({
      description: description.trim(),
      system_prompt: systemPrompt.trim(),
      queue: queue.trim(),
      dead_letter_queue: deadLetter.trim(),
      max_attempts: Math.max(1, Number(maxAttempts) || 1),
      drain_settle_ms: numberOrNull(drainSettle),
      drain_timeout_ms: numberOrNull(drainTimeout),
      start_task_consumer: startTaskConsumer,
      active,
    });
  }

  return (
    <section className="loop-inspector-card">
      <div className="card-head">
        <span className={`badge ${active ? "badge-on" : "badge-off"}`}>
          {active ? "Active" : "Inactive"}
        </span>
      </div>
      <p className="muted mono">{loop.name}</p>
      <form className="admin-form loop-settings-form" onSubmit={submit}>
        <label>
          Description
          <textarea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="What this loop builds"
          />
        </label>
        <label>
          System prompt
          <textarea
            className="prompt"
            value={systemPrompt}
            onChange={(event) => setSystemPrompt(event.target.value)}
          />
        </label>
        <div className="form-row">
          <label>
            Queue
            <input
              type="text"
              value={queue}
              onChange={(event) => setQueue(event.target.value)}
              spellCheck={false}
            />
          </label>
          <label>
            Dead-letter queue
            <input
              type="text"
              value={deadLetter}
              onChange={(event) => setDeadLetter(event.target.value)}
              spellCheck={false}
            />
          </label>
        </div>
        <div className="form-row">
          <label>
            Max attempts
            <input
              type="number"
              min="1"
              value={maxAttempts}
              onChange={(event) => setMaxAttempts(event.target.value)}
            />
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={active}
              onChange={(event) => setActive(event.target.checked)}
            />
            Loop active
          </label>
        </div>
        <fieldset className="loop-drain-fieldset">
          <legend>Drain settings</legend>
          <div className="form-row">
            <label>
              Drain settle (ms)
              <input
                type="number"
                min="0"
                value={drainSettle}
                onChange={(event) => setDrainSettle(event.target.value)}
                placeholder="Use loop default"
              />
            </label>
            <label>
              Drain timeout (ms)
              <input
                type="number"
                min="0"
                value={drainTimeout}
                onChange={(event) => setDrainTimeout(event.target.value)}
                placeholder="0 = wait indefinitely"
              />
            </label>
          </div>
          <label className="check-row">
            <input
              type="checkbox"
              checked={startTaskConsumer}
              onChange={(event) => setStartTaskConsumer(event.target.checked)}
            />
            Start in-process task consumer
          </label>
        </fieldset>
        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            Save loop
          </button>
          <button
            type="button"
            className="mini danger"
            disabled={busy}
            onClick={onDelete}
          >
            Delete loop
          </button>
        </div>
      </form>
    </section>
  );
}

function StepInspector({ step, steps, agents, busy, onSave, onDelete }) {
  const [name, setName] = useState(step.name || "");
  const [agentName, setAgentName] = useState(step.agentName || "");
  const [role, setRole] = useState(roleValue(step.role));
  const [stepOrder, setStepOrder] = useState(String(step.stepOrder ?? 0));
  const [instruction, setInstruction] = useState(step.instruction || "");
  const [targetFile, setTargetFile] = useState(step.targetFile || "");
  const [specFile, setSpecFile] = useState(step.specFile || "");
  const [onSuccessNext, setOnSuccessNext] = useState(
    step.onSuccessNext || "",
  );
  const [onErrorNext, setOnErrorNext] = useState(step.onErrorNext || "");
  const [drainBefore, setDrainBefore] = useState(Boolean(step.drainBefore));
  const [finalStep, setFinalStep] = useState(Boolean(step.finalStep));
  const [active, setActive] = useState(step.active !== false);
  const [formError, setFormError] = useState("");

  const linkOptions = steps.filter(
    (candidate) =>
      candidate.stepKey !== step.stepKey && candidate.active !== false,
  );
  const knownSuccess = linkOptions.some(
    (candidate) => candidate.stepKey === onSuccessNext,
  );
  const knownError = linkOptions.some(
    (candidate) => candidate.stepKey === onErrorNext,
  );

  async function submit(event) {
    event.preventDefault();
    setFormError("");
    if (!agentName.trim()) {
      setFormError("An agent name is required.");
      return;
    }
    const order = Number(stepOrder);
    if (!Number.isInteger(order) || order < 0) {
      setFormError("Step order must be a non-negative integer.");
      return;
    }
    await onSave(step, {
      name: name.trim(),
      agent_name: agentName.trim(),
      role,
      step_order: order,
      instruction: instruction.trim(),
      target_file: targetFile.trim(),
      spec_file: specFile.trim(),
      on_success_next: onSuccessNext,
      on_error_next: onErrorNext,
      drain_before: drainBefore,
      final_step: finalStep,
      active,
    });
  }

  return (
    <section className="loop-inspector-card">
      <div className="card-head">
        <h3>Step</h3>
      </div>
      <p className="muted mono">#{step.stepKey}</p>
      <form className="admin-form" onSubmit={submit}>
        <datalist id="loop-agent-names">
          {agents.map((agent) => (
            <option key={agent.id ?? agent.beanName} value={agent.beanName} />
          ))}
        </datalist>
        <label>
          Name
          <input
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label>
          Agent
          <input
            type="text"
            list="loop-agent-names"
            value={agentName}
            onChange={(event) => setAgentName(event.target.value)}
            spellCheck={false}
          />
        </label>
        <div className="form-row">
          <label>
            Role
            <select
              value={role}
              onChange={(event) => setRole(event.target.value)}
            >
              <option value="orchestrator">Orchestrator</option>
              <option value="agent">Agent</option>
              <option value="sub_agent">Sub agent</option>
            </select>
          </label>
          <label>
            Step order
            <input
              type="number"
              min="0"
              value={stepOrder}
              onChange={(event) => setStepOrder(event.target.value)}
            />
          </label>
        </div>
        <label>
          Instruction
          <textarea
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            placeholder="What this agent should do in this step…"
          />
        </label>
        <div className="form-row">
          <label>
            Target file
            <input
              type="text"
              value={targetFile}
              onChange={(event) => setTargetFile(event.target.value)}
              spellCheck={false}
            />
          </label>
          <label>
            Spec file
            <input
              type="text"
              value={specFile}
              onChange={(event) => setSpecFile(event.target.value)}
              spellCheck={false}
            />
          </label>
        </div>
        <label>
          On success
          <select
            value={onSuccessNext}
            onChange={(event) => setOnSuccessNext(event.target.value)}
          >
            <option value="">Next step in order (default)</option>
            {linkOptions.map((candidate) => (
              <option key={candidate.stepKey} value={candidate.stepKey}>
                {candidate.stepKey} · {stepTitle(candidate)}
              </option>
            ))}
            {onSuccessNext && !knownSuccess && (
              <option value={onSuccessNext}>
                {onSuccessNext} · inactive or missing step
              </option>
            )}
          </select>
        </label>
        <label>
          On failure
          <select
            value={onErrorNext}
            onChange={(event) => setOnErrorNext(event.target.value)}
          >
            <option value="">Retry this step (default)</option>
            {linkOptions.map((candidate) => (
              <option key={candidate.stepKey} value={candidate.stepKey}>
                {candidate.stepKey} · {stepTitle(candidate)}
              </option>
            ))}
            {onErrorNext && !knownError && (
              <option value={onErrorNext}>
                {onErrorNext} · inactive or missing step
              </option>
            )}
          </select>
        </label>
        <p className="muted loop-hint">
          A success route wins over “final”; a failure route skips the automatic
          retry.
        </p>
        <div className="form-row">
          <label className="check-row">
            <input
              type="checkbox"
              checked={finalStep}
              onChange={(event) => setFinalStep(event.target.checked)}
            />
            Final step
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={active}
              onChange={(event) => setActive(event.target.checked)}
            />
            Step active
          </label>
        </div>
        <label className="check-row">
          <input
            type="checkbox"
            checked={drainBefore}
            onChange={(event) => setDrainBefore(event.target.checked)}
          />
          Drain task queue before running
        </label>
        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            Save step
          </button>
          <button
            type="button"
            className="mini danger"
            disabled={busy}
            onClick={onDelete}
          >
            Delete step
          </button>
        </div>
      </form>
    </section>
  );
}

function QuickInspector({
  loop,
  step,
  steps,
  busy,
  onSelectStep,
  onConnect,
  onClearSingleConnection,
  onOpenStepModal,
  onOpenLoopSettings,
  onRemoveStep,
}) {
  if (!step) {
    const activeList = steps.filter((s) => s.active !== false);
    return (
      <aside className="loop-inspector" aria-label="Loop inspector">
        <div className="loop-inspector-card">
          <div className="card-head">
            <h3>Loop overview</h3>
            <span
              className={`badge ${loop.active !== false ? "badge-on" : "badge-off"}`}
            >
              {loop.active !== false ? "Active" : "Inactive"}
            </span>
          </div>
          <p className="muted mono">{loop.name}</p>
          {loop.description && <p className="inspector-desc">{loop.description}</p>}
          <dl className="inspector-meta">
            <div>
              <dt>Queue</dt>
              <dd className="mono">{loop.queue || "Default"}</dd>
            </div>
            <div>
              <dt>Max attempts</dt>
              <dd className="tabular">{loop.maxAttempts ?? 3}</dd>
            </div>
            <div>
              <dt>Active steps</dt>
              <dd className="tabular">{activeList.length}</dd>
            </div>
          </dl>
          <div className="inspector-section">
            <h4>Execution order</h4>
            {steps.length === 0 ? (
              <p className="muted">No steps yet.</p>
            ) : (
              <ol className="inspector-step-list">
                {steps.map((candidate) => (
                  <li key={candidate.stepKey}>
                    <button
                      type="button"
                      className="inspector-step-btn"
                      onClick={() => onSelectStep(candidate.stepKey)}
                    >
                      <span className="tabular muted">{candidate.stepOrder}.</span>
                      <span>{stepTitle(candidate)}</span>
                    </button>
                  </li>
                ))}
              </ol>
            )}
          </div>
          <div className="form-actions">
            <button
              type="button"
              className="primary"
              onClick={onOpenLoopSettings}
            >
              Edit loop settings
            </button>
          </div>
        </div>
      </aside>
    );
  }

  const linkOptions = steps.filter(
    (candidate) =>
      candidate.stepKey !== step.stepKey && candidate.active !== false,
  );

  return (
    <aside className="loop-inspector" aria-label="Step inspector">
      <div className="loop-inspector-card">
        <div className="card-head">
          <h3>{stepTitle(step)}</h3>
          <span className={`loop-role role-${roleValue(step.role)}`}>
            {roleLabel(step.role)}
          </span>
        </div>
        <p className="muted mono">
          #{step.stepKey} · {step.agentName}
        </p>

        {step.instruction && (
          <p className="inspector-desc">{step.instruction}</p>
        )}

        <div className="inspector-section">
          <h4>Connections</h4>
          <label className="inspector-field">
            On success
            <div className="inspector-route-row">
              <select
                value={step.onSuccessNext || ""}
                disabled={busy || step.active === false}
                onChange={(event) => {
                  const val = event.target.value;
                  if (val) onConnect(step.stepKey, val, "success");
                  else onClearSingleConnection(step.stepKey, "success");
                }}
              >
                <option value="">Next in order (default)</option>
                {linkOptions.map((candidate) => (
                  <option key={candidate.stepKey} value={candidate.stepKey}>
                    {candidate.stepKey} · {stepTitle(candidate)}
                  </option>
                ))}
              </select>
              {step.onSuccessNext && (
                <button
                  type="button"
                  className="mini"
                  disabled={busy}
                  onClick={() =>
                    onClearSingleConnection(step.stepKey, "success")
                  }
                >
                  Clear
                </button>
              )}
            </div>
          </label>

          <label className="inspector-field">
            On failure
            <div className="inspector-route-row">
              <select
                value={step.onErrorNext || ""}
                disabled={busy || step.active === false}
                onChange={(event) => {
                  const val = event.target.value;
                  if (val) onConnect(step.stepKey, val, "error");
                  else onClearSingleConnection(step.stepKey, "error");
                }}
              >
                <option value="">Retry step (default)</option>
                {linkOptions.map((candidate) => (
                  <option key={candidate.stepKey} value={candidate.stepKey}>
                    {candidate.stepKey} · {stepTitle(candidate)}
                  </option>
                ))}
              </select>
              {step.onErrorNext && (
                <button
                  type="button"
                  className="mini"
                  disabled={busy}
                  onClick={() => onClearSingleConnection(step.stepKey, "error")}
                >
                  Clear
                </button>
              )}
            </div>
          </label>
        </div>

        <dl className="inspector-meta">
          <div>
            <dt>Order</dt>
            <dd className="tabular">{step.stepOrder}</dd>
          </div>
          <div>
            <dt>Target</dt>
            <dd className="mono">{step.targetFile || "—"}</dd>
          </div>
          <div>
            <dt>Spec</dt>
            <dd className="mono">{step.specFile || "—"}</dd>
          </div>
        </dl>

        <div className="form-actions">
          <button type="button" className="primary" onClick={onOpenStepModal}>
            Edit step
          </button>
          <button
            type="button"
            className="mini danger"
            disabled={busy}
            onClick={() => onRemoveStep(step)}
          >
            Delete
          </button>
        </div>
      </div>
    </aside>
  );
}

export default function LoopPage({
  apiBase,
  health,
  sidebarCollapsed = false,
}) {
  const [loops, setLoops] = useState([]);
  const [agents, setAgents] = useState([]);
  const [status, setStatus] = useState("loading");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [selectedName, setSelectedName] = useState("");
  const [steps, setSteps] = useState([]);
  const [stepsLoading, setStepsLoading] = useState(false);
  const [selectedStepKey, setSelectedStepKey] = useState(null);
  const [showLoopSettings, setShowLoopSettings] = useState(false);
  const [showStepModal, setShowStepModal] = useState(false);
  const [draggingAgentName, setDraggingAgentName] = useState(null);
  const [pendingPlacement, setPendingPlacement] = useState(null);
  const [sandboxMode, setSandboxMode] = useState(false);
  const [sandboxStepsByLoop, setSandboxStepsByLoop] = useState({});

  const loadRef = useRef(0);
  const stepsRef = useRef(0);

  const selectedLoop = loops.find((loop) => loop.name === selectedName) || null;
  const selectedStep =
    steps.find((step) => step.stepKey === selectedStepKey) || null;

  const load = useCallback(async () => {
    const requestId = ++loadRef.current;
    const [loopResult, agentResult] = await Promise.allSettled([
      listLoops(apiBase),
      listManagedAgents(apiBase),
    ]);
    if (requestId !== loadRef.current) return;

    if (agentResult.status === "fulfilled") {
      setAgents(asArray(agentResult.value));
    } else {
      setAgents([]);
    }

    if (loopResult.status === "rejected") {
      const missing = isMissingApi(loopResult.reason);
      setStatus(missing ? "unavailable" : "unreachable");
      setError(missing ? "" : errorText(loopResult.reason));
      setLoops([]);
      return;
    }

    const list = asArray(loopResult.value)
      .slice()
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    setSandboxMode(false);
    setLoops(list);
    setStatus("ready");
    setError("");
    setSelectedName((previous) => {
      if (previous && list.some((loop) => loop.name === previous)) {
        return previous;
      }
      const saved = readSavedLoop(apiBase);
      if (saved && list.some((loop) => loop.name === saved)) return saved;
      return list[0]?.name || "";
    });
  }, [apiBase]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await Promise.resolve();
      if (!cancelled) await load();
    })();
    return () => {
      cancelled = true;
      loadRef.current += 1;
    };
  }, [load]);

  useEffect(() => {
    if (sandboxMode) {
      return undefined;
    }
    const requestId = ++stepsRef.current;
    let cancelled = false;
    (async () => {
      await Promise.resolve();
      if (cancelled || requestId !== stepsRef.current) return;
      if (!selectedName) {
        setSteps([]);
        setSelectedStepKey(null);
        setStepsLoading(false);
        return;
      }
      setStepsLoading(true);
      try {
        const rows = await listLoopSteps(apiBase, selectedName);
        if (cancelled || requestId !== stepsRef.current) return;
        const nextSteps = orderedSteps(rows);
        setSteps(nextSteps);
        setSelectedStepKey((previous) =>
          nextSteps.some((step) => step.stepKey === previous) ? previous : null,
        );
      } catch (err) {
        if (cancelled || requestId !== stepsRef.current) return;
        setSteps([]);
        if (!isMissingApi(err)) setError(errorText(err));
      } finally {
        if (!cancelled && requestId === stepsRef.current) {
          setStepsLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      stepsRef.current += 1;
    };
  }, [apiBase, selectedName, sandboxMode]);

  function refresh() {
    setSandboxMode(false);
    setStatus("loading");
    setError("");
    setNotice("");
    void load();
  }

  function enterSandboxPreview() {
    setSandboxMode(true);
    setAgents(SAMPLE_AGENTS);
    setLoops(SAMPLE_LOOPS);
    setSandboxStepsByLoop({
      [SAMPLE_LOOPS[0].name]: SAMPLE_STEPS,
    });
    setSteps(orderedSteps(SAMPLE_STEPS));
    setStepsLoading(false);
    setSelectedName(SAMPLE_LOOPS[0].name);
    setSelectedStepKey(null);
    setStatus("ready");
    setError("");
    setNotice("Interactive preview loaded. Drag ports or cards to test connections.");
  }

  function selectLoop(name) {
    if (name === selectedName) return;
    setSelectedStepKey(null);
    setSelectedName(name);
    setError("");
    setNotice("");
    if (sandboxMode) {
      setSteps(orderedSteps(sandboxStepsByLoop[name] || []));
    } else {
      saveSavedLoop(apiBase, name);
    }
  }

  async function runMutation(action, message) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const value = await action();
      setNotice(message);
      return { ok: true, value };
    } catch (err) {
      setError(errorText(err));
      return { ok: false, value: null };
    } finally {
      setBusy(false);
    }
  }

  async function createNewLoop(payload) {
    if (sandboxMode) {
      const created = {
        name: payload.name,
        description: payload.description || "",
        systemPrompt: payload.system_prompt,
        queue: payload.queue || "",
        deadLetterQueue: payload.dead_letter_queue || "",
        maxAttempts: payload.max_attempts ?? 3,
        drainSettleMs: payload.drain_settle_ms ?? null,
        drainTimeoutMs: payload.drain_timeout_ms ?? null,
        startTaskConsumer: Boolean(payload.start_task_consumer),
        active: true,
      };
      setLoops((prev) =>
        [...prev.filter((l) => l.name !== created.name), created].sort((a, b) =>
          String(a.name).localeCompare(String(b.name)),
        ),
      );
      setSandboxStepsByLoop((prev) => ({ ...prev, [created.name]: [] }));
      setSelectedStepKey(null);
      setSelectedName(created.name);
      setNotice("Loop created in preview.");
      return true;
    }

    const result = await runMutation(
      () => createLoop(apiBase, payload),
      "Loop created.",
    );
    if (!result.ok || !result.value) return false;
    const created = result.value;
    setLoops((previous) =>
      [...previous.filter((loop) => loop.name !== created.name), created].sort(
        (a, b) => String(a.name).localeCompare(String(b.name)),
      ),
    );
    setSelectedStepKey(null);
    setSelectedName(created.name);
    saveSavedLoop(apiBase, created.name);
    return true;
  }

  async function saveLoop(payload) {
    if (!selectedLoop) return false;
    if (sandboxMode) {
      const updated = {
        ...selectedLoop,
        description: payload.description,
        systemPrompt: payload.system_prompt,
        queue: payload.queue,
        deadLetterQueue: payload.dead_letter_queue,
        maxAttempts: payload.max_attempts,
        drainSettleMs: payload.drain_settle_ms,
        drainTimeoutMs: payload.drain_timeout_ms,
        startTaskConsumer: payload.start_task_consumer,
        active: payload.active,
      };
      setLoops((prev) =>
        prev.map((l) => (l.name === updated.name ? updated : l)),
      );
      setNotice("Loop saved.");
      return true;
    }

    const result = await runMutation(
      () => updateLoop(apiBase, selectedLoop.name, payload),
      "Loop saved.",
    );
    if (!result.ok || !result.value) return false;
    setLoops((previous) =>
      previous.map((loop) =>
        loop.name === result.value.name ? result.value : loop,
      ),
    );
    return true;
  }

  async function removeLoop() {
    if (!selectedLoop) return;
    if (
      !window.confirm(
        `Delete loop "${selectedLoop.name}" and all of its steps? This cannot be undone.`,
      )
    ) {
      return;
    }
    if (sandboxMode) {
      const remaining = loops.filter((l) => l.name !== selectedLoop.name);
      setLoops(remaining);
      setSelectedStepKey(null);
      setSelectedName(remaining[0]?.name || "");
      setShowLoopSettings(false);
      setNotice("Loop deleted.");
      return;
    }

    const result = await runMutation(
      () => deleteLoop(apiBase, selectedLoop.name),
      "Loop deleted.",
    );
    if (!result.ok) return;
    const remaining = loops.filter((loop) => loop.name !== selectedLoop.name);
    setLoops(remaining);
    setSteps([]);
    setSelectedStepKey(null);
    setSelectedName(remaining[0]?.name || "");
    if (remaining[0]) saveSavedLoop(apiBase, remaining[0].name);
  }

  async function saveStep(step, payload) {
    if (!selectedLoop) return false;
    if (sandboxMode) {
      const updated = {
        ...step,
        name: payload.name,
        agentName: payload.agent_name,
        role: payload.role,
        stepOrder: payload.step_order,
        instruction: payload.instruction,
        targetFile: payload.target_file,
        specFile: payload.spec_file,
        onSuccessNext: payload.on_success_next,
        onErrorNext: payload.on_error_next,
        drainBefore: payload.drain_before,
        finalStep: payload.final_step,
        active: payload.active,
      };
      const next = orderedSteps(
        (sandboxStepsByLoop[selectedLoop.name] || []).map((c) =>
          c.stepKey === step.stepKey ? updated : c,
        ),
      );
      setSandboxStepsByLoop((prev) => ({ ...prev, [selectedLoop.name]: next }));
      setSteps(next);
      setNotice("Step saved.");
      return true;
    }

    const result = await runMutation(
      () => updateLoopStep(apiBase, selectedLoop.name, step.stepKey, payload),
      "Step saved.",
    );
    if (!result.ok || !result.value) return false;
    const updated = result.value;
    setSteps((previous) =>
      previous
        .map((candidate) =>
          candidate.stepKey === step.stepKey ? updated : candidate,
        )
        .sort(compareSteps),
    );
    return true;
  }

  async function removeStep(step) {
    if (!selectedLoop) return;
    if (
      !window.confirm(
        `Remove step "${stepTitle(step)}" from "${selectedLoop.name}"?`,
      )
    ) {
      return;
    }
    if (sandboxMode) {
      const next = (sandboxStepsByLoop[selectedLoop.name] || []).filter(
        (c) => c.stepKey !== step.stepKey,
      );
      setSandboxStepsByLoop((prev) => ({ ...prev, [selectedLoop.name]: next }));
      setSteps(next);
      setSelectedStepKey(null);
      setNotice("Step removed.");
      return;
    }

    const result = await runMutation(
      () => deleteLoopStep(apiBase, selectedLoop.name, step.stepKey),
      "Step removed.",
    );
    if (!result.ok) return;
    setSteps((previous) =>
      previous.filter((candidate) => candidate.stepKey !== step.stepKey),
    );
    setSelectedStepKey(null);
  }

  async function addStepFromAgent(agentName, position = null) {
    if (!selectedLoop || busy) return;
    const order =
      steps.reduce(
        (highest, step) => Math.max(highest, Number(step.stepOrder) || 0),
        0,
      ) + 1;
    const key = uniqueStepKey(agentName, steps);

    if (sandboxMode) {
      const created = {
        stepKey: key,
        name: stepTitleFor(agentName),
        agentName,
        role: "agent",
        stepOrder: order,
        instruction: "",
        targetFile: "",
        specFile: "",
        onSuccessNext: "",
        onErrorNext: "",
        drainBefore: false,
        finalStep: false,
        active: true,
      };
      const next = orderedSteps([
        ...(sandboxStepsByLoop[selectedLoop.name] || []),
        created,
      ]);
      setPendingPlacement({ stepKey: created.stepKey, position });
      setSandboxStepsByLoop((prev) => ({ ...prev, [selectedLoop.name]: next }));
      setSteps(next);
      setSelectedStepKey(created.stepKey);
      setNotice(`${agentName} added to the loop.`);
      return;
    }

    const result = await runMutation(
      () =>
        addLoopStep(apiBase, selectedLoop.name, {
          step_key: key,
          name: stepTitleFor(agentName),
          agent_name: agentName,
          role: "agent",
          step_order: order,
          on_success_next: null,
          on_error_next: null,
          drain_before: false,
          final_step: false,
        }),
      `${agentName} added to the loop.`,
    );
    if (!result.ok || !result.value) return;
    const created = result.value;
    setPendingPlacement({ stepKey: created.stepKey, position });
    setSteps((previous) => orderedSteps([...previous, created]));
    setSelectedStepKey(created.stepKey);
  }

  async function connectSteps(sourceKey, targetKey, route) {
    if (!selectedLoop || busy) return;
    const source = steps.find((step) => step.stepKey === sourceKey);
    const field = route === "error" ? "onErrorNext" : "onSuccessNext";
    const payloadKey = route === "error" ? "on_error_next" : "on_success_next";
    if (!source || source[field] === targetKey) return;

    if (sandboxMode) {
      const updated = { ...source, [field]: targetKey };
      const next = (sandboxStepsByLoop[selectedLoop.name] || []).map((c) =>
        c.stepKey === sourceKey ? updated : c,
      );
      setSandboxStepsByLoop((prev) => ({ ...prev, [selectedLoop.name]: next }));
      setSteps(next);
      setNotice(
        `${stepTitle(source)} now hands off to ${targetKey} ${
          route === "error" ? "after a failure" : "on success"
        }.`,
      );
      return;
    }

    const result = await runMutation(
      () =>
        updateLoopStep(apiBase, selectedLoop.name, sourceKey, {
          [payloadKey]: targetKey,
        }),
      `${stepTitle(source)} now hands off to ${targetKey} ${
        route === "error" ? "after a failure" : "on success"
      }.`,
    );
    if (!result.ok || !result.value) return;
    const updated = result.value;
    setSteps((previous) =>
      previous.map((candidate) =>
        candidate.stepKey === sourceKey ? updated : candidate,
      ),
    );
  }

  async function clearSingleConnection(sourceKey, route) {
    if (!selectedLoop || busy) return;
    const source = steps.find((step) => step.stepKey === sourceKey);
    const field = route === "error" ? "onErrorNext" : "onSuccessNext";
    const payloadKey = route === "error" ? "on_error_next" : "on_success_next";
    if (!source || !source[field]) return;

    if (sandboxMode) {
      const updated = { ...source, [field]: "" };
      const next = (sandboxStepsByLoop[selectedLoop.name] || []).map((c) =>
        c.stepKey === sourceKey ? updated : c,
      );
      setSandboxStepsByLoop((prev) => ({ ...prev, [selectedLoop.name]: next }));
      setSteps(next);
      setNotice(
        `Cleared ${route} route on ${stepTitle(source)}.`,
      );
      return;
    }

    const result = await runMutation(
      () =>
        updateLoopStep(apiBase, selectedLoop.name, sourceKey, {
          [payloadKey]: "",
        }),
      `Cleared ${route} route on ${stepTitle(source)}.`,
    );
    if (!result.ok || !result.value) return;
    const updated = result.value;
    setSteps((previous) =>
      previous.map((candidate) =>
        candidate.stepKey === sourceKey ? updated : candidate,
      ),
    );
  }

  async function clearConnection(sourceKey) {
    if (!selectedLoop || busy) return;
    const source = steps.find((step) => step.stepKey === sourceKey);
    if (!source || (!source.onSuccessNext && !source.onErrorNext)) return;

    if (sandboxMode) {
      const updated = { ...source, onSuccessNext: "", onErrorNext: "" };
      const next = (sandboxStepsByLoop[selectedLoop.name] || []).map((c) =>
        c.stepKey === sourceKey ? updated : c,
      );
      setSandboxStepsByLoop((prev) => ({ ...prev, [selectedLoop.name]: next }));
      setSteps(next);
      setNotice(`${stepTitle(source)} now uses the default routing.`);
      return;
    }

    const result = await runMutation(
      () =>
        updateLoopStep(apiBase, selectedLoop.name, sourceKey, {
          on_success_next: "",
          on_error_next: "",
        }),
      `${stepTitle(source)} now uses the default routing.`,
    );
    if (!result.ok || !result.value) return;
    const updated = result.value;
    setSteps((previous) =>
      previous.map((candidate) =>
        candidate.stepKey === sourceKey ? updated : candidate,
      ),
    );
    if (updated.onSuccessNext || updated.onErrorNext) {
      setNotice("");
      setError(
        "The backend kept the previous routes. Clearing connections needs the success/error route API.",
      );
    }
  }

  const activeStepCount = steps.filter((step) => step.active !== false).length;

  return (
    <div className={`loop-shell ${sidebarCollapsed ? "is-sidebar-collapsed" : ""}`}>
      <aside className="loop-sidebar" aria-label="Agentic loops and agents">
        <h2>Agentic loops</h2>
        <p className="side-note">
          The orchestrator runs steps in order unless a step defines a success
          or error route.
        </p>
        {status === "ready" && loops.length > 0 && (
          <label className="loop-picker-label">
            Loop
            <select
              className="loop-picker"
              value={selectedName}
              onChange={(event) => selectLoop(event.target.value)}
            >
              {loops.map((loop) => (
                <option key={loop.name} value={loop.name}>
                  {loop.name}
                  {loop.active === false ? " (inactive)" : ""}
                </option>
              ))}
            </select>
          </label>
        )}
        <NewLoopForm busy={busy} onCreate={createNewLoop} />
        <AgentPalette
          agents={agents}
          busy={busy}
          onAdd={(agentName) => void addStepFromAgent(agentName)}
          onDragAgentStart={setDraggingAgentName}
          onDragAgentEnd={() => setDraggingAgentName(null)}
        />
        <div className="side-note loop-legend">
          <p>
            <span className="legend-line success" aria-hidden="true" /> Success
            route
          </p>
          <p>
            <span className="legend-line error" aria-hidden="true" /> Error route
          </p>
          <p>
            <span className="legend-line dashed" aria-hidden="true" />{" "}
            Orchestrator order
          </p>
          <p className="loop-legend-hint">
            Drag ports (ok → / err →) or cards to wire routes · Shift-drag for
            error · Drag ⠿ to reposition
          </p>
        </div>
        <p className={`side-note admin-health health-${health.state}`}>
          <span
            className={`dot dot-${health.state}`}
            aria-label={`API ${health.state}`}
          />
          {sandboxMode
            ? "Preview mode"
            : health.state === "ok"
              ? "Connected"
              : health.state === "checking"
                ? "Checking API…"
                : "API unreachable"}
        </p>
        <button
          type="button"
          className="mini"
          onClick={refresh}
          disabled={busy || status === "loading"}
        >
          {sandboxMode ? "Reconnect API" : "Refresh"}
        </button>
      </aside>

      <main className="loop-main">
        <header className="admin-header loop-main-header">
          <div>
            <h1>{selectedLoop ? selectedLoop.name : "Agentic loops"}</h1>
            <p className="subtitle">
              {selectedLoop
                ? selectedLoop.description ||
                  "Wire success and error routes between steps, or drag ⠿ to arrange the canvas."
                : "Configured flows that the central orchestrator runs."}
            </p>
            {selectedLoop && (
              <p className="context tabular">
                {activeStepCount} active step{activeStepCount === 1 ? "" : "s"} ·{" "}
                {steps.length} total
                {sandboxMode ? " · Local preview" : ""}
              </p>
            )}
          </div>
          {selectedLoop && (
            <div className="loop-header-actions">
              <button
                type="button"
                className="primary"
                onClick={() => setShowLoopSettings(true)}
              >
                Loop settings
              </button>
            </div>
          )}
        </header>

        {notice && (
          <p className="notice" role="status">
            {notice}
          </p>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        {status === "loading" && <p className="muted">Loading loops…</p>}

        {status === "unavailable" && (
          <div className="admin-unavailable">
            <h2>Agentic loop API unavailable</h2>
            <p>
              This backend does not expose <code>/api/v1/loops</code>. Connect
              a Zenith backend with the configured-loop API, or preview the
              interactive flow editor locally.
            </p>
            <div className="form-actions">
              <button type="button" className="primary" onClick={refresh}>
                Retry
              </button>
              <button
                type="button"
                className="ghost"
                onClick={enterSandboxPreview}
              >
                Preview interactive canvas
              </button>
            </div>
          </div>
        )}

        {status === "unreachable" && (
          <div className="admin-unavailable">
            <h2>Could not reach the API</h2>
            <p>
              Check the API base and verify that the backend is running, or
              explore the interactive loop canvas with a sample workflow.
            </p>
            <div className="form-actions">
              <button type="button" className="primary" onClick={refresh}>
                Retry
              </button>
              <button
                type="button"
                className="ghost"
                onClick={enterSandboxPreview}
              >
                Preview interactive canvas
              </button>
            </div>
          </div>
        )}

        {status === "ready" && loops.length === 0 && (
          <div className="admin-unavailable">
            <h2>No agentic loops yet</h2>
            <p>
              Create a loop in the sidebar, then drag agents onto the canvas to
              map the steps the orchestrator should run.
            </p>
          </div>
        )}

        {status === "ready" && selectedLoop && stepsLoading && (
          <p className="muted">Loading steps…</p>
        )}

        {status === "ready" && selectedLoop && !stepsLoading && (
          <>
            <div className="loop-layout">
              <LoopGraph
                key={selectedLoop.name}
                loop={selectedLoop}
                steps={steps}
                busy={busy}
                selectedStepKey={selectedStepKey}
                draggingAgentName={draggingAgentName}
                pendingPlacement={pendingPlacement}
                onClearPendingPlacement={() => setPendingPlacement(null)}
                onSelectStep={setSelectedStepKey}
                onEditStep={(key) => {
                  setSelectedStepKey(key);
                  setShowStepModal(true);
                }}
                onSelectLoop={() => setSelectedStepKey(null)}
                onConnect={(sourceKey, targetKey, route) =>
                  void connectSteps(sourceKey, targetKey, route)
                }
                onClearConnection={(sourceKey) =>
                  void clearConnection(sourceKey)
                }
                onClearSingleConnection={(sourceKey, route) =>
                  void clearSingleConnection(sourceKey, route)
                }
                onAddAgent={(agentName, position) =>
                  void addStepFromAgent(agentName, position)
                }
              />
              <QuickInspector
                loop={selectedLoop}
                step={selectedStep}
                steps={steps}
                busy={busy}
                onSelectStep={setSelectedStepKey}
                onConnect={(sourceKey, targetKey, route) =>
                  void connectSteps(sourceKey, targetKey, route)
                }
                onClearSingleConnection={(sourceKey, route) =>
                  void clearSingleConnection(sourceKey, route)
                }
                onOpenStepModal={() => setShowStepModal(true)}
                onOpenLoopSettings={() => setShowLoopSettings(true)}
                onRemoveStep={(step) => void removeStep(step)}
              />
            </div>
            {showLoopSettings && selectedLoop && (
              <div
                className="loop-modal-backdrop"
                onClick={() => setShowLoopSettings(false)}
              >
                <div
                  className="loop-modal"
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="loop-modal-head">
                    <div>
                      <h3>Loop settings</h3>
                      <p className="muted mono loop-modal-subtitle">
                        {selectedLoop.name}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="mini"
                      onClick={() => setShowLoopSettings(false)}
                    >
                      Close
                    </button>
                  </div>
                  <LoopSettings
                    key={`${selectedLoop.name}-${selectedLoop.updatedAt || ""}`}
                    loop={selectedLoop}
                    busy={busy}
                    onSave={async (payload) => {
                      const ok = await saveLoop(payload);
                      if (ok) setShowLoopSettings(false);
                      return ok;
                    }}
                    onDelete={() => void removeLoop()}
                  />
                </div>
              </div>
            )}
            {showStepModal && selectedStep && (
              <div
                className="loop-modal-backdrop"
                onClick={() => setShowStepModal(false)}
              >
                <div
                  className="loop-modal"
                  role="dialog"
                  aria-modal="true"
                  aria-label={`Step ${stepTitle(selectedStep)}`}
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="loop-modal-head">
                    <div>
                      <h3>Step settings</h3>
                      <p className="muted mono loop-modal-subtitle">
                        #{selectedStep.stepKey} · {selectedStep.agentName}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="mini"
                      onClick={() => setShowStepModal(false)}
                    >
                      Close
                    </button>
                  </div>
                  <StepInspector
                    key={selectedStep.stepKey}
                    step={selectedStep}
                    steps={steps}
                    agents={agents}
                    busy={busy}
                    onSave={async (step, payload) => {
                      const ok = await saveStep(step, payload);
                      if (ok) setShowStepModal(false);
                      return ok;
                    }}
                    onDelete={() => {
                      void removeStep(selectedStep);
                      setShowStepModal(false);
                    }}
                  />
                </div>
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
