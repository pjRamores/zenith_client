import { useCallback, useEffect, useRef, useState } from "react";
import {
  cloneLoop as cloneLoopOnApi,
  createLoop,
  deleteLoop,
  getClientId,
  getLoopLayout,
  listLlmInstances,
  listLoopRoutes,
  listLoopRuns,
  listLoopSteps,
  listLoops,
  listManagedAgents,
  listSkills,
  listTools,
  replaceAgentMappings,
  replaceAgentSkills,
  replaceAgentTools,
  replaceLoopRoutes,
  replaceLoopSteps,
  saveLoopLayout,
  updateLoop,
  updateManagedAgent,
} from "./api.js";
import FullscreenViewer from "./FullscreenViewer.jsx";
import AgentEditor from "./AgentEditor.jsx";
import { asArray } from "./agentUtils.js";

/** Drag payloads: one carries a step to connect, the other a new agent. */
const STEP_MIME = "application/x-zenith-loop-step";
const AGENT_MIME = "application/x-zenith-loop-agent";
const ORCHESTRATOR = "__orchestrator__";
const LOOP_SELECTION_KEY = "zenith:loop-selection";
const LOOP_STEP_SELECTION_KEY = "zenith:loop-step-selection";

const ROLE_LABELS = {
  orchestrator: "Orchestrator",
  agent: "Agent",
  sub_agent: "Sub agent",
};

const SAMPLE_AGENTS = [
  { id: "sample-1", name: "PlannerAgent" },
  { id: "sample-2", name: "ArchitectAgent" },
  { id: "sample-3", name: "ImplementerAgent" },
  { id: "sample-4", name: "ReviewerAgent" },
  { id: "sample-5", name: "QaVerifierAgent" },
];

const SAMPLE_LOOPS = [
  {
    name: "feature-delivery-loop",
    description:
      "Multi-agent feature loop with planning, implementation, code review, and QA verification.",
    maxAttempts: 3,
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
    instructionPrompt: "Break down the user specification into concrete implementation tasks.",
    finalStep: false,
    active: true,
  },
  {
    stepKey: "implement",
    name: "Implement Changes",
    agentName: "ImplementerAgent",
    role: "agent",
    stepOrder: 2,
    instructionPrompt: "Apply code edits cleanly and keep unit coverage passing.",
    finalStep: false,
    active: true,
  },
  {
    stepKey: "review",
    name: "Code Review",
    agentName: "ReviewerAgent",
    role: "sub_agent",
    stepOrder: 3,
    instructionPrompt: "Audit diff for correctness, security, and edge cases.",
    finalStep: false,
    active: true,
  },
  {
    stepKey: "qa-verify",
    name: "QA Verification",
    agentName: "QaVerifierAgent",
    role: "agent",
    stepOrder: 4,
    instructionPrompt: "Run end-to-end checks and verify acceptance criteria.",
    finalStep: true,
    active: true,
  },
];

const SAMPLE_ROUTES = [
  {
    fromStepKey: "plan",
    priority: 1,
    conditionOutcome: "SUCCESS",
    conditionKind: "",
    conditionText: "",
    conditionToolFailed: null,
    conditionExactJson: "",
    toStepKey: "implement",
  },
  {
    fromStepKey: "implement",
    priority: 1,
    conditionOutcome: "SUCCESS",
    conditionKind: "",
    conditionText: "",
    conditionToolFailed: null,
    conditionExactJson: "",
    toStepKey: "review",
  },
  {
    fromStepKey: "review",
    priority: 0,
    conditionOutcome: "FAILURE",
    conditionKind: "",
    conditionText: "",
    conditionToolFailed: null,
    conditionExactJson: "",
    toStepKey: "implement",
  },
  {
    fromStepKey: "review",
    priority: 1,
    conditionOutcome: "SUCCESS",
    conditionKind: "",
    conditionText: "",
    conditionToolFailed: null,
    conditionExactJson: "",
    toStepKey: "qa-verify",
  },
  {
    fromStepKey: "qa-verify",
    priority: 0,
    conditionOutcome: "FAILURE",
    conditionKind: "",
    conditionText: "",
    conditionToolFailed: null,
    conditionExactJson: "",
    toStepKey: "implement",
  },
];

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

function readSavedStep(base, loopName) {
  try {
    const saved = JSON.parse(
      window.localStorage.getItem(LOOP_STEP_SELECTION_KEY) || "null",
    );
    return saved &&
      saved.base === baseKey(base) &&
      saved.loop === loopName &&
      typeof saved.step === "string"
      ? saved.step
      : null;
  } catch {
    return null;
  }
}

function saveSavedStep(base, loopName, stepKey) {
  try {
    window.localStorage.setItem(
      LOOP_STEP_SELECTION_KEY,
      JSON.stringify({ base: baseKey(base), loop: loopName, step: stepKey ?? null }),
    );
  } catch {
    // Private mode: keep it for this mount only.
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

/** Assigns sequential 1-based stepOrder values end-to-end without mutating unchanged items. */
function normalizeStepOrders(list) {
  return asArray(list).map((step, index) => {
    const nextOrder = index + 1;
    return Number(step.stepOrder) === nextOrder
      ? step
      : { ...step, stepOrder: nextOrder };
  });
}

/** Moves an existing step to a 1-based target slot and renumbers every step end-to-end. */
function moveStepToOrder(list, stepKey, targetOrder) {
  const sorted = orderedSteps(list);
  const target = sorted.find((step) => step.stepKey === stepKey);
  if (!target) return normalizeStepOrders(sorted);
  const others = sorted.filter((step) => step.stepKey !== stepKey);
  const desired = Number.isFinite(Number(targetOrder))
    ? Number(targetOrder)
    : others.length + 1;
  const insertIndex = clamp(Math.round(desired) - 1, 0, others.length);
  others.splice(insertIndex, 0, target);
  return normalizeStepOrders(others);
}

/** Inserts a new step at a 0-based index and renumbers every step end-to-end. */
function insertStepAtIndex(list, newStep, index) {
  const sorted = orderedSteps(list);
  const insertIndex = clamp(index, 0, sorted.length);
  const next = sorted.slice();
  next.splice(insertIndex, 0, newStep);
  return normalizeStepOrders(next);
}

function roleValue(role) {
  const value = String(role || "agent").toLowerCase();
  return ROLE_LABELS[value] ? value : "agent";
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

function pointInBounds(x, y, bounds) {
  return (
    x >= bounds.minX &&
    x <= bounds.maxX &&
    y >= bounds.minY &&
    y <= bounds.maxY
  );
}

function pointToSegmentDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 0.001) return Math.hypot(px - x1, py - y1);
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function segmentProximityToExisting(x1, y1, x2, y2, routedSegments) {
  if (!routedSegments || routedSegments.length === 0) return { overlap: 0, cross: 0 };
  const isHoriz = Math.abs(y1 - y2) < 0.5;
  const isVert = Math.abs(x1 - x2) < 0.5;
  const minAx = Math.min(x1, x2);
  const maxAx = Math.max(x1, x2);
  const minAy = Math.min(y1, y2);
  const maxAy = Math.max(y1, y2);
  let overlap = 0;
  let cross = 0;

  for (const seg of routedSegments) {
    const sHoriz = Math.abs(seg.y1 - seg.y2) < 0.5;
    const sVert = Math.abs(seg.x1 - seg.x2) < 0.5;
    const minBx = Math.min(seg.x1, seg.x2);
    const maxBx = Math.max(seg.x1, seg.x2);
    const minBy = Math.min(seg.y1, seg.y2);
    const maxBy = Math.max(seg.y1, seg.y2);

    if (isHoriz && sHoriz) {
      if (Math.abs(y1 - seg.y1) < 10 && Math.max(minAx, minBx) < Math.min(maxAx, maxBx) + 4) {
        overlap += 1;
      }
      continue;
    }
    if (isVert && sVert) {
      if (Math.abs(x1 - seg.x1) < 10 && Math.max(minAy, minBy) < Math.min(maxAy, maxBy) + 4) {
        overlap += 1;
      }
      continue;
    }
    if (isHoriz && sVert) {
      if (seg.x1 > minAx + 2 && seg.x1 < maxAx - 2 && y1 > minBy + 2 && y1 < maxBy - 2) {
        cross += 1;
      }
      continue;
    }
    if (isVert && sHoriz) {
      if (x1 > minBx + 2 && x1 < maxBx - 2 && seg.y1 > minAy + 2 && seg.y1 < maxAy - 2) {
        cross += 1;
      }
      continue;
    }
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    if (pointToSegmentDist(midX, midY, seg.x1, seg.y1, seg.x2, seg.y2) < 10) {
      overlap += 1;
    }
  }
  return { overlap, cross };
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

function sideNormal(side) {
  switch (side) {
    case "top":
      return { nx: 0, ny: -1 };
    case "right":
      return { nx: 1, ny: 0 };
    case "bottom":
      return { nx: 0, ny: 1 };
    case "left":
    default:
      return { nx: -1, ny: 0 };
  }
}

function portAtFraction(box, side, frac = 0.5) {
  const t = clamp(frac, 0.05, 0.95);
  switch (side) {
    case "top":
      return {
        side,
        x: Math.round(clamp(box.x + 18 + (box.w - 36) * t, box.x + 16, box.x + box.w - 16) * 2) / 2,
        y: box.y,
        nx: 0,
        ny: -1,
      };
    case "right":
      return {
        side,
        x: box.x + box.w,
        y: Math.round(clamp(box.y + 18 + (box.h - 36) * t, box.y + 16, box.y + box.h - 16) * 2) / 2,
        nx: 1,
        ny: 0,
      };
    case "bottom":
      return {
        side,
        x: Math.round(clamp(box.x + 18 + (box.w - 36) * t, box.x + 16, box.x + box.w - 16) * 2) / 2,
        y: box.y + box.h,
        nx: 0,
        ny: 1,
      };
    case "left":
    default:
      return {
        side: "left",
        x: box.x,
        y: Math.round(clamp(box.y + 18 + (box.h - 36) * t, box.y + 16, box.y + box.h - 16) * 2) / 2,
        nx: -1,
        ny: 0,
      };
  }
}

function portCoordKey(nodeKey, side) {
  return `${nodeKey}:${side}`;
}

/** Finds an open port position on (nodeKey, side) that never collides with already used endpoints. */
function allocateFreePort(nodeKey, box, side, preferredCoord, usedPortsMap) {
  const key = portCoordKey(nodeKey, side);
  const used = usedPortsMap.get(key) || [];
  const isHorizSide = side === "top" || side === "bottom";
  const minSpan = isHorizSide ? box.x + 16 : box.y + 16;
  const maxSpan = isHorizSide ? box.x + box.w - 16 : box.y + box.h - 16;
  const mid = (minSpan + maxSpan) / 2;
  const baseTarget =
    typeof preferredCoord === "number" ? clamp(preferredCoord, minSpan, maxSpan) : mid;

  const isClear = (val) => used.every((u) => Math.abs(u - val) >= 13);

  let chosen = baseTarget;
  if (!isClear(chosen)) {
    let found = false;
    for (let step = 14; step <= Math.max(14, maxSpan - minSpan); step += 14) {
      const candPlus = baseTarget + step;
      if (candPlus <= maxSpan && isClear(candPlus)) {
        chosen = candPlus;
        found = true;
        break;
      }
      const candMinus = baseTarget - step;
      if (candMinus >= minSpan && isClear(candMinus)) {
        chosen = candMinus;
        found = true;
        break;
      }
    }
    if (!found) {
      // Fallback: pick midpoint of largest open interval along the side.
      const sorted = [minSpan - 14, ...used.slice().sort((a, b) => a - b), maxSpan + 14];
      let bestGap = -1;
      for (let i = 0; i < sorted.length - 1; i += 1) {
        const gap = sorted[i + 1] - sorted[i];
        if (gap > bestGap) {
          bestGap = gap;
          chosen = clamp((sorted[i] + sorted[i + 1]) / 2, minSpan, maxSpan);
        }
      }
    }
  }

  chosen = Math.round(chosen * 2) / 2;
  const { nx, ny } = sideNormal(side);
  return {
    side,
    x: isHorizSide ? chosen : side === "right" ? box.x + box.w : box.x,
    y: isHorizSide ? (side === "bottom" ? box.y + box.h : box.y) : chosen,
    nx,
    ny,
    axisVal: chosen,
  };
}

function recordUsedPort(nodeKey, port, usedPortsMap) {
  if (!port) return;
  const key = portCoordKey(nodeKey, port.side);
  const list = usedPortsMap.get(key) || [];
  const axisVal =
    port.side === "top" || port.side === "bottom" ? port.x : port.y;
  list.push(axisVal);
  usedPortsMap.set(key, list);
}

function pickMidpointOnPolyline(clean, obstacles, placedChips) {
  let bestX = (clean[0].x + clean[clean.length - 1].x) / 2;
  let bestY = (clean[0].y + clean[clean.length - 1].y) / 2;
  let bestScore = -Infinity;

  for (let i = 0; i < clean.length - 1; i += 1) {
    const a = clean[i];
    const b = clean[i + 1];
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (segLen < 12) continue;
    const isInterior = i > 0 && i < clean.length - 2;
    const ts = [0.5, 0.35, 0.65, 0.25, 0.75];
    for (const t of ts) {
      const px = a.x + (b.x - a.x) * t;
      const py = a.y + (b.y - a.y) * t;
      const hitsObs = obstacles.some((obs) => pointInBox(px, py, obs, 18));
      const hitsChip = placedChips.some(
        (chip) => Math.abs(chip.x - px) < 42 && Math.abs(chip.y - py) < 24,
      );
      let score = segLen * (isInterior ? 1.25 : 1) - Math.abs(t - 0.5) * 20;
      if (hitsObs) score -= 5000;
      if (hitsChip) score -= 2500;
      if (score > bestScore) {
        bestScore = score;
        bestX = px;
        bestY = py;
      }
    }
  }
  return { midX: bestX, midY: bestY };
}

function buildRoundedSvgPath(points, radius = 12, obstacles = [], placedChips = []) {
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

  const { midX, midY } = pickMidpointOnPolyline(clean, obstacles, placedChips);
  const segments = [];
  let maxX = clean[0].x;
  let maxY = clean[0].y;
  for (let i = 0; i < clean.length; i += 1) {
    maxX = Math.max(maxX, clean[i].x);
    maxY = Math.max(maxY, clean[i].y);
    if (i < clean.length - 1) {
      segments.push({
        x1: clean[i].x,
        y1: clean[i].y,
        x2: clean[i + 1].x,
        y2: clean[i + 1].y,
      });
    }
  }

  return {
    d,
    midX,
    midY,
    maxX: maxX + 14,
    maxY: maxY + 14,
    segments,
  };
}

function addCorridorTracks(intervals, coords, minBound, maxBound) {
  const sorted = intervals.slice().sort((a, b) => a[0] - b[0]);
  let maxEnd = -Infinity;
  for (const [start, end] of sorted) {
    if (maxEnd > -Infinity && start > maxEnd + 6) {
      const mid = (maxEnd + start) / 2;
      const gap = start - maxEnd;
      if (mid >= minBound && mid <= maxBound) coords.push(mid);
      for (const offset of [-22, -11, 11, 22]) {
        if (gap > Math.abs(offset) * 2 + 8) {
          const track = mid + offset;
          if (track >= minBound && track <= maxBound) coords.push(track);
        }
      }
    }
    maxEnd = Math.max(maxEnd, end);
  }
}

function findOrthogonalShortestPath(
  fromKey,
  toKey,
  from,
  to,
  obstacles,
  preferredFromPort,
  preferredToPort,
  usedPortsMap,
  routedSegments,
  placedChips,
  bounds,
  pad,
) {
  const otherObstacles = obstacles.filter((obs) => obs !== from && obs !== to);
  const sides = ["top", "right", "bottom", "left"];

  const starts = [];
  const goals = [];
  for (const side of sides) {
    const fp =
      preferredFromPort && preferredFromPort.side === side
        ? preferredFromPort
        : allocateFreePort(fromKey, from, side, undefined, usedPortsMap);
    for (const stubDist of [16, 28]) {
      const fs = {
        x: Math.round((fp.x + fp.nx * stubDist) * 2) / 2,
        y: Math.round((fp.y + fp.ny * stubDist) * 2) / 2,
        port: fp,
        dirX: fp.nx,
        dirY: fp.ny,
      };
      if (
        pointInBounds(fs.x, fs.y, bounds) &&
        !otherObstacles.some((obs) => pointInBox(fs.x, fs.y, obs, Math.max(2, pad - 2)))
      ) {
        starts.push(fs);
        break;
      }
    }

    const tp =
      preferredToPort && preferredToPort.side === side
        ? preferredToPort
        : allocateFreePort(toKey, to, side, undefined, usedPortsMap);
    for (const stubDist of [16, 28]) {
      const ts = {
        x: Math.round((tp.x + tp.nx * stubDist) * 2) / 2,
        y: Math.round((tp.y + tp.ny * stubDist) * 2) / 2,
        port: tp,
        dirX: -tp.nx,
        dirY: -tp.ny,
      };
      if (
        pointInBounds(ts.x, ts.y, bounds) &&
        !otherObstacles.some((obs) => pointInBox(ts.x, ts.y, obs, Math.max(2, pad - 2)))
      ) {
        goals.push(ts);
        break;
      }
    }
  }
  if (starts.length === 0 || goals.length === 0) return null;

  let minObsX = Math.min(from.x, to.x);
  let maxObsX = Math.max(from.x + from.w, to.x + to.w);
  let minObsY = Math.min(from.y, to.y);
  let maxObsY = Math.max(from.y + from.h, to.y + to.h);
  for (const obs of obstacles) {
    minObsX = Math.min(minObsX, obs.x);
    maxObsX = Math.max(maxObsX, obs.x + obs.w);
    minObsY = Math.min(minObsY, obs.y);
    maxObsY = Math.max(maxObsY, obs.y + obs.h);
  }

  const corridorPad = pad + 8;
  const rawXs = [bounds.minX, clamp(minObsX - 18, bounds.minX, bounds.maxX)];
  for (const dx of [16, 30, 44]) {
    if (maxObsX + dx <= bounds.maxX) rawXs.push(maxObsX + dx);
  }
  rawXs.push(bounds.maxX);

  const rawYs = [bounds.minY];
  if (minObsY - 14 >= bounds.minY) rawYs.push(minObsY - 14);
  for (const dy of [16, 30, 44, 58]) {
    if (maxObsY + dy <= bounds.maxY) rawYs.push(maxObsY + dy);
  }

  const xIntervals = [];
  const yIntervals = [];
  for (const obs of obstacles) {
    for (const shift of [0, 12]) {
      const lx = obs.x - corridorPad - shift;
      const rx = obs.x + obs.w + corridorPad + shift;
      const ty = obs.y - corridorPad - shift;
      const by = obs.y + obs.h + corridorPad + shift;
      if (lx >= bounds.minX && lx <= bounds.maxX) rawXs.push(lx);
      if (rx >= bounds.minX && rx <= bounds.maxX) rawXs.push(rx);
      if (ty >= bounds.minY && ty <= bounds.maxY) rawYs.push(ty);
      if (by >= bounds.minY && by <= bounds.maxY) rawYs.push(by);
    }
    xIntervals.push([obs.x, obs.x + obs.w]);
    yIntervals.push([obs.y, obs.y + obs.h]);
  }
  addCorridorTracks(xIntervals, rawXs, bounds.minX, bounds.maxX);
  addCorridorTracks(yIntervals, rawYs, bounds.minY, bounds.maxY);

  for (const s of starts) {
    rawXs.push(clamp(s.x, bounds.minX, bounds.maxX));
    rawYs.push(clamp(s.y, bounds.minY, bounds.maxY));
  }
  for (const g of goals) {
    rawXs.push(clamp(g.x, bounds.minX, bounds.maxX));
    rawYs.push(clamp(g.y, bounds.minY, bounds.maxY));
  }

  const dedupeSorted = (arr, minVal, maxVal) => {
    const sorted = arr
      .filter((v) => v >= minVal - 0.5 && v <= maxVal + 0.5)
      .map((v) => clamp(v, minVal, maxVal))
      .sort((a, b) => a - b);
    const out = [];
    for (const v of sorted) {
      if (out.length === 0 || v - out[out.length - 1] > 2) out.push(v);
    }
    return out;
  };
  const xs = dedupeSorted(rawXs, bounds.minX, bounds.maxX);
  const ys = dedupeSorted(rawYs, bounds.minY, bounds.maxY);
  if (xs.length === 0 || ys.length === 0) return null;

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
    const isPrefStart = preferredFromPort && s.port.side === preferredFromPort.side ? 0 : 12;
    const stubProx = segmentProximityToExisting(s.port.x, s.port.y, xs[sx], ys[sy], routedSegments);
    const startCost = Math.hypot(xs[sx] - s.port.x, ys[sy] - s.port.y) + isPrefStart + stubProx.overlap * 900;
    if (startCost < (dist.get(state) ?? Infinity)) {
      dist.set(state, startCost);
      prev.set(state, { parent: -1, startPort: s.port });
      open.push({
        state,
        ix: sx,
        iy: sy,
        dIdx,
        g: startCost,
        f: startCost + minGoalDist(xs[sx], ys[sy]),
      });
    }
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
      let minEndPenalty = Infinity;
      for (const g of cellGoals) {
        const gDir = dirIndexFor(g.dirX, g.dirY);
        const turnPenalty = gDir === current.dIdx ? 0 : 12;
        const prefPenalty =
          preferredToPort && g.port.side === preferredToPort.side ? 0 : 12;
        const endProx = segmentProximityToExisting(
          xs[current.ix],
          ys[current.iy],
          g.port.x,
          g.port.y,
          routedSegments,
        );
        const total = turnPenalty + prefPenalty + endProx.overlap * 900;
        if (total < minEndPenalty) {
          minEndPenalty = total;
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
      const built = buildRoundedSvgPath(pathPts, 12, obstacles, placedChips);
      if (!built) return null;
      return {
        ...built,
        fromPort: startPort,
        toPort: chosenGoal.port,
      };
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
      const turnCost = nextDir === current.dIdx ? 0 : 20;
      const prox = segmentProximityToExisting(cx, cy, tx, ty, routedSegments);
      const overlapPenalty = prox.overlap * 1400 + prox.cross * 42;
      const nextG = current.g + stepCost + turnCost + overlapPenalty;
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

/** Pre-selects clean facing sides for an edge so endpoints on shared sides can be spread evenly. */
function choosePreferredSides(from, to, obstacles, bounds) {
  const otherObstacles = obstacles.filter((obs) => obs !== from && obs !== to);
  const sides = ["top", "right", "bottom", "left"];
  let best = { fromSide: "bottom", toSide: "top" };
  let bestScore = Infinity;

  for (const fSide of sides) {
    const fp = portAtFraction(from, fSide, 0.5);
    const fStubX = fp.x + fp.nx * 18;
    const fStubY = fp.y + fp.ny * 18;
    if (
      !pointInBounds(fStubX, fStubY, bounds) ||
      otherObstacles.some((obs) => pointInBox(fStubX, fStubY, obs, 6))
    ) {
      continue;
    }
    for (const tSide of sides) {
      const tp = portAtFraction(to, tSide, 0.5);
      const tStubX = tp.x + tp.nx * 18;
      const tStubY = tp.y + tp.ny * 18;
      if (
        !pointInBounds(tStubX, tStubY, bounds) ||
        otherObstacles.some((obs) => pointInBox(tStubX, tStubY, obs, 6))
      ) {
        continue;
      }
      const dx = tp.x - fp.x;
      const dy = tp.y - fp.y;
      const dist = Math.hypot(dx, dy);
      const outDot = fp.nx * dx + fp.ny * dy;
      const inDot = -(tp.nx * dx + tp.ny * dy);
      const penalty =
        (outDot < -4 ? 85 : outDot < 8 ? 20 : 0) +
        (inDot < -4 ? 85 : inDot < 8 ? 20 : 0);
      const score = dist + penalty;
      if (score < bestScore) {
        bestScore = score;
        best = { fromSide: fSide, toSide: tSide };
      }
    }
  }
  return best;
}

function sampleCubicSegments(sx, sy, c1x, c1y, c2x, c2y, tx, ty, steps = 12) {
  const segments = [];
  let prev = { x: sx, y: sy };
  for (let i = 1; i <= steps; i += 1) {
    const curr = cubicPoint(sx, sy, c1x, c1y, c2x, c2y, tx, ty, i / steps);
    segments.push({ x1: prev.x, y1: prev.y, x2: curr.x, y2: curr.y });
    prev = curr;
  }
  return segments;
}

function pickMidpointOnCubic(sx, sy, c1x, c1y, c2x, c2y, tx, ty, obstacles, placedChips) {
  let best = cubicMidpoint(sx, sy, c1x, c1y, c2x, c2y, tx, ty);
  let bestScore = -Infinity;
  for (const t of [0.5, 0.42, 0.58, 0.34, 0.66]) {
    const pt = cubicPoint(sx, sy, c1x, c1y, c2x, c2y, tx, ty, t);
    const hitsObs = obstacles.some((obs) => pointInBox(pt.x, pt.y, obs, 16));
    const hitsChip = placedChips.some(
      (chip) => Math.abs(chip.x - pt.x) < 42 && Math.abs(chip.y - pt.y) < 24,
    );
    let score = -Math.abs(t - 0.5) * 40;
    if (hitsObs) score -= 5000;
    if (hitsChip) score -= 2500;
    if (score > bestScore) {
      bestScore = score;
      best = pt;
    }
  }
  return best;
}

/**
 * Computes a collision-free, non-overlapping SVG route strictly inside canvas bounds.
 */
function computeEdgeGeometry({
  edge,
  from,
  to,
  obstacles,
  preferredFromPort,
  preferredToPort,
  usedPortsMap,
  routedSegments,
  placedChips,
  bounds,
}) {
  if (!from || !to) return null;
  const allObstacles = obstacles.length > 0 ? obstacles : [from, to];
  const otherObstacles = allObstacles.filter((obs) => obs !== from && obs !== to);

  if (edge.from === edge.to) {
    const candidates = [
      { fSide: "right", tSide: "bottom" },
      { fSide: "bottom", tSide: "left" },
      { fSide: "top", tSide: "right" },
    ];
    for (const cand of candidates) {
      const fp = allocateFreePort(edge.from, from, cand.fSide, undefined, usedPortsMap);
      const tp = allocateFreePort(edge.to, to, cand.tSide, undefined, usedPortsMap);
      const loopReach = 44 + Math.abs(edge.laneOffset) * 14;
      const c1x = clamp(fp.x + fp.nx * loopReach, bounds.minX, bounds.maxX);
      const c1y = clamp(fp.y + fp.ny * loopReach, bounds.minY, bounds.maxY);
      const c2x = clamp(tp.x + tp.nx * loopReach, bounds.minX, bounds.maxX);
      const c2y = clamp(tp.y + tp.ny * loopReach, bounds.minY, bounds.maxY);
      const samples = 20;
      let ok = true;
      let maxX = Math.max(fp.x, tp.x);
      let maxY = Math.max(fp.y, tp.y);
      for (let i = 1; i < samples; i += 1) {
        const pt = cubicPoint(fp.x, fp.y, c1x, c1y, c2x, c2y, tp.x, tp.y, i / samples);
        maxX = Math.max(maxX, pt.x);
        maxY = Math.max(maxY, pt.y);
        if (!pointInBounds(pt.x, pt.y, bounds)) {
          ok = false;
          break;
        }
        if (otherObstacles.some((obs) => pointInBox(pt.x, pt.y, obs, 10))) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const mid = pickMidpointOnCubic(fp.x, fp.y, c1x, c1y, c2x, c2y, tp.x, tp.y, allObstacles, placedChips);
      return {
        d: `M ${fp.x.toFixed(1)} ${fp.y.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${tp.x.toFixed(1)} ${tp.y.toFixed(1)}`,
        midX: mid.x,
        midY: mid.y,
        maxX: maxX + 14,
        maxY: maxY + 14,
        fromPort: fp,
        toPort: tp,
        segments: sampleCubicSegments(fp.x, fp.y, c1x, c1y, c2x, c2y, tp.x, tp.y),
      };
    }
  }

  // Phase 1: Try direct smooth Bezier using reserved non-overlapping ports that stay strictly
  // inside canvas bounds and clear of cards and already-routed edge tracks.
  const sidePairs = [];
  if (preferredFromPort && preferredToPort) {
    sidePairs.push({ fp: preferredFromPort, tp: preferredToPort, pref: true });
  }
  const sides = ["top", "right", "bottom", "left"];
  for (const fSide of sides) {
    for (const tSide of sides) {
      if (
        preferredFromPort &&
        preferredToPort &&
        preferredFromPort.side === fSide &&
        preferredToPort.side === tSide
      ) {
        continue;
      }
      const fp =
        preferredFromPort && preferredFromPort.side === fSide
          ? preferredFromPort
          : allocateFreePort(edge.from, from, fSide, undefined, usedPortsMap);
      const tp =
        preferredToPort && preferredToPort.side === tSide
          ? preferredToPort
          : allocateFreePort(edge.to, to, tSide, undefined, usedPortsMap);
      sidePairs.push({ fp, tp, pref: false });
    }
  }

  let bestDirect = null;
  let bestDirectScore = Infinity;

  for (const { fp, tp, pref } of sidePairs) {
    const dx = tp.x - fp.x;
    const dy = tp.y - fp.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) continue;

    // Limit control-point reach based on distance to canvas edges so curves never escape bounds.
    let bend = clamp(dist * 0.4, 20, 84);
    if (fp.nx < 0) bend = Math.min(bend, Math.max(12, fp.x - bounds.minX));
    if (fp.nx > 0) bend = Math.min(bend, Math.max(12, bounds.maxX - fp.x));
    if (fp.ny < 0) bend = Math.min(bend, Math.max(12, fp.y - bounds.minY));
    if (fp.ny > 0) bend = Math.min(bend, Math.max(12, bounds.maxY - fp.y));
    if (tp.nx < 0) bend = Math.min(bend, Math.max(12, tp.x - bounds.minX));
    if (tp.nx > 0) bend = Math.min(bend, Math.max(12, bounds.maxX - tp.x));
    if (tp.ny < 0) bend = Math.min(bend, Math.max(12, tp.y - bounds.minY));
    if (tp.ny > 0) bend = Math.min(bend, Math.max(12, bounds.maxY - tp.y));

    const laneSpread = edge.laneOffset * 14;
    const perpX = (-dy / dist) * laneSpread;
    const perpY = (dx / dist) * laneSpread;

    const c1x = fp.x + fp.nx * bend + perpX * 0.65;
    const c1y = fp.y + fp.ny * bend + perpY * 0.65;
    const c2x = tp.x + tp.nx * bend + perpX * 0.65;
    const c2y = tp.y + tp.ny * bend + perpY * 0.65;

    if (
      !pointInBounds(c1x, c1y, bounds) ||
      !pointInBounds(c2x, c2y, bounds)
    ) {
      continue;
    }

    let collided = false;
    let closeSamples = 0;
    let maxX = Math.max(fp.x, tp.x);
    let maxY = Math.max(fp.y, tp.y);
    const samples = 24;
    let prevPt = { x: fp.x, y: fp.y };
    const curveSegs = [];

    for (let i = 1; i <= samples; i += 1) {
      const pt = cubicPoint(fp.x, fp.y, c1x, c1y, c2x, c2y, tp.x, tp.y, i / samples);
      maxX = Math.max(maxX, pt.x);
      maxY = Math.max(maxY, pt.y);
      if (!pointInBounds(pt.x, pt.y, bounds)) {
        collided = true;
        break;
      }
      if (
        i < samples &&
        (pointInBox(pt.x, pt.y, from, 2) || pointInBox(pt.x, pt.y, to, 2))
      ) {
        collided = true;
        break;
      }
      if (i < samples && otherObstacles.some((obs) => pointInBox(pt.x, pt.y, obs, 11))) {
        collided = true;
        break;
      }
      if (i > 1 && i < samples && routedSegments.length > 0) {
        for (const seg of routedSegments) {
          if (pointToSegmentDist(pt.x, pt.y, seg.x1, seg.y1, seg.x2, seg.y2) < 9) {
            closeSamples += 1;
            break;
          }
        }
        if (closeSamples >= 3) {
          collided = true;
          break;
        }
      }
      if (i % 2 === 0) {
        curveSegs.push({ x1: prevPt.x, y1: prevPt.y, x2: pt.x, y2: pt.y });
        prevPt = pt;
      }
    }
    if (collided) continue;

    const outDot = fp.nx * dx + fp.ny * dy;
    const inDot = -(tp.nx * dx + tp.ny * dy);
    const penalty =
      (outDot < -4 ? 85 : 0) +
      (inDot < -4 ? 85 : 0) +
      (pref ? 0 : 18) +
      closeSamples * 28;
    const score = dist + penalty;
    if (score < bestDirectScore) {
      bestDirectScore = score;
      const mid = pickMidpointOnCubic(
        fp.x,
        fp.y,
        c1x,
        c1y,
        c2x,
        c2y,
        tp.x,
        tp.y,
        allObstacles,
        placedChips,
      );
      bestDirect = {
        d: `M ${fp.x.toFixed(1)} ${fp.y.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${tp.x.toFixed(1)} ${tp.y.toFixed(1)}`,
        midX: mid.x,
        midY: mid.y,
        maxX: maxX + 14,
        maxY: maxY + 14,
        fromPort: fp,
        toPort: tp,
        segments: curveSegs,
      };
    }
  }

  if (bestDirect) return bestDirect;

  // Phase 2: Route around cards and existing edges using shortest orthogonal corridor path.
  const routed =
    findOrthogonalShortestPath(
      edge.from,
      edge.to,
      from,
      to,
      allObstacles,
      preferredFromPort,
      preferredToPort,
      usedPortsMap,
      routedSegments,
      placedChips,
      bounds,
      9,
    ) ||
    findOrthogonalShortestPath(
      edge.from,
      edge.to,
      from,
      to,
      allObstacles,
      preferredFromPort,
      preferredToPort,
      usedPortsMap,
      routedSegments,
      placedChips,
      bounds,
      3,
    );
  if (routed) return routed;

  // Phase 3: Bounds-safe ultimate fallback if cards physically overlap each other.
  const fp =
    preferredFromPort ||
    allocateFreePort(edge.from, from, "bottom", undefined, usedPortsMap);
  const tp =
    preferredToPort ||
    allocateFreePort(edge.to, to, "top", undefined, usedPortsMap);
  const aboveY = Math.min(fp.y, tp.y) - 36 - Math.abs(edge.laneOffset) * 14;
  const belowY = Math.max(from.y + from.h, to.y + to.h) + 32 + Math.abs(edge.laneOffset) * 14;
  const ctrlY = aboveY >= bounds.minY ? aboveY : clamp(belowY, bounds.minY, bounds.maxY);
  const mid = cubicMidpoint(fp.x, fp.y, fp.x, ctrlY, tp.x, ctrlY, tp.x, tp.y);
  return {
    d: `M ${fp.x.toFixed(1)} ${fp.y.toFixed(1)} C ${fp.x.toFixed(1)} ${ctrlY.toFixed(1)}, ${tp.x.toFixed(1)} ${ctrlY.toFixed(1)}, ${tp.x.toFixed(1)} ${tp.y.toFixed(1)}`,
    midX: mid.x,
    midY: mid.y,
    maxX: Math.max(fp.x, tp.x) + 14,
    maxY: Math.max(fp.y, tp.y, ctrlY) + 14,
    fromPort: fp,
    toPort: tp,
    segments: sampleCubicSegments(fp.x, fp.y, fp.x, ctrlY, tp.x, ctrlY, tp.x, tp.y),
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

const CARD_WIDTH = 248;
const DEFAULT_CARD_HEIGHT = 176;
const LOOP_GUIDES_KEY = "zenith:loop-guides";
const ALIGN_TOLERANCE = 6;
const ALIGN_SNAP_TOLERANCE = 5;

function readSavedGuides() {
  try {
    const raw = window.localStorage.getItem(LOOP_GUIDES_KEY);
    if (!raw) return { vertical: true, horizontal: true };
    const parsed = JSON.parse(raw);
    return {
      vertical: typeof parsed?.vertical === "boolean" ? parsed.vertical : true,
      horizontal:
        typeof parsed?.horizontal === "boolean" ? parsed.horizontal : true,
    };
  } catch {
    return { vertical: true, horizontal: true };
  }
}

function writeSavedGuides(guides) {
  try {
    window.localStorage.setItem(LOOP_GUIDES_KEY, JSON.stringify(guides));
  } catch {
    // ignore storage errors
  }
}

function collectAlignmentCandidates(movingKey, boxes) {
  const candidates = [];
  if (boxes?.orchestrator && movingKey !== ORCHESTRATOR) {
    candidates.push({ key: ORCHESTRATOR, ...boxes.orchestrator });
  }
  for (const [key, box] of Object.entries(boxes?.steps || {})) {
    if (key === movingKey || !box) continue;
    candidates.push({ key, ...box });
  }
  return candidates;
}

/**
 * Finds at most one nearest center-aligned card in each cardinal direction
 * (top, bottom, left, right) relative to the dragged card's center.
 */
function computeNearestCenterAlignments(
  movingBox,
  candidates,
  tolerance = ALIGN_TOLERANCE,
  options = { vertical: true, horizontal: true },
) {
  const result = { top: null, bottom: null, left: null, right: null };
  if (!movingBox || (!options.vertical && !options.horizontal)) return result;

  const cx = movingBox.x + movingBox.w / 2;
  const cy = movingBox.y + movingBox.h / 2;

  const isBetter = (current, nextDist, nextOffset) => {
    if (!current) return true;
    if (Math.abs(nextDist - current.dist) > 0.5) return nextDist < current.dist;
    return nextOffset < current.offset;
  };

  for (const candidate of candidates) {
    const otherCx = candidate.x + candidate.w / 2;
    const otherCy = candidate.y + candidate.h / 2;

    if (options.vertical) {
      const dx = otherCx - cx;
      const absDx = Math.abs(dx);
      if (absDx <= tolerance) {
        const dy = otherCy - cy;
        if (dy < -1) {
          const dist = Math.abs(dy);
          if (isBetter(result.top, dist, absDx)) {
            result.top = {
              ...candidate,
              cx: otherCx,
              cy: otherCy,
              dx,
              dy,
              dist,
              offset: absDx,
              gap: Math.max(0, Math.round(movingBox.y - (candidate.y + candidate.h))),
            };
          }
        } else if (dy > 1) {
          const dist = Math.abs(dy);
          if (isBetter(result.bottom, dist, absDx)) {
            result.bottom = {
              ...candidate,
              cx: otherCx,
              cy: otherCy,
              dx,
              dy,
              dist,
              offset: absDx,
              gap: Math.max(0, Math.round(candidate.y - (movingBox.y + movingBox.h))),
            };
          }
        }
      }
    }

    if (options.horizontal) {
      const dy = otherCy - cy;
      const absDy = Math.abs(dy);
      if (absDy <= tolerance) {
        const dx = otherCx - cx;
        if (dx < -1) {
          const dist = Math.abs(dx);
          if (isBetter(result.left, dist, absDy)) {
            result.left = {
              ...candidate,
              cx: otherCx,
              cy: otherCy,
              dx,
              dy,
              dist,
              offset: absDy,
              gap: Math.max(0, Math.round(movingBox.x - (candidate.x + candidate.w))),
            };
          }
        } else if (dx > 1) {
          const dist = Math.abs(dx);
          if (isBetter(result.right, dist, absDy)) {
            result.right = {
              ...candidate,
              cx: otherCx,
              cy: otherCy,
              dx,
              dy,
              dist,
              offset: absDy,
              gap: Math.max(0, Math.round(candidate.x - (movingBox.x + movingBox.w))),
            };
          }
        }
      }
    }
  }

  return result;
}

const layoutCache = new Map();

function layoutKey(loopName) {
  return `zenith:loop-layout:${loopName}`;
}

function pendingLayoutKey(loopName) {
  return `zenith:loop-layout-pending:${loopName}`;
}

/** Synchronous local copy: offline fallback and pre-server adopt source. */
function readLocalLayout(loopName) {
  if (!loopName) return {};
  try {
    const raw = window.localStorage.getItem(layoutKey(loopName));
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

/**
 * Server-backed layout fetch. The server wins on load, except pending
 * offline saves (pushed up, then cleared) and the one-time adopt of a
 * pre-server local copy when the server holds none. Failures fall back to
 * the local copy so the page works fully offline.
 */
async function fetchLoopLayout(apiBase, loopName) {
  if (!loopName) return {};
  if (layoutCache.has(loopName)) return layoutCache.get(loopName);
  const clientId = getClientId();
  let layout = null;
  if (clientId) {
    try {
      const server = await getLoopLayout(apiBase, clientId, loopName);
      layout = server;
      let pending = false;
      try {
        pending = window.localStorage.getItem(pendingLayoutKey(loopName)) === "1";
      } catch {
        pending = false;
      }
      const local = readLocalLayout(loopName);
      const hasLocal = local && Object.keys(local).length > 0;
      if (server == null && hasLocal) {
        // One-time adopt: push the pre-server copy up.
        try {
          await saveLoopLayout(apiBase, clientId, loopName, local);
        } catch {
          // Offline: keep the local copy; a later save retries the push.
        }
        layout = local;
      } else if (server != null && pending && hasLocal) {
        // Pending offline saves win over the older server copy.
        try {
          await saveLoopLayout(apiBase, clientId, loopName, local);
          try {
            window.localStorage.removeItem(pendingLayoutKey(loopName));
          } catch {
            // ignore quota errors
          }
          layout = local;
        } catch {
          layout = server;
        }
      } else if (server != null) {
        layout = server;
      }
    } catch {
      layout = null;
    }
  }
  if (layout == null) layout = readLocalLayout(loopName);
  layoutCache.set(loopName, layout ?? {});
  return layoutCache.get(loopName);
}

/** Reads persisted free-canvas card positions: server cache, else local. */
function readSavedLayout(loopName) {
  if (!loopName) return {};
  return layoutCache.has(loopName) ? layoutCache.get(loopName) : readLocalLayout(loopName);
}

/**
 * Writes persisted free-canvas card positions: cache and local copy always,
 * server push when persist is set. A failed push marks the loop pending so
 * the next load pushes the local copy up.
 */
function writeSavedLayout(loopName, layout, { apiBase, persist } = {}) {
  if (!loopName) return;
  const next = layout ?? {};
  layoutCache.set(loopName, next);
  try {
    if (next && Object.keys(next).length > 0) {
      window.localStorage.setItem(layoutKey(loopName), JSON.stringify(next));
    } else {
      window.localStorage.removeItem(layoutKey(loopName));
    }
  } catch {
    // ignore quota errors
  }
  const clientId = persist ? getClientId() : null;
  if (!persist || !clientId) return;
  void (async () => {
    try {
      await saveLoopLayout(apiBase, clientId, loopName, next);
      try {
        window.localStorage.removeItem(pendingLayoutKey(loopName));
      } catch {
        // ignore quota errors
      }
    } catch {
      try {
        window.localStorage.setItem(pendingLayoutKey(loopName), "1");
      } catch {
        // ignore quota errors
      }
    }
  })();
}

function cloneLoop(loop) {
  return loop ? { ...loop } : null;
}

function cloneSteps(steps) {
  return asArray(steps).map((step) => ({ ...step }));
}

function cloneRoutes(routes) {
  return asArray(routes).map((route) => ({ ...route }));
}

/** Draft route rows, ordered like the backend lists them (from key, then priority). */
function orderedRoutes(routes) {
  return cloneRoutes(routes).sort((a, b) => {
    const from = String(a.fromStepKey || "").localeCompare(String(b.fromStepKey || ""));
    if (from !== 0) return from;
    return Number(a.priority ?? 0) - Number(b.priority ?? 0);
  });
}

function routeHasMatchers(route) {
  return Boolean(
    route &&
      (route.conditionKind ||
        route.conditionText ||
        route.conditionToolFailed === true ||
        route.conditionToolFailed === false ||
        (route.conditionExactJson != null && String(route.conditionExactJson).trim() !== "")),
  );
}

/** Unconditional SUCCESS/FAILURE rows back the old ok/err arrows. */
function isDefaultRoute(route) {
  if (!route || routeHasMatchers(route)) return false;
  const outcome = String(route.conditionOutcome || "ANY").toUpperCase();
  return outcome === "SUCCESS" || outcome === "FAILURE";
}

function cloneLayout(layout) {
  const out = {};
  for (const [key, pos] of Object.entries(layout || {})) {
    if (pos && typeof pos.x === "number" && typeof pos.y === "number") {
      out[key] = { x: pos.x, y: pos.y };
    }
  }
  return out;
}

function canonicalLoop(loop) {
  if (!loop) return null;
  return {
    name: loop.name || "",
    description: loop.description || "",
    maxAttempts: Number(loop.maxAttempts ?? 3),
    active: loop.active !== false,
  };
}

function canonicalStep(step) {
  return {
    stepKey: step.stepKey || "",
    name: step.name || "",
    agentName: step.agentName || "",
    role: roleValue(step.role),
    stepOrder: Number(step.stepOrder ?? 0),
    instructionPrompt: step.instructionPrompt || "",
    outputPolicyPrompt: step.outputPolicyPrompt || "",
    finalStep: Boolean(step.finalStep),
    active: step.active !== false,
  };
}

function canonicalRoute(route) {
  return {
    fromStepKey: route.fromStepKey || "",
    priority: Number(route.priority ?? 0),
    conditionOutcome: (route.conditionOutcome || "ANY").toUpperCase(),
    conditionKind: route.conditionKind || "",
    conditionText: route.conditionText || "",
    conditionToolFailed:
      route.conditionToolFailed === true
        ? true
        : route.conditionToolFailed === false
          ? false
          : null,
    conditionExactJson: route.conditionExactJson || "",
    toStepKey: route.toStepKey || "",
  };
}

function canonicalLayout(layout) {
  return Object.keys(layout || {})
    .sort()
    .map((key) => [
      key,
      Math.round(layout[key]?.x ?? 0),
      Math.round(layout[key]?.y ?? 0),
    ]);
}

function loopToPayload(loop) {
  return {
    description: (loop.description || "").trim(),
    max_attempts: Math.max(1, Number(loop.maxAttempts) || 1),
    active: loop.active !== false,
  };
}


/** Finds an open canvas coordinate when adding a step via button while in free layout. */
function findOpenCanvasSlot(layout, steps, boxes) {
  const occupied = steps.map((step) => {
    const pos = layout[step.stepKey];
    const box = boxes?.steps?.[step.stepKey];
    return {
      x: pos?.x ?? box?.x ?? 24,
      y: pos?.y ?? box?.y ?? 160,
      w: box?.w ?? CARD_WIDTH,
      h: box?.h ?? DEFAULT_CARD_HEIGHT,
    };
  });
  const startY = boxes?.orchestrator
    ? Math.round(boxes.orchestrator.y + boxes.orchestrator.h + 44)
    : 170;
  const colWidth = CARD_WIDTH + 52;
  const rowHeight = DEFAULT_CARD_HEIGHT + 44;
  for (let row = 0; row < 12; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      const candidateX = 24 + col * colWidth;
      const candidateY = startY + row * rowHeight;
      const overlaps = occupied.some(
        (box) =>
          candidateX < box.x + box.w + 28 &&
          candidateX + CARD_WIDTH + 28 > box.x &&
          candidateY < box.y + box.h + 28 &&
          candidateY + DEFAULT_CARD_HEIGHT + 28 > box.y,
      );
      if (!overlaps) return { x: candidateX, y: candidateY };
    }
  }
  return { x: 24, y: startY + occupied.length * 44 };
}

/** Resolves any card overlaps in a candidate layout while staying inside canvas bounds. */
function resolveLayoutOverlaps(candidate, orderedKeys, boxes, minY) {
  const out = {};
  const placed = [];
  const gapX = 52;
  const gapY = 50;

  for (const key of orderedKeys) {
    const raw = candidate[key] || { x: 24, y: minY };
    const w = boxes?.steps?.[key]?.w ?? CARD_WIDTH;
    const h = boxes?.steps?.[key]?.h ?? DEFAULT_CARD_HEIGHT;
    let x = Math.max(20, Math.round(raw.x));
    let y = Math.max(minY, Math.round(raw.y));

    let guard = 0;
    while (guard < 24) {
      const blocker = placed.find(
        (b) =>
          x < b.x + b.w + gapX &&
          x + w + gapX > b.x &&
          y < b.y + b.h + gapY &&
          y + h + gapY > b.y,
      );
      if (!blocker) break;
      if (guard % 2 === 0) {
        x = Math.round(blocker.x + blocker.w + gapX);
      } else {
        y = Math.round(blocker.y + blocker.h + gapY);
      }
      guard += 1;
    }

    out[key] = { x, y };
    placed.push({ key, x, y, w, h });
  }
  return out;
}

/** Estimates edge routing quality of a candidate layout (lower score is cleaner). */
function scoreCandidateLayout(candidate, edges, boxes) {
  let totalDist = 0;
  let cardHits = 0;
  const keys = Object.keys(candidate);

  const centerOf = (key) => {
    if (key === ORCHESTRATOR) {
      const o = boxes?.orchestrator;
      return o ? { x: o.x + o.w / 2, y: o.y + o.h / 2 } : { x: 380, y: 60 };
    }
    const pos = candidate[key];
    const b = boxes?.steps?.[key];
    return {
      x: (pos?.x ?? 24) + (b?.w ?? CARD_WIDTH) / 2,
      y: (pos?.y ?? 180) + (b?.h ?? DEFAULT_CARD_HEIGHT) / 2,
    };
  };

  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    const a = centerOf(edge.from);
    const b = centerOf(edge.to);
    totalDist += Math.hypot(b.x - a.x, b.y - a.y);

    for (const k of keys) {
      if (k === edge.from || k === edge.to) continue;
      const box = {
        x: candidate[k].x,
        y: candidate[k].y,
        w: boxes?.steps?.[k]?.w ?? CARD_WIDTH,
        h: boxes?.steps?.[k]?.h ?? DEFAULT_CARD_HEIGHT,
      };
      if (segmentHitsBox(a.x, a.y, b.x, b.y, box, 12)) {
        cardHits += 1;
      }
    }
  }
  return cardHits * 1200 + totalDist;
}

function layoutSignature(candidate, keys) {
  return keys
    .map((k) => `${k}:${Math.round((candidate[k]?.x ?? 0) / 16)},${Math.round((candidate[k]?.y ?? 0) / 16)}`)
    .join("|");
}

/**
 * Generates up to 5 best distinct non-overlapping card arrangements below the orchestrator.
 */
function generateLayoutCandidates(steps, edges, boxes, viewportWidth) {
  const n = steps.length;
  if (n === 0) return [];
  const keys = steps.map((s) => s.stepKey);
  const maxCardH = Math.max(
    DEFAULT_CARD_HEIGHT,
    ...keys.map((k) => Math.ceil(boxes?.steps?.[k]?.h ?? DEFAULT_CARD_HEIGHT)),
  );
  const orchBottom = boxes?.orchestrator
    ? Math.round(boxes.orchestrator.y + boxes.orchestrator.h)
    : 112;
  const startY = Math.max(152, orchBottom + 56);
  const availW = Math.max(660, (viewportWidth || 840) - 44);
  const orchCenterX = boxes?.orchestrator
    ? boxes.orchestrator.x + boxes.orchestrator.w / 2
    : Math.max(360, availW / 2);

  const cellW = CARD_WIDTH + 64;
  const maxCols = Math.max(2, Math.min(4, Math.floor((availW + 48) / cellW)));

  const buildGrid = (cols, staggerX = 0, snake = false, extraGapX = 64, extraGapY = 62) => {
    const stepW = CARD_WIDTH + extraGapX;
    const stepH = maxCardH + extraGapY;
    const out = {};
    const rows = Math.ceil(n / cols);
    for (let r = 0; r < rows; r += 1) {
      const rowStart = r * cols;
      const rowKeys = keys.slice(rowStart, rowStart + cols);
      if (snake && r % 2 === 1) rowKeys.reverse();
      const rowSpan = rowKeys.length * CARD_WIDTH + Math.max(0, rowKeys.length - 1) * extraGapX;
      const rowOriginX = Math.max(
        20,
        Math.round(orchCenterX - rowSpan / 2 + (r % 2 === 1 ? staggerX : 0)),
      );
      rowKeys.forEach((key, c) => {
        out[key] = {
          x: Math.round(rowOriginX + c * stepW),
          y: Math.round(startY + r * stepH),
        };
      });
    }
    return resolveLayoutOverlaps(out, keys, boxes, startY);
  };

  // Strategy 1: Balanced Top-Down Grid
  const balancedCols = clamp(Math.ceil(Math.sqrt(n)), 2, maxCols);
  const candBalanced = buildGrid(balancedCols, 0, false, 68, 66);

  // Strategy 2: Staggered Brick Matrix (clear vertical sightlines from orchestrator)
  const candBrick = buildGrid(
    Math.min(maxCols, Math.max(2, balancedCols)),
    Math.round(cellW * 0.44),
    false,
    72,
    66,
  );

  // Strategy 3: Topological Swimlanes (BFS depth from orchestrator/edges)
  const depthMap = new Map();
  const adj = new Map();
  for (const k of keys) adj.set(k, []);
  for (const edge of edges) {
    if (edge.from === ORCHESTRATOR) {
      if (!depthMap.has(edge.to)) depthMap.set(edge.to, 0);
    } else if (adj.has(edge.from) && edge.to && edge.from !== edge.to) {
      adj.get(edge.from).push(edge.to);
    }
  }
  const queue = keys.filter((k) => depthMap.has(k));
  if (queue.length === 0 && keys.length > 0) {
    depthMap.set(keys[0], 0);
    queue.push(keys[0]);
  }
  while (queue.length > 0) {
    const curr = queue.shift();
    const d = depthMap.get(curr) ?? 0;
    for (const next of adj.get(curr) || []) {
      if (!depthMap.has(next)) {
        depthMap.set(next, d + 1);
        queue.push(next);
      }
    }
  }
  let maxDepth = 0;
  for (const k of keys) {
    if (!depthMap.has(k)) depthMap.set(k, maxDepth);
    maxDepth = Math.max(maxDepth, depthMap.get(k));
  }
  const tierGroups = new Map();
  for (const k of keys) {
    const d = depthMap.get(k) ?? 0;
    const list = tierGroups.get(d) || [];
    list.push(k);
    tierGroups.set(d, list);
  }
  const rawTopo = {};
  let cursorY = startY;
  const sortedTiers = Array.from(tierGroups.keys()).sort((a, b) => a - b);
  // If all nodes landed on tier 0 (all direct from orchestrator), group 2-3 per tier diagonally.
  if (sortedTiers.length <= 1 && n > 2) {
    const perRow = Math.min(3, Math.max(2, Math.ceil(n / 2)));
    for (let i = 0; i < n; i += 1) {
      const r = Math.floor(i / perRow);
      const c = i % perRow;
      const countInRow = Math.min(perRow, n - r * perRow);
      const span = countInRow * CARD_WIDTH + (countInRow - 1) * 76;
      rawTopo[keys[i]] = {
        x: Math.max(24, Math.round(orchCenterX - span / 2 + c * (CARD_WIDTH + 76))),
        y: Math.round(startY + r * (maxCardH + 74)),
      };
    }
  } else {
    for (const tier of sortedTiers) {
      const tierKeys = tierGroups.get(tier) || [];
      const rowCap = Math.max(2, maxCols);
      for (let offset = 0; offset < tierKeys.length; offset += rowCap) {
        const chunk = tierKeys.slice(offset, offset + rowCap);
        const span = chunk.length * CARD_WIDTH + Math.max(0, chunk.length - 1) * 68;
        const originX = Math.max(20, Math.round(orchCenterX - span / 2));
        chunk.forEach((k, idx) => {
          rawTopo[k] = { x: Math.round(originX + idx * (CARD_WIDTH + 68)), y: cursorY };
        });
        cursorY += maxCardH + 70;
      }
    }
  }
  const candTopo = resolveLayoutOverlaps(rawTopo, keys, boxes, startY);

  // Strategy 4: Horseshoe / Serpentine Flow (ideal for feedback/retry loops)
  const candHorseshoe = buildGrid(
    Math.min(maxCols, Math.max(2, Math.ceil(n / 2))),
    0,
    true,
    76,
    72,
  );

  // Strategy 5: Dual-Column Spine with wide central routing corridor
  const rawSpine = {};
  const spineGapX = 112;
  const spineSpan = CARD_WIDTH * 2 + spineGapX;
  const spineLeftX = Math.max(20, Math.round(orchCenterX - spineSpan / 2));
  const spineRightX = spineLeftX + CARD_WIDTH + spineGapX;
  keys.forEach((k, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    rawSpine[k] = {
      x: col === 0 ? spineLeftX : spineRightX,
      y: Math.round(startY + row * (maxCardH + 58) + (col === 1 ? 26 : 0)),
    };
  });
  const candSpine = resolveLayoutOverlaps(rawSpine, keys, boxes, startY);

  // Strategy 6: Gentle Fan / V-Arc so orchestrator links fan outward without crossing
  const rawArc = {};
  const arcCols = Math.min(4, Math.max(2, n));
  keys.forEach((k, idx) => {
    const col = idx % arcCols;
    const band = Math.floor(idx / arcCols);
    const bandCount = Math.min(arcCols, n - band * arcCols);
    const span = bandCount * CARD_WIDTH + Math.max(0, bandCount - 1) * 62;
    const originX = Math.max(20, Math.round(orchCenterX - span / 2));
    const normCenter = bandCount > 1 ? Math.abs(col - (bandCount - 1) / 2) / ((bandCount - 1) / 2) : 0;
    const arcDrop = Math.round((1 - normCenter) * 48);
    rawArc[k] = {
      x: Math.round(originX + col * (CARD_WIDTH + 62)),
      y: Math.round(startY + band * (maxCardH + 92) + arcDrop),
    };
  });
  const candArc = resolveLayoutOverlaps(rawArc, keys, boxes, startY);

  // Strategy 7: Cascading Diagonal Steps
  const rawCascade = {};
  keys.forEach((k, idx) => {
    const band = idx % 3;
    rawCascade[k] = {
      x: Math.round(28 + band * Math.round((availW - CARD_WIDTH - 48) / 2)),
      y: Math.round(startY + idx * Math.round(maxCardH * 0.56) + (band === 1 ? 18 : 0)),
    };
  });
  const candCascade = resolveLayoutOverlaps(rawCascade, keys, boxes, startY);

  const unique = [];
  const seen = new Set();
  for (const cand of [
    candTopo,
    candBalanced,
    candBrick,
    candHorseshoe,
    candSpine,
    candArc,
    candCascade,
  ]) {
    const sig = layoutSignature(cand, keys);
    if (!seen.has(sig)) {
      seen.add(sig);
      unique.push({
        layout: cand,
        score: scoreCandidateLayout(cand, edges, boxes),
        sig,
      });
    }
  }

  unique.sort((a, b) => a.score - b.score);
  return unique.slice(0, 5);
}

function pickRandomBestLayout(steps, edges, boxes, viewportWidth, currentLayout, hasLayout) {
  const candidates = generateLayoutCandidates(steps, edges, boxes, viewportWidth);
  if (candidates.length === 0) return null;
  const orderedKeys = steps.map((s) => s.stepKey);
  const currentSig = hasLayout ? layoutSignature(currentLayout, orderedKeys) : "";
  const filtered = candidates.filter((c) => c.sig !== currentSig);
  const pool = filtered.length > 0 ? filtered : candidates;
  return pool[Math.floor(Math.random() * pool.length)] || null;
}

function NewLoopForm({ busy, onCreate }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [maxAttempts, setMaxAttempts] = useState("3");
  const [formError, setFormError] = useState("");

  async function submit(event) {
    event.preventDefault();
    setFormError("");
    if (!name.trim()) {
      setFormError("A loop name is required.");
      return;
    }
    const created = await onCreate({
      name: name.trim(),
      description: description.trim() || null,
      max_attempts: Math.max(1, Number(maxAttempts) || 1),
    });
    if (created) {
      setName("");
      setDescription("");
      setMaxAttempts("3");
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
            <li key={agent.id ?? agent.name}>
              <div
                className="loop-agent-chip"
                data-agent={agent.name}
                draggable={!busy}
                onDragStart={(event) => {
                  event.dataTransfer.setData(AGENT_MIME, agent.name);
                  event.dataTransfer.setData("text/plain", `agent:${agent.name}`);
                  event.dataTransfer.effectAllowed = "copy";
                  onDragAgentStart?.(agent.name);
                }}
                onDragEnd={() => {
                  onDragAgentEnd?.();
                }}
                title={`Drag ${agent.name} onto the canvas`}
              >
                <span className="loop-agent-grip" aria-hidden="true">
                  ⠿
                </span>
                <span className="loop-agent-name">{agent.name}</span>
                <button
                  type="button"
                  className="mini"
                  disabled={busy}
                  onClick={() => onAdd(agent.name)}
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

function buildLoopEdges(steps, routes) {
  const activeSteps = steps.filter((step) => step.active !== false);
  const activeKeys = new Set(activeSteps.map((step) => step.stepKey));
  const routeRows = orderedRoutes(routes);
  // All rows by source step, including ones pointing at inactive or missing
  // steps so cards can flag dangling targets; the edge loop below skips those.
  const routeTargets = new Map();
  for (const route of routeRows) {
    if (!route) continue;
    const list = routeTargets.get(route.fromStepKey) || [];
    list.push(route);
    routeTargets.set(route.fromStepKey, list);
  }
  const rawEdges = [];
  let orderSequence = 0;

  // All orchestration order links originate from the central ORCHESTRATOR card with sequence numbers.
  for (let index = 0; index < activeSteps.length; index += 1) {
    const step = activeSteps[index];
    const prev = index > 0 ? activeSteps[index - 1] : null;
    const prevOutgoing = prev ? routeTargets.get(prev.stepKey) || [] : [];
    const prevOverridesNext =
      prev &&
      (prev.finalStep ||
        prevOutgoing.some((route) => activeKeys.has(route.toStepKey)));

    if (index === 0 || !prevOverridesNext) {
      orderSequence += 1;
      rawEdges.push({
        id: `order:${step.stepKey}`,
        from: ORCHESTRATOR,
        to: step.stepKey,
        kind: "order",
        sequence: orderSequence,
        explicit: false,
      });
    }

    for (const route of routeTargets.get(step.stepKey) || []) {
      if (!activeKeys.has(route.toStepKey)) continue;
      const outcome = String(route.conditionOutcome || "ANY").toUpperCase();
      const kind =
        outcome === "FAILURE"
          ? "error"
          : routeHasMatchers(route)
            ? "conditional"
            : "success";
      rawEdges.push({
        id: `route:${step.stepKey}->${route.toStepKey}:${route.priority ?? 0}`,
        from: step.stepKey,
        to: route.toStepKey,
        kind,
        explicit: true,
        route,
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

  return { activeSteps, activeKeys, rawEdges, edges, routeTargets };
}

function LoopGraph({
  loop,
  steps,
  routes,
  layout,
  busy,
  isDirty,
  canUndo,
  selectedStepKey,
  selectedEdgeId,
  draggingAgentName,
  pendingPlacement,
  onClearPendingPlacement,
  onPreviewLayout,
  onCommitLayout,
  onUndo,
  onReset,
  onSave,
  onSelectStep,
  onSelectEdge,
  onEditStep,
  onSelectLoop,
  onConnect,
  onClearConnection,
  onClearSingleConnection,
  onAddAgent,
  onInsertAgentOnEdge,
  swapKeys,
  onToggleSwapStep,
  onSwapSteps,
  onClearSwap,
}) {
  const viewportRef = useRef(null);
  const canvasRef = useRef(null);
  const orchestratorRef = useRef(null);
  const nodeRefs = useRef(new Map());
  const lastClickRef = useRef({ key: null, time: 0 });
  const movingRef = useRef(false);
  const dragStartLayoutRef = useRef(null);
  const draggingStepRef = useRef(null);
  const layoutRef = useRef(layout);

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
  const [dropEdgeId, setDropEdgeId] = useState(null);
  const [connecting, setConnecting] = useState(null);
  const [moving, setMoving] = useState(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState(null);
  const [guidePrefs, setGuidePrefs] = useState(() => readSavedGuides());
  const guidePrefsRef = useRef(guidePrefs);
  const boxesRef = useRef(boxes);

  const showVerticalGuides = guidePrefs.vertical;
  const showHorizontalGuides = guidePrefs.horizontal;

  useEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  useEffect(() => {
    guidePrefsRef.current = guidePrefs;
    writeSavedGuides(guidePrefs);
  }, [guidePrefs]);

  useEffect(() => {
    boxesRef.current = boxes;
  }, [boxes]);

  function updateZoom(next) {
    const clamped = Math.min(1.5, Math.max(0.5, next));
    setZoom(Math.round(clamped * 10) / 10);
  }

  useEffect(() => {
    if (!isFullscreen && !selectedEdgeId && swapKeys.length === 0) return undefined;
    function onKeyDown(event) {
      if (event.key === "Escape") {
        if (swapKeys.length > 0) {
          onClearSwap?.();
        } else if (selectedEdgeId) {
          onSelectEdge(null);
        } else if (isFullscreen) {
          setIsFullscreen(false);
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isFullscreen, selectedEdgeId, swapKeys.length, onSelectEdge, onClearSwap]);

  const hasLayout = Object.keys(layout).length > 0;

  // Place newly created steps either at the dropped coordinates or an open slot (within the same draft batch).
  useEffect(() => {
    if (!pendingPlacement) return;
    const { stepKey, position, between } = pendingPlacement;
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
      let computedPos = position;
      if (!computedPos && Array.isArray(between) && between.length === 2) {
        const fromBox =
          between[0] === ORCHESTRATOR
            ? boxes.orchestrator
            : boxes.steps[between[0]];
        const toBox = boxes.steps[between[1]];
        if (fromBox && toBox) {
          computedPos = {
            x: Math.max(
              16,
              Math.round(
                (fromBox.x + fromBox.w / 2 + toBox.x + toBox.w / 2) / 2 -
                  CARD_WIDTH / 2,
              ),
            ),
            y: Math.max(
              16,
              Math.round(
                (fromBox.y + fromBox.h / 2 + toBox.y + toBox.h / 2) / 2 -
                  DEFAULT_CARD_HEIGHT / 2,
              ),
            ),
          };
        }
      }
      const nextPos =
        computedPos ||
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
      onPreviewLayout(seeded);
    }
    onClearPendingPlacement?.();
  }, [pendingPlacement, steps, boxes, zoom, onPreviewLayout, onClearPendingPlacement]);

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
      const rawX = Math.max(
        16,
        Math.round((event.clientX - rect.left) / zoom - moving.offsetX),
      );
      const rawY = Math.max(
        16,
        Math.round((event.clientY - rect.top) / zoom - moving.offsetY),
      );
      let nextX = rawX;
      let nextY = rawY;
      const prefs = guidePrefsRef.current;
      const movingSize = boxesRef.current?.steps?.[moving.key];
      if (movingSize && (prefs.vertical || prefs.horizontal)) {
        const rawBox = { x: rawX, y: rawY, w: movingSize.w, h: movingSize.h };
        const candidates = collectAlignmentCandidates(
          moving.key,
          boxesRef.current,
        );
        const matches = computeNearestCenterAlignments(
          rawBox,
          candidates,
          ALIGN_SNAP_TOLERANCE,
          prefs,
        );
        if (prefs.vertical) {
          const vCandidates = [matches.top, matches.bottom].filter(Boolean);
          if (vCandidates.length > 0) {
            vCandidates.sort((a, b) => a.offset - b.offset || a.dist - b.dist);
            nextX = Math.max(
              16,
              Math.round(vCandidates[0].cx - movingSize.w / 2),
            );
          }
        }
        if (prefs.horizontal) {
          const hCandidates = [matches.left, matches.right].filter(Boolean);
          if (hCandidates.length > 0) {
            hCandidates.sort((a, b) => a.offset - b.offset || a.dist - b.dist);
            nextY = Math.max(
              16,
              Math.round(hCandidates[0].cy - movingSize.h / 2),
            );
          }
        }
      }
      const next = {
        ...layoutRef.current,
        [moving.key]: { x: nextX, y: nextY },
      };
      layoutRef.current = next;
      onPreviewLayout(next);
    }
    function handleUp() {
      movingRef.current = false;
      const prevLayout = dragStartLayoutRef.current;
      dragStartLayoutRef.current = null;
      setMoving(null);
      if (
        prevLayout &&
        JSON.stringify(canonicalLayout(prevLayout)) !==
          JSON.stringify(canonicalLayout(layoutRef.current))
      ) {
        onCommitLayout(layoutRef.current, prevLayout);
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
  }, [moving, zoom, onPreviewLayout, onCommitLayout]);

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

  const { activeSteps, activeKeys, rawEdges, routeTargets, edges } = buildLoopEdges(
    steps,
    routes,
  );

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

  function resolveDroppedAgent(event) {
    const raw = event.dataTransfer.getData(AGENT_MIME);
    const plain = event.dataTransfer.getData("text/plain");
    return (
      raw ||
      (plain.startsWith("agent:") ? plain.slice("agent:".length) : "") ||
      draggingAgentName
    );
  }

  function overEdgeDrop(event, edge) {
    if (!isAgentDragEvent(event) || edge.kind === "error") return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    setAgentDropActive(false);
    if (dropEdgeId !== edge.id) setDropEdgeId(edge.id);
  }

  function leaveEdgeDrop(event, edge) {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    setDropEdgeId((prev) => (prev === edge.id ? null : prev));
  }

  function dropOnEdge(event, edge) {
    if (!isAgentDragEvent(event) || edge.kind === "error") return;
    const agent = resolveDroppedAgent(event);
    event.preventDefault();
    event.stopPropagation();
    setAgentDropActive(false);
    setDropEdgeId(null);
    if (!agent) return;
    const position =
      Object.keys(layoutRef.current).length > 0 && edge.geom
        ? {
            x: Math.max(16, Math.round(edge.geom.midX - CARD_WIDTH / 2)),
            y: Math.max(16, Math.round(edge.geom.midY - DEFAULT_CARD_HEIGHT / 2)),
          }
        : null;
    onInsertAgentOnEdge?.(agent, edge, position);
  }

  function dropOnCanvas(event) {
    if (!isAgentDragEvent(event)) return;
    const agent = resolveDroppedAgent(event);
    event.preventDefault();
    event.stopPropagation();
    setAgentDropActive(false);
    setDropEdgeId(null);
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
    dragStartLayoutRef.current = cloneLayout(layoutRef.current);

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
      onPreviewLayout(seeded);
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

  function regroupLayout() {
    if (steps.length === 0 || busy) return;
    const baseWidth = Math.max(520, Math.floor(viewportSize.width / zoom));
    const picked = pickRandomBestLayout(
      steps,
      rawEdges,
      boxes,
      baseWidth,
      layoutRef.current,
      hasLayout,
    );
    if (!picked) return;

    const prevLayout = cloneLayout(layoutRef.current);
    layoutRef.current = picked.layout;
    onCommitLayout(picked.layout, prevLayout, "Applied a regrouped canvas layout.");
  }

  const obstacles = [
    boxes.orchestrator,
    ...Object.values(boxes.steps || {}),
  ].filter(Boolean);

  const baseViewportW = Math.max(480, Math.floor(viewportSize.width / zoom));
  const baseViewportH = Math.max(420, Math.floor(viewportSize.height / zoom));
  const maxLayoutRight = hasLayout
    ? steps.reduce((max, step) => {
        const pos = layout[step.stepKey];
        return pos ? Math.max(max, pos.x + 280) : max;
      }, 0)
    : 0;
  const canvasWidth = Math.max(
    baseViewportW,
    maxLayoutRight,
    Math.ceil((boxes.maxRight || 0) + 44),
  );
  const canvasHeightLimit = Math.max(
    baseViewportH + 360,
    Math.ceil((boxes.maxBottom || 0) + 160),
  );
  const bounds = {
    minX: 10,
    minY: 10,
    maxX: canvasWidth - 10,
    maxY: canvasHeightLimit - 10,
  };

  // Pre-assign distinct endpoint slots per (nodeKey, side) so no two arrows ever share an endpoint.
  const boxForKey = (nodeKey) =>
    nodeKey === ORCHESTRATOR ? boxes.orchestrator : boxes.steps[nodeKey];

  const chosenSides = new Map();
  const sideBuckets = new Map();

  for (const edge of edges) {
    const fromBox = boxForKey(edge.from);
    const toBox = boxForKey(edge.to);
    if (!fromBox || !toBox || edge.from === edge.to) continue;
    const sides = choosePreferredSides(fromBox, toBox, obstacles, bounds);
    chosenSides.set(edge.id, sides);

    const fCenter = {
      x: fromBox.x + fromBox.w / 2,
      y: fromBox.y + fromBox.h / 2,
    };
    const tCenter = {
      x: toBox.x + toBox.w / 2,
      y: toBox.y + toBox.h / 2,
    };
    const pairKey = [edge.from, edge.to].sort().join("<->");

    const addBucketItem = (nodeKey, side, box, otherCenter) => {
      const bucketKey = portCoordKey(nodeKey, side);
      const list = sideBuckets.get(bucketKey) || [];
      const isHorizSide = side === "top" || side === "bottom";
      list.push({
        edgeId: edge.id,
        role: nodeKey === edge.from ? "from" : "to",
        otherAxis: isHorizSide ? otherCenter.x : otherCenter.y,
        pairKey,
        kind: edge.kind,
        box,
        side,
      });
      sideBuckets.set(bucketKey, list);
    };

    addBucketItem(edge.from, sides.fromSide, fromBox, tCenter);
    addBucketItem(edge.to, sides.toSide, toBox, fCenter);
  }

  const assignedPorts = new Map();
  for (const list of sideBuckets.values()) {
    list.sort((a, b) => {
      if (Math.abs(a.otherAxis - b.otherAxis) > 1) {
        return a.otherAxis - b.otherAxis;
      }
      const pairCmp = a.pairKey.localeCompare(b.pairKey);
      if (pairCmp !== 0) return pairCmp;
      if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
      return a.edgeId.localeCompare(b.edgeId);
    });
    const total = list.length;
    list.forEach((item, index) => {
      const frac = total === 1 ? 0.5 : (index + 1) / (total + 1);
      const port = portAtFraction(item.box, item.side, frac);
      const entry = assignedPorts.get(item.edgeId) || {};
      if (item.role === "from") entry.fromPort = port;
      else entry.toPort = port;
      assignedPorts.set(item.edgeId, entry);
    });
  }

  // Route shorter/straighter edges first so long skip/error edges cleanly detour around them.
  const routingOrder = edges
    .map((edge, idx) => {
      const fromBox = boxForKey(edge.from);
      const toBox = boxForKey(edge.to);
      const dist =
        fromBox && toBox
          ? Math.hypot(
              toBox.x + toBox.w / 2 - (fromBox.x + fromBox.w / 2),
              toBox.y + toBox.h / 2 - (fromBox.y + fromBox.h / 2),
            )
          : 9999;
      return { edge, idx, dist, selfLoop: edge.from === edge.to ? 1 : 0 };
    })
    .sort((a, b) => a.selfLoop - b.selfLoop || a.dist - b.dist || a.idx - b.idx);

  const usedPortsMap = new Map();
  const routedSegments = [];
  const placedChips = [];
  const geomByEdgeId = new Map();

  for (const { edge } of routingOrder) {
    const from = boxForKey(edge.from);
    const to = boxForKey(edge.to);
    const pref = assignedPorts.get(edge.id) || {};
    const safeFromPort =
      pref.fromPort && from
        ? allocateFreePort(
            edge.from,
            from,
            pref.fromPort.side,
            pref.fromPort.side === "top" || pref.fromPort.side === "bottom"
              ? pref.fromPort.x
              : pref.fromPort.y,
            usedPortsMap,
          )
        : undefined;
    const safeToPort =
      pref.toPort && to
        ? allocateFreePort(
            edge.to,
            to,
            pref.toPort.side,
            pref.toPort.side === "top" || pref.toPort.side === "bottom"
              ? pref.toPort.x
              : pref.toPort.y,
            usedPortsMap,
          )
        : undefined;
    const geom = computeEdgeGeometry({
      edge,
      from,
      to,
      obstacles,
      preferredFromPort: safeFromPort,
      preferredToPort: safeToPort,
      usedPortsMap,
      routedSegments,
      placedChips,
      bounds,
    });
    if (geom) {
      geomByEdgeId.set(edge.id, geom);
      recordUsedPort(edge.from, geom.fromPort, usedPortsMap);
      recordUsedPort(edge.to, geom.toPort, usedPortsMap);
      if (geom.segments) routedSegments.push(...geom.segments);
      if (edge.explicit || edge.kind === "order") {
        placedChips.push({ x: geom.midX, y: geom.midY });
      }
    }
  }

  const edgeGeometries = edges.map((edge) => ({
    ...edge,
    geom: geomByEdgeId.get(edge.id) || null,
  }));

  const maxEdgeX = edgeGeometries.reduce(
    (max, item) => Math.max(max, item.geom?.maxX || 0),
    0,
  );
  const maxEdgeY = edgeGeometries.reduce(
    (max, item) => Math.max(max, item.geom?.maxY || 0),
    0,
  );

  const stageWidth = Math.max(canvasWidth, Math.ceil(maxEdgeX + 8));
  const svgWidth = stageWidth;
  const svgHeight = Math.max(
    baseViewportH,
    Math.ceil(boxes.maxBottom || 0),
    Math.ceil(maxEdgeY + 8),
  );
  const zoomPercent = Math.round(zoom * 100);

  const livePreviewD = connecting
    ? rubberBandPath(boxes.steps[connecting.sourceKey], connecting.cursor)
    : "";

  const effectiveSelectedEdge =
    edges.find((edge) => edge.id === selectedEdgeId) || null;
  const effectiveHoveredEdge =
    edges.find((edge) => edge.id === hoveredEdgeId) || null;
  const highlightedEdge = effectiveSelectedEdge || effectiveHoveredEdge || null;
  const hasSelectedEdge = Boolean(effectiveSelectedEdge);

  const stepByKey = new Map(steps.map((step) => [step.stepKey, step]));
  const formatEndpointLabel = (nodeKey) => {
    if (nodeKey === ORCHESTRATOR) return "Orchestrator";
    const found = stepByKey.get(nodeKey);
    return found ? stepTitle(found) : `#${nodeKey}`;
  };

  // Paint non-highlighted connectors first so hovered and selected connectors render cleanly on top.
  const orderedEdgeGeometries = edgeGeometries.slice().sort((a, b) => {
    const score = (item) =>
      effectiveSelectedEdge?.id === item.id
        ? 2
        : effectiveHoveredEdge?.id === item.id
          ? 1
          : 0;
    return score(a) - score(b);
  });

  const swapState = getSwapState(steps, swapKeys);

  let movingBox = null;
  let alignMatches = { top: null, bottom: null, left: null, right: null };
  if (moving && (showVerticalGuides || showHorizontalGuides)) {
    const baseStepBox = boxes.steps[moving.key];
    const livePos = layout[moving.key];
    if (baseStepBox) {
      movingBox = livePos
        ? { x: livePos.x, y: livePos.y, w: baseStepBox.w, h: baseStepBox.h }
        : baseStepBox;
      alignMatches = computeNearestCenterAlignments(
        movingBox,
        collectAlignmentCandidates(moving.key, boxes),
        ALIGN_TOLERANCE,
        guidePrefs,
      );
    }
  }
  const hasVerticalAlign = Boolean(alignMatches.top || alignMatches.bottom);
  const hasHorizontalAlign = Boolean(alignMatches.left || alignMatches.right);
  const alignedNeighborKeys = new Set(
    [
      alignMatches.top?.key,
      alignMatches.bottom?.key,
      alignMatches.left?.key,
      alignMatches.right?.key,
    ].filter(Boolean),
  );
  const guideCenterX = movingBox ? movingBox.x + movingBox.w / 2 : 0;
  const guideCenterY = movingBox ? movingBox.y + movingBox.h / 2 : 0;
  const alignedAxisX = (() => {
    const list = [alignMatches.top, alignMatches.bottom].filter(Boolean);
    if (list.length === 0) return guideCenterX;
    list.sort((a, b) => a.offset - b.offset || a.dist - b.dist);
    return Math.abs(list[0].dx) <= 1 ? list[0].cx : guideCenterX;
  })();
  const alignedAxisY = (() => {
    const list = [alignMatches.left, alignMatches.right].filter(Boolean);
    if (list.length === 0) return guideCenterY;
    list.sort((a, b) => a.offset - b.offset || a.dist - b.dist);
    return Math.abs(list[0].dy) <= 1 ? list[0].cy : guideCenterY;
  })();
  const alignSegments = movingBox
    ? [
        alignMatches.top
          ? {
              dir: "top",
              axis: "v",
              x1: alignedAxisX,
              y1: Math.min(alignMatches.top.y + alignMatches.top.h, movingBox.y),
              x2: alignedAxisX,
              y2: Math.max(alignMatches.top.y + alignMatches.top.h, movingBox.y),
              gap: alignMatches.top.gap,
              neighbor: alignMatches.top,
            }
          : null,
        alignMatches.bottom
          ? {
              dir: "bottom",
              axis: "v",
              x1: alignedAxisX,
              y1: Math.min(movingBox.y + movingBox.h, alignMatches.bottom.y),
              x2: alignedAxisX,
              y2: Math.max(movingBox.y + movingBox.h, alignMatches.bottom.y),
              gap: alignMatches.bottom.gap,
              neighbor: alignMatches.bottom,
            }
          : null,
        alignMatches.left
          ? {
              dir: "left",
              axis: "h",
              x1: Math.min(alignMatches.left.x + alignMatches.left.w, movingBox.x),
              y1: alignedAxisY,
              x2: Math.max(alignMatches.left.x + alignMatches.left.w, movingBox.x),
              y2: alignedAxisY,
              gap: alignMatches.left.gap,
              neighbor: alignMatches.left,
            }
          : null,
        alignMatches.right
          ? {
              dir: "right",
              axis: "h",
              x1: Math.min(movingBox.x + movingBox.w, alignMatches.right.x),
              y1: alignedAxisY,
              x2: Math.max(movingBox.x + movingBox.w, alignMatches.right.x),
              y2: alignedAxisY,
              gap: alignMatches.right.gap,
              neighbor: alignMatches.right,
            }
          : null,
      ].filter(Boolean)
    : [];

  function handleCanvasBackgroundClick(event) {
    if (
      event.target.closest(
        ".loop-node, .loop-orchestrator, .loop-edge-chip, .loop-edge-seq, .loop-edge-hit, button",
      )
    ) {
      return;
    }
    if (selectedEdgeId) onSelectEdge(null);
    if (swapState.keys.length > 0) onClearSwap?.();
  }

  return (
    <div className={`loop-workspace ${isFullscreen ? "is-fullscreen" : ""}`}>
      <div className="loop-toolbar">
        <div className="loop-toolbar-hints">
          {effectiveSelectedEdge ? (
            <div className={`loop-trace-banner kind-${effectiveSelectedEdge.kind}`}>
              <span className="loop-trace-badge">
                {effectiveSelectedEdge.kind === "order"
                  ? `Order #${effectiveSelectedEdge.sequence}`
                  : effectiveSelectedEdge.kind === "error"
                    ? "Error route"
                    : effectiveSelectedEdge.kind === "conditional"
                      ? "Conditional route"
                      : "Success route"}
              </span>
              <span className="loop-trace-path">
                <strong>{formatEndpointLabel(effectiveSelectedEdge.from)}</strong>
                <span aria-hidden="true"> → </span>
                <strong>{formatEndpointLabel(effectiveSelectedEdge.to)}</strong>
              </span>
              <button
                type="button"
                className="loop-trace-clear"
                onClick={() => onSelectEdge(null)}
                title="Clear connector highlight (Esc)"
              >
                Clear
              </button>
            </div>
          ) : swapState.keys.length > 0 ? (
            <div className="loop-trace-banner loop-swap-banner" role="status">
              <span className="loop-trace-badge">
                {`Swap ${swapState.keys.length}/2`}
              </span>
              <span className="loop-trace-path">
                {swapState.keys.length === 1 ? (
                  <>
                    <strong>{stepTitle(swapState.first)}</strong>
                    <span className="muted"> · Shift-click another step</span>
                  </>
                ) : (
                  <>
                    <strong>{stepTitle(swapState.first)}</strong>
                    <span aria-hidden="true"> ⇄ </span>
                    <strong>{stepTitle(swapState.second)}</strong>
                  </>
                )}
              </span>
              {swapState.keys.length === 2 && (
                <button
                  type="button"
                  className="loop-swap-action"
                  disabled={busy}
                  onClick={onSwapSteps}
                  title="Swap card positions and trade order, final flag, and routes to preserve the workflow"
                >
                  Swap steps
                </button>
              )}
              <button
                type="button"
                className="loop-trace-clear"
                onClick={onClearSwap}
                title="Cancel swap selection (Esc)"
              >
                Cancel
              </button>
            </div>
          ) : (
            <>
              <span>
                Shift-click 2 to <strong>swap</strong>
              </span>
              <span className="loop-sep" aria-hidden="true">·</span>
              <span>
                Click connector to <strong>trace</strong>
              </span>
              <span className="loop-sep" aria-hidden="true">·</span>
              <span>
                Drag <strong>ok →</strong> / <strong>err →</strong>
              </span>
              <span className="loop-sep" aria-hidden="true">·</span>
              <span>Drag <strong>⠿</strong> to move</span>
            </>
          )}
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
          <div
            className="loop-align-controls"
            role="group"
            aria-label="Alignment guide lines"
          >
            <button
              type="button"
              className={`loop-align-btn ${showVerticalGuides ? "is-active" : ""}`}
              onClick={() =>
                setGuidePrefs((prev) => ({ ...prev, vertical: !prev.vertical }))
              }
              aria-pressed={showVerticalGuides}
              aria-label="Toggle vertical alignment guide lines"
              title={
                showVerticalGuides
                  ? "Hide vertical alignment lines"
                  : "Show vertical alignment lines when moving cards"
              }
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <line x1="8" y1="2" x2="8" y2="14" strokeDasharray="2.5 2.5" />
                <rect x="4" y="4.5" width="8" height="7" rx="1.2" opacity="0.55" />
              </svg>
              <span>V</span>
            </button>
            <button
              type="button"
              className={`loop-align-btn ${showHorizontalGuides ? "is-active" : ""}`}
              onClick={() =>
                setGuidePrefs((prev) => ({
                  ...prev,
                  horizontal: !prev.horizontal,
                }))
              }
              aria-pressed={showHorizontalGuides}
              aria-label="Toggle horizontal alignment guide lines"
              title={
                showHorizontalGuides
                  ? "Hide horizontal alignment lines"
                  : "Show horizontal alignment lines when moving cards"
              }
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <line x1="2" y1="8" x2="14" y2="8" strokeDasharray="2.5 2.5" />
                <rect x="4.5" y="4" width="7" height="8" rx="1.2" opacity="0.55" />
              </svg>
              <span>H</span>
            </button>
          </div>
          {steps.length > 0 && (
            <button
              type="button"
              className="mini"
              disabled={busy}
              onClick={regroupLayout}
              title="Generate 5 optimal layouts and apply one randomly — click again to try another"
            >
              Regroup
            </button>
          )}
          {isFullscreen && (
            <>
              <span className="action-divider" aria-hidden="true" />
              <button
                type="button"
                className="mini"
                disabled={busy || !canUndo}
                onClick={onUndo}
                title="Undo last change"
              >
                Undo
              </button>
              <button
                type="button"
                className="mini"
                disabled={busy || !isDirty}
                onClick={onReset}
                title="Discard unsaved changes"
              >
                Reset
              </button>
              <button
                type="button"
                className="primary loop-save-btn"
                disabled={busy || !isDirty}
                onClick={onSave}
              >
                {busy ? "Saving…" : "Save"}
              </button>
            </>
          )}
          <span className="action-divider" aria-hidden="true" />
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
        className={`loop-canvas-viewport ${agentDropActive ? "is-agent-drop-active" : ""} ${
          showVerticalGuides ? "has-guides-v" : ""
        } ${showHorizontalGuides ? "has-guides-h" : ""} ${
          moving ? "is-align-dragging" : ""
        }`}
        style={{
          backgroundSize:
            showVerticalGuides || showHorizontalGuides
              ? `${Math.round(40 * zoom)}px ${Math.round(40 * zoom)}px`
              : `${Math.round(20 * zoom)}px ${Math.round(20 * zoom)}px`,
        }}
        onClick={handleCanvasBackgroundClick}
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
            } ${hasSelectedEdge ? "has-selected-edge" : ""}`}
            style={{
              width: `${stageWidth}px`,
              minHeight: `${svgHeight}px`,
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
                id="loop-arrow-success-active"
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="7.5"
                markerHeight="7.5"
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
                id="loop-arrow-order-active"
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="7.5"
                markerHeight="7.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" className="loop-arrow-head order-active" />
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
              <marker
                id="loop-arrow-error-active"
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="7.5"
                markerHeight="7.5"
                orient="auto-start-reverse"
              >
                <path
                  d="M 0 1 L 10 5 L 0 9 z"
                  className="loop-arrow-head error"
                />
              </marker>
              <marker
                id="loop-arrow-conditional"
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="6.5"
                markerHeight="6.5"
                orient="auto-start-reverse"
              >
                <path
                  d="M 0 1 L 10 5 L 0 9 z"
                  className="loop-arrow-head conditional"
                />
              </marker>
              <marker
                id="loop-arrow-conditional-active"
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="7.5"
                markerHeight="7.5"
                orient="auto-start-reverse"
              >
                <path
                  d="M 0 1 L 10 5 L 0 9 z"
                  className="loop-arrow-head conditional"
                />
              </marker>
            </defs>
            {orderedEdgeGeometries.map((edge) => {
              if (!edge.geom) return null;
              const isSelected = effectiveSelectedEdge?.id === edge.id;
              const isHovered = effectiveHoveredEdge?.id === edge.id;
              const isActive = isSelected || isHovered;
              const isDimmed = hasSelectedEdge && !isSelected && !isHovered;
              return (
                <g key={edge.id}>
                  {isActive && (
                    <path
                      className={`loop-edge-halo ${edge.kind} ${isSelected ? "is-selected" : ""}`}
                      d={edge.geom.d}
                    />
                  )}
                  <path
                    className={`loop-edge ${edge.kind} ${isSelected ? "is-selected" : ""} ${
                      isHovered ? "is-hovered" : ""
                    } ${isDimmed ? "is-dimmed" : ""}`}
                    d={edge.geom.d}
                    markerEnd={`url(#loop-arrow-${edge.kind}${isActive ? "-active" : ""})`}
                  />
                  <path
                    className="loop-edge-hit"
                    d={edge.geom.d}
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelectEdge(isSelected ? null : edge.id);
                    }}
                    onMouseEnter={() => setHoveredEdgeId(edge.id)}
                    onMouseLeave={() =>
                      setHoveredEdgeId((prev) => (prev === edge.id ? null : prev))
                    }
                  />
                </g>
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

          {movingBox && (showVerticalGuides || showHorizontalGuides) && (
            <svg
              className="loop-align-overlay"
              width={svgWidth}
              height={svgHeight}
              aria-hidden="true"
            >
              {showVerticalGuides && (
                <line
                  className={`loop-align-axis ${hasVerticalAlign ? "is-matched" : ""}`}
                  x1={alignedAxisX}
                  y1={0}
                  x2={alignedAxisX}
                  y2={svgHeight}
                />
              )}
              {showHorizontalGuides && (
                <line
                  className={`loop-align-axis ${hasHorizontalAlign ? "is-matched" : ""}`}
                  x1={0}
                  y1={alignedAxisY}
                  x2={svgWidth}
                  y2={alignedAxisY}
                />
              )}
              {alignSegments.map((seg) => {
                const labelX = (seg.x1 + seg.x2) / 2;
                const labelY = (seg.y1 + seg.y2) / 2;
                const showGap = seg.gap >= 24;
                const badgeW = Math.max(30, String(seg.gap).length * 7 + 18);
                return (
                  <g key={`align-${seg.dir}`} className="loop-align-segment">
                    <line
                      className="loop-align-halo"
                      x1={seg.x1}
                      y1={seg.y1}
                      x2={seg.x2}
                      y2={seg.y2}
                    />
                    <line
                      className="loop-align-line"
                      x1={seg.x1}
                      y1={seg.y1}
                      x2={seg.x2}
                      y2={seg.y2}
                    />
                    <circle className="loop-align-dot" cx={seg.x1} cy={seg.y1} r="3.5" />
                    <circle className="loop-align-dot" cx={seg.x2} cy={seg.y2} r="3.5" />
                    {seg.axis === "v" ? (
                      <line
                        className="loop-align-center-tick"
                        x1={alignedAxisX}
                        y1={seg.neighbor.y}
                        x2={alignedAxisX}
                        y2={seg.neighbor.y + seg.neighbor.h}
                      />
                    ) : (
                      <line
                        className="loop-align-center-tick"
                        x1={seg.neighbor.x}
                        y1={alignedAxisY}
                        x2={seg.neighbor.x + seg.neighbor.w}
                        y2={alignedAxisY}
                      />
                    )}
                    {showGap && (
                      <g transform={`translate(${Math.round(labelX)}, ${Math.round(labelY)})`}>
                        <rect
                          className="loop-align-badge-bg"
                          x={-badgeW / 2}
                          y={-9}
                          width={badgeW}
                          height={18}
                          rx={9}
                        />
                        <text
                          className="loop-align-badge-text"
                          textAnchor="middle"
                          dominantBaseline="central"
                        >
                          {seg.gap}px
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </svg>
          )}

          {/* Sequence badges on orchestrator order links & interactive midpoint tags on explicit ok/err routes */}
          {edgeGeometries.map((edge) => {
            if (!edge.geom) return null;
            const isSelected = effectiveSelectedEdge?.id === edge.id;
            const isHovered = effectiveHoveredEdge?.id === edge.id;
            const isDimmed = hasSelectedEdge && !isSelected && !isHovered;
            const isEdgeDrop = dropEdgeId === edge.id;
            if (edge.kind === "order" && edge.sequence != null) {
              return (
                <button
                  key={`seq-${edge.id}`}
                  type="button"
                  className={`loop-edge-seq tabular ${isSelected ? "is-selected" : ""} ${
                    isHovered ? "is-hovered" : ""
                  } ${isDimmed ? "is-dimmed" : ""} ${
                    isEdgeDrop ? "is-agent-drop-active" : ""
                  }`}
                  style={{
                    left: `${Math.round(edge.geom.midX)}px`,
                    top: `${Math.round(edge.geom.midY)}px`,
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectEdge(isSelected ? null : edge.id);
                  }}
                  onDragOver={(event) => overEdgeDrop(event, edge)}
                  onDragLeave={(event) => leaveEdgeDrop(event, edge)}
                  onDrop={(event) => dropOnEdge(event, edge)}
                  onMouseEnter={() => setHoveredEdgeId(edge.id)}
                  onMouseLeave={() =>
                    setHoveredEdgeId((prev) => (prev === edge.id ? null : prev))
                  }
                  title={`Click to trace or drop an agent to insert before ${formatEndpointLabel(edge.to)} (order #${edge.sequence})`}
                  aria-label={`Trace order ${edge.sequence} to ${formatEndpointLabel(edge.to)}`}
                  aria-pressed={isSelected}
                >
                  {edge.sequence}
                </button>
              );
            }
            if (!edge.explicit) return null;
            return (
              <div
                key={`chip-${edge.id}`}
                className={`loop-edge-chip ${edge.kind} ${isSelected ? "is-selected" : ""} ${
                  isHovered ? "is-hovered" : ""
                } ${isDimmed ? "is-dimmed" : ""} ${
                  isEdgeDrop ? "is-agent-drop-active" : ""
                }`}
                style={{
                  left: `${Math.round(edge.geom.midX)}px`,
                  top: `${Math.round(edge.geom.midY)}px`,
                }}
                onDragOver={(event) => overEdgeDrop(event, edge)}
                onDragLeave={(event) => leaveEdgeDrop(event, edge)}
                onDrop={(event) => dropOnEdge(event, edge)}
                onMouseEnter={() => setHoveredEdgeId(edge.id)}
                onMouseLeave={() =>
                  setHoveredEdgeId((prev) => (prev === edge.id ? null : prev))
                }
              >
                <button
                  type="button"
                  className="loop-edge-chip-label"
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectEdge(isSelected ? null : edge.id);
                  }}
                  aria-pressed={isSelected}
                  title={
                    edge.kind === "success"
                      ? `Click to trace or drop an agent to insert between ${formatEndpointLabel(edge.from)} → ${formatEndpointLabel(edge.to)}`
                      : `Click to trace ${edge.kind} route: ${formatEndpointLabel(edge.from)} → ${formatEndpointLabel(edge.to)}`
                  }
                >
                  {edge.kind === "error"
                    ? "err"
                    : edge.kind === "conditional"
                      ? "if"
                      : "ok"}
                </button>
                <button
                  type="button"
                  className="loop-edge-chip-remove"
                  disabled={busy}
                  onClick={(event) => {
                    event.stopPropagation();
                    onClearSingleConnection(
                      edge.from,
                      edge.kind,
                      edge.route?.priority,
                    );
                  }}
                  title={`Remove ${edge.kind} route from ${edge.from} to ${edge.to}`}
                  aria-label={`Remove ${edge.kind} route from ${edge.from} to ${edge.to}`}
                >
                  ×
                </button>
              </div>
            );
          })}

          <article
            ref={orchestratorRef}
            data-orchestrator="true"
            className={`loop-orchestrator ${
              dropTarget === ORCHESTRATOR ? "is-drop-target" : ""
            } ${!selectedStepKey && !hasSelectedEdge ? "is-selected" : ""} ${
              highlightedEdge?.from === ORCHESTRATOR ? "is-edge-source" : ""
            } ${
              highlightedEdge?.to === ORCHESTRATOR ? "is-edge-target" : ""
            } ${
              alignedNeighborKeys.has(ORCHESTRATOR) ? "is-align-match" : ""
            } ${
              hasSelectedEdge &&
              highlightedEdge?.from !== ORCHESTRATOR &&
              highlightedEdge?.to !== ORCHESTRATOR
                ? "is-edge-dimmed"
                : ""
            }`}
            onClick={(event) => {
              event.stopPropagation();
              onSelectLoop();
            }}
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
              const outgoing = routeTargets.get(key) || [];
              const defaultRow = (outcome) =>
                outgoing.find(
                  (row) =>
                    String(row.conditionOutcome || "ANY").toUpperCase() ===
                      outcome && isDefaultRoute(row),
                );
              const successRow = defaultRow("SUCCESS") || defaultRow("ANY");
              const errorRow = defaultRow("FAILURE");
              const conditionalCount =
                outgoing.filter(routeHasMatchers).length;
              const missingSuccess =
                successRow && !activeKeys.has(successRow.toStepKey);
              const missingError =
                errorRow && !activeKeys.has(errorRow.toStepKey);
              const isDrop = dropTarget === key;
              const isEdgeSource = highlightedEdge?.from === key;
              const isEdgeTarget = highlightedEdge?.to === key;
              const isEdgeDimmed =
                hasSelectedEdge && !isEdgeSource && !isEdgeTarget;
              const swapIndex = swapState.keys.indexOf(key);
              const isSwapSelected = swapIndex !== -1;
              const isSwapDimmed = swapState.keys.length > 0 && !isSwapSelected;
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
                    isSwapSelected ? "is-swap-selected" : "",
                    isSwapDimmed ? "is-swap-dimmed" : "",
                    isEdgeSource ? "is-edge-source" : "",
                    isEdgeTarget ? "is-edge-target" : "",
                    isEdgeDimmed ? "is-edge-dimmed" : "",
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
                    moving?.key === key && (hasVerticalAlign || hasHorizontalAlign)
                      ? "is-align-active"
                      : "",
                    alignedNeighborKeys.has(key) ? "is-align-match" : "",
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
                  onMouseDown={(event) => {
                    // Prevent browser range text selection on Shift-click.
                    if (event.shiftKey) event.preventDefault();
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (event.shiftKey) {
                      window.getSelection?.()?.removeAllRanges();
                      onToggleSwapStep(key);
                      lastClickRef.current = { key: null, time: 0 };
                      return;
                    }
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
                      if (event.shiftKey) onToggleSwapStep(key);
                      else onSelectStep(key);
                    }
                  }}
                  tabIndex={0}
                  title={
                    inactive
                      ? "Inactive step — click to inspect · Shift-click to swap"
                      : isSwapSelected
                        ? `Swap slot ${swapIndex + 1} — Shift-click to remove`
                        : "Click to select · Shift-click to swap · Double-click to edit"
                  }
                  aria-pressed={isSwapSelected ? true : undefined}
                  aria-label={`Step ${stepTitle(step)}${isSwapSelected ? `, selected for swap slot ${swapIndex + 1}` : ""}. Use the drag handle to move, Shift-click to swap, or drag ok or err port to connect.`}
                >
                  <header className="loop-node-head">
                    <span className={`loop-role role-${roleValue(step.role)}`}>
                      {roleLabel(step.role)}
                    </span>
                    {isSwapSelected ? (
                      <span className="loop-swap-tag">Swap {swapIndex + 1}</span>
                    ) : selectedStepKey === key ? (
                      <span className="loop-selected-tag">Selected</span>
                    ) : null}
                    {isEdgeSource && (
                      <span className="loop-trace-endpoint-tag from">From</span>
                    )}
                    {isEdgeTarget && (
                      <span className="loop-trace-endpoint-tag to">To</span>
                    )}
                    {step.finalStep && <span className="loop-flag">Final</span>}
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

                  <footer className="loop-node-foot">
                    <span className="mono tabular">
                      #{step.stepKey} · {step.stepOrder}
                    </span>
                    <span className="loop-node-routes">
                      <span
                        className={`loop-handoff ${
                          successRow ? "" : "muted"
                        } ${missingSuccess ? "is-missing" : ""}`}
                        title="Route after the step succeeds"
                      >
                        {successRow
                          ? `ok → ${successRow.toStepKey}`
                          : "ok · order"}
                      </span>
                      {conditionalCount > 0 && (
                        <span
                          className="loop-handoff kind-conditional"
                          title={`${conditionalCount} conditional route${conditionalCount === 1 ? "" : "s"} out of this step`}
                        >
                          {`+${conditionalCount} cond`}
                        </span>
                      )}
                      <span
                        className={`loop-handoff ${
                          errorRow ? "error" : "muted"
                        } ${missingError ? "is-missing" : ""}`}
                        title="Route after the step fails"
                      >
                        {errorRow
                          ? `err → ${errorRow.toStepKey}`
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

function LoopSettings({ loop, busy, onSave, onDelete, onClone }) {
  const [description, setDescription] = useState(loop.description || "");
  const [maxAttempts, setMaxAttempts] = useState(String(loop.maxAttempts ?? 3));
  const [active, setActive] = useState(loop.active !== false);
  const [formError, setFormError] = useState("");
  const [cloneName, setCloneName] = useState(`${loop.name} copy`);
  const [cloning, setCloning] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setFormError("");
    await onSave({
      description: description.trim(),
      max_attempts: Math.max(1, Number(maxAttempts) || 1),
      active,
    });
  }

  async function submitClone(event) {
    event.preventDefault();
    if (!cloneName.trim()) {
      setFormError("A name for the copy is required.");
      return;
    }
    setFormError("");
    setCloning(true);
    try {
      await onClone({ name: cloneName.trim() });
    } finally {
      setCloning(false);
    }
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
        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}
        <div className="form-actions">
          <button
            type="button"
            className="ghost danger btn-split-start"
            disabled={busy}
            onClick={onDelete}
          >
            Delete loop
          </button>
          <button type="submit" className="primary" disabled={busy}>
            Apply settings
          </button>
        </div>
      </form>
      <form className="admin-form loop-clone-form" onSubmit={submitClone}>
        <label>
          Clone as
          <input
            type="text"
            value={cloneName}
            onChange={(event) => setCloneName(event.target.value)}
            placeholder={`${loop.name} copy`}
            spellCheck={false}
          />
        </label>
        <div className="form-actions">
          <button
            type="submit"
            className="ghost"
            disabled={busy || cloning}
          >
            {cloning ? "Cloning…" : "Clone loop"}
          </button>
        </div>
      </form>
    </section>
  );
}

function StepPromptField({ label, placeholder, value, onChange, onCopy, copied, onFullscreen }) {
  return (
    <label>
      <span className="prompt-label-row">
        <span>{label}</span>
        <span className="prompt-label-actions">
          <button
            type="button"
            className={`mini${copied ? " is-copied" : ""}`}
            onClick={onCopy}
            disabled={!value}
          >
            {copied ? "Copied" : "Copy"}
          </button>
          <button
            type="button"
            className="mini"
            onClick={onFullscreen}
            disabled={!value}
          >
            Fullscreen
          </button>
        </span>
      </span>
      <textarea value={value} onChange={(event) => onChange(event.target.value)} placeholder={placeholder} />
    </label>
  );
}

function instanceLabel(instance) {
  if (!instance) return "Unknown instance";
  return instance.name || `Instance #${instance.id}`;
}

function StepInspector({ step, steps, routes, agents, busy, onSave, onDelete, onAddRoute, onDeleteRoute, apiBase, onAgentSaved }) {
  const [name, setName] = useState(step.name || "");
  const [agentName, setAgentName] = useState(step.agentName || "");
  const [role, setRole] = useState(roleValue(step.role));
  const [stepOrder, setStepOrder] = useState(String(step.stepOrder ?? 0));
  const [instructionPrompt, setInstructionPrompt] = useState(step.instructionPrompt || "");
  const [outputPolicyPrompt, setOutputPolicyPrompt] = useState(step.outputPolicyPrompt || "");
  const [newRouteTo, setNewRouteTo] = useState("");
  const [newRouteOutcome, setNewRouteOutcome] = useState("SUCCESS");
  const [newRoutePriority, setNewRoutePriority] = useState("1");
  const [newRouteKind, setNewRouteKind] = useState("");
  const [newRouteText, setNewRouteText] = useState("");
  const [newRouteToolFailed, setNewRouteToolFailed] = useState("");
  const [newRouteExact, setNewRouteExact] = useState("");
  const [routeError, setRouteError] = useState("");
  const [finalStep, setFinalStep] = useState(Boolean(step.finalStep));
  const [active, setActive] = useState(step.active !== false);
  const [formError, setFormError] = useState("");
  const [showAgent, setShowAgent] = useState(false);
  const [catalog, setCatalog] = useState(null);
  const [catalogError, setCatalogError] = useState("");
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  const [agentError, setAgentError] = useState("");
  const matchedAgent = agents.find((agent) => agent.name === agentName.trim());

  async function openAgent() {
    setAgentError("");
    setShowAgent(true);
    if (catalog || catalogLoading) return;
    setCatalogLoading(true);
    try {
      const [instances, skills, tools] = await Promise.all([
        listLlmInstances(apiBase),
        listSkills(apiBase),
        listTools(apiBase),
      ]);
      setCatalog({ instances: asArray(instances), skills: asArray(skills), tools: asArray(tools) });
    } catch (error) {
      setCatalogError(error?.message || "Request failed.");
    } finally {
      setCatalogLoading(false);
    }
  }

  async function saveAgentCall(agent, payload, saver) {
    setAgentBusy(true);
    setAgentError("");
    try {
      const updated = await saver(apiBase, agent.id, payload);
      if (updated && updated.name && updated.name !== agentName) setAgentName(updated.name);
      if (onAgentSaved) await onAgentSaved();
      return updated;
    } catch (error) {
      setAgentError(error?.message || "Request failed.");
      throw error;
    } finally {
      setAgentBusy(false);
    }
  }
  const [copiedSection, setCopiedSection] = useState(null);
  const [fullSection, setFullSection] = useState(null);
  const copyTimerRef = useRef(null);

  async function copySection(text, section) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      setCopiedSection(section);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedSection(null), 1500);
    } catch {
      // Clipboard unavailable: leave the button unchanged.
    }
  }

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const linkOptions = steps.filter(
    (candidate) =>
      candidate.stepKey !== step.stepKey && candidate.active !== false,
  );
  const stepRoutes = orderedRoutes(
    asArray(routes).filter((row) => row.fromStepKey === step.stepKey),
  );
  // Candidate arrival sources for rows out of this step: every step with a row into it, or the delegator when
  // nothing routes in (entry step). A single candidate auto-fills; several need an explicit pick.
  const srcCandidates = (() => {
    const incoming = orderedRoutes(
      asArray(routes).filter((row) => row.toStepKey === step.stepKey),
    ).map((row) => row.fromStepKey);
    const unique = [...new Set(incoming.filter(Boolean))];
    if (unique.length === 0) unique.push("delegator");
    return unique;
  })();
  const [newRouteSrc, setNewRouteSrc] = useState("");
  const parsedNewExact = (() => {
    const text = (newRouteExact || "").trim();
    if (!text) return null;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
      return parsed;
    } catch {
      return undefined;
    }
  })();
  const needsSrcPick =
    parsedNewExact && typeof parsedNewExact === "object" && !parsedNewExact.src;
  const effectiveSrc =
    needsSrcPick && srcCandidates.length === 1 ? srcCandidates[0] : newRouteSrc;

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
      instruction_prompt: instructionPrompt.trim(),
      output_policy_prompt: outputPolicyPrompt.trim() || null,
      final_step: finalStep,
      active,
    });
  }

  function submitRoute(event) {
    event.preventDefault();
    setRouteError("");
    if (!newRouteTo) {
      setRouteError("Pick a target step for the route.");
      return;
    }
    let exactText = newRouteExact.trim();
    if (parsedNewExact === undefined && exactText) {
      setRouteError("Exact conditions must be a JSON object of string pairs.");
      return;
    }
    if (needsSrcPick) {
      if (srcCandidates.length !== 1 && !newRouteSrc) {
        setRouteError(
          `Pick the source step this route fires from (${srcCandidates.join(", ")}).`,
        );
        return;
      }
      exactText = JSON.stringify({ ...parsedNewExact, src: effectiveSrc });
    }
    const problem = onAddRoute({
      fromStepKey: step.stepKey,
      toStepKey: newRouteTo,
      priority: Number(newRoutePriority),
      conditionOutcome: newRouteOutcome,
      conditionKind: newRouteKind,
      conditionText: newRouteText.trim(),
      conditionToolFailed:
        newRouteToolFailed === "true"
          ? true
          : newRouteToolFailed === "false"
            ? false
            : null,
      conditionExactJson: exactText,
    });
    if (problem) {
      setRouteError(problem);
      return;
    }
    setNewRouteTo("");
    setNewRouteOutcome("SUCCESS");
    setNewRoutePriority("1");
    setNewRouteKind("");
    setNewRouteText("");
    setNewRouteToolFailed("");
    setNewRouteExact("");
    setNewRouteSrc("");
  }

  function routeLabel(row) {
    const outcome = String(row.conditionOutcome || "ANY").toUpperCase();
    const matchers = [];
    if (row.conditionKind) matchers.push(`kind=${row.conditionKind}`);
    if (row.conditionText) matchers.push(`text~${row.conditionText}`);
    if (row.conditionToolFailed === true || row.conditionToolFailed === false) {
      matchers.push(`toolFailed=${row.conditionToolFailed}`);
    }
    if (row.conditionExactJson) {
      let exactText = row.conditionExactJson;
      try {
        const parsed = JSON.parse(row.conditionExactJson);
        if (parsed && typeof parsed === "object" && parsed.src) {
          matchers.push(`src=${parsed.src}`);
          const { src: _src, ...rest } = parsed;
          exactText = JSON.stringify(rest);
        }
      } catch {
        // Leave unparseable text whole; the backend rejects it on save.
      }
      if (exactText !== "{}") matchers.push(`exact=${exactText}`);
    }
    return `#${row.priority ?? 0} ${outcome} → ${row.toStepKey}${matchers.length ? ` (${matchers.join(", ")})` : ""}`;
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
            <option key={agent.id ?? agent.name} value={agent.name} />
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
          <span className="prompt-label-row">
            <span>Agent</span>
            <span className="prompt-label-actions">
              <button
                type="button"
                className="mini"
                onClick={openAgent}
                disabled={!matchedAgent}
                title={matchedAgent ? `Open ${matchedAgent.name} details` : "Type a known agent name first"}
              >
                Details
              </button>
            </span>
          </span>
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
        <StepPromptField
          label="Instruction prompt"
          placeholder="What this agent should do in this step…"
          value={instructionPrompt}
          onChange={setInstructionPrompt}
          onCopy={() => copySection(instructionPrompt, "instruction")}
          copied={copiedSection === "instruction"}
          onFullscreen={() => setFullSection("instruction")}
        />
        <StepPromptField
          label="Output policy prompt"
          placeholder="Required output shape per outcome (success and failure)…"
          value={outputPolicyPrompt}
          onChange={setOutputPolicyPrompt}
          onCopy={() => copySection(outputPolicyPrompt, "policy")}
          copied={copiedSection === "policy"}
          onFullscreen={() => setFullSection("policy")}
        />
        <div className="inspector-section">
          <h4>Routes (priority order, conditional rows first)</h4>
          {stepRoutes.length === 0 && (
            <p className="muted loop-hint">No routes out of this step yet.</p>
          )}
          {stepRoutes.map((row) => (
            <div className="inspector-route-row" key={`${row.priority ?? 0}`}>
              <span className="mono">{routeLabel(row)}</span>
              <button
                type="button"
                className="mini"
                disabled={busy}
                onClick={() => onDeleteRoute(step.stepKey, row.priority ?? 0)}
              >
                Delete
              </button>
            </div>
          ))}
        </div>
        <div className="inspector-section">
          <h4>Add route</h4>
          <div className="form-row">
            <label>
              To step
              <select
                value={newRouteTo}
                onChange={(event) => setNewRouteTo(event.target.value)}
              >
                <option value="">Pick a target step</option>
                {linkOptions.map((candidate) => (
                  <option key={candidate.stepKey} value={candidate.stepKey}>
                    {candidate.stepKey} · {stepTitle(candidate)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Outcome
              <select
                value={newRouteOutcome}
                onChange={(event) => setNewRouteOutcome(event.target.value)}
              >
                <option value="SUCCESS">SUCCESS</option>
                <option value="FAILURE">FAILURE</option>
                <option value="ANY">ANY</option>
              </select>
            </label>
            <label>
              Priority
              <input
                type="number"
                min="0"
                value={newRoutePriority}
                onChange={(event) => setNewRoutePriority(event.target.value)}
              />
            </label>
          </div>
          <div className="form-row">
            <label>
              Kind
              <select
                value={newRouteKind}
                onChange={(event) => setNewRouteKind(event.target.value)}
              >
                <option value="">Any kind</option>
                <option value="REPLY">REPLY</option>
                <option value="QUESTION">QUESTION</option>
                <option value="ERROR">ERROR</option>
                <option value="CONTINUE">CONTINUE</option>
                <option value="RETRY">RETRY</option>
                <option value="HANDOFF">HANDOFF</option>
              </select>
            </label>
            <label>
              Tool failed
              <select
                value={newRouteToolFailed}
                onChange={(event) => setNewRouteToolFailed(event.target.value)}
              >
                <option value="">Either</option>
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            </label>
          </div>
          <label>
            Reply/summary contains
            <input
              type="text"
              value={newRouteText}
              onChange={(event) => setNewRouteText(event.target.value)}
              placeholder="Case-insensitive substring, blank for any"
            />
          </label>
          <label>
            Exact conditions (JSON object of string pairs)
            <input
              type="text"
              value={newRouteExact}
              onChange={(event) => setNewRouteExact(event.target.value)}
              placeholder='e.g. {"verdict":"REQUEST_CHANGES"}'
              spellCheck={false}
            />
          </label>
          {needsSrcPick && srcCandidates.length === 1 && (
            <p className="muted loop-hint">
              Source auto-filled: {srcCandidates[0]} (only incoming route).
            </p>
          )}
          {needsSrcPick && srcCandidates.length > 1 && (
            <label>
              Source step (required with exact conditions)
              <select
                value={newRouteSrc}
                onChange={(event) => setNewRouteSrc(event.target.value)}
              >
                <option value="">Pick the source step</option>
                {srcCandidates.map((candidate) => (
                  <option key={candidate} value={candidate}>
                    {candidate}
                  </option>
                ))}
              </select>
            </label>
          )}
          {routeError && (
            <p className="form-error" role="alert">
              {routeError}
            </p>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={submitRoute}
            >
              Add route
            </button>
          </div>
        </div>
        <p className="muted loop-hint">
          Failed turns take the first FAILURE route; live turns take the first
          matching route in priority order. A blank row set fails the run
          unless the step is final.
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
        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}
        <div className="form-actions">
          <button
            type="button"
            className="ghost danger btn-split-start"
            disabled={busy}
            onClick={onDelete}
          >
            Delete step
          </button>
          <button type="submit" className="primary" disabled={busy}>
            Apply step
          </button>
        </div>
      </form>
      {fullSection && (
        <FullscreenViewer
          title={`${step.stepKey} — ${
            fullSection === "instruction" ? "Instruction prompt" : "Output policy prompt"
          }`}
          text={fullSection === "instruction" ? instructionPrompt : outputPolicyPrompt}
          onClose={() => setFullSection(null)}
          onSave={(next) =>
            (fullSection === "instruction" ? setInstructionPrompt : setOutputPolicyPrompt)(next)
          }
        />
      )}
      {showAgent && matchedAgent && (
        <div className="loop-modal-backdrop" onClick={() => setShowAgent(false)}>
          <div
            className="loop-modal"
            role="dialog"
            aria-modal="true"
            aria-label={`Agent ${matchedAgent.name}`}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="loop-modal-head">
              <div>
                <h3>Agent details</h3>
                <p className="muted mono loop-modal-subtitle">{matchedAgent.name}</p>
              </div>
              <button type="button" className="mini" onClick={() => setShowAgent(false)}>
                Close
              </button>
            </div>
            {agentError && (
              <p className="form-error" role="alert">
                {agentError}
              </p>
            )}
            {catalogError && (
              <p className="form-error" role="alert">
                {catalogError}
              </p>
            )}
            {!catalog && !catalogError && <p className="muted">Loading agent details…</p>}
            {catalog && (
              <AgentEditor
                key={matchedAgent.id}
                agent={matchedAgent}
                instances={catalog.instances}
                instanceLabel={instanceLabel}
                skills={catalog.skills}
                tools={catalog.tools}
                busy={agentBusy}
                onSaveAgent={(agent, payload) => saveAgentCall(agent, payload, updateManagedAgent)}
                onSaveMappings={(agent, payload) => saveAgentCall(agent, payload, replaceAgentMappings)}
                onSaveSkills={(agent, payload) => saveAgentCall(agent, payload, replaceAgentSkills)}
                onSaveTools={(agent, payload) => saveAgentCall(agent, payload, replaceAgentTools)}
              />
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function getSwapState(steps, swapKeys) {
  const validKeys = asArray(swapKeys).filter((key) =>
    steps.some((step) => step.stepKey === key),
  );
  if (validKeys.length !== 2) {
    return {
      keys: validKeys,
      first: validKeys[0]
        ? steps.find((step) => step.stepKey === validKeys[0]) || null
        : null,
      second: null,
    };
  }
  const [firstKey, secondKey] = validKeys;
  const first = steps.find((step) => step.stepKey === firstKey) || null;
  const second = steps.find((step) => step.stepKey === secondKey) || null;
  if (!first || !second) {
    return { keys: [], first: null, second: null };
  }
  return { keys: validKeys, first, second };
}

function QuickInspector({
  loop,
  step,
  steps,
  routes,
  agents,
  selectedEdge,
  swapState,
  busy,
  onSelectStep,
  onClearEdge,
  onSwapSteps,
  onClearSwap,
  onMoveStepOrder,
  onInsertAgentOnEdge,
  onConnect,
  onClearSingleConnection,
  onOpenStepModal,
  onOpenLoopSettings,
  onRemoveStep,
}) {
  const [insertAgentName, setInsertAgentName] = useState("");
  const [expandedPromptKey, setExpandedPromptKey] = useState(null);
  const [copiedPromptKey, setCopiedPromptKey] = useState(null);
  const [fullscreenPrompt, setFullscreenPrompt] = useState(null);
  const copyTimerRef = useRef(null);
  const agentList = asArray(agents);
  const effectiveInsertAgent =
    insertAgentName && agentList.some((a) => a.name === insertAgentName)
      ? insertAgentName
      : agentList[0]?.name || "";

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  async function copyInstructionPrompt(text, stepKey) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      setCopiedPromptKey(stepKey);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedPromptKey(null), 1500);
    } catch {
      // Clipboard unavailable: leave the button unchanged.
    }
  }

  if (!selectedEdge && swapState?.keys.length === 2 && swapState.first && swapState.second) {
    const { first, second } = swapState;
    const swapSummary = (stepKey) => {
      const outgoing = orderedRoutes(
        asArray(routes).filter((row) => row.fromStepKey === stepKey),
      );
      if (outgoing.length === 0) return "order";
      return outgoing
        .map((row) => {
          const outcome = String(row.conditionOutcome || "ANY").toUpperCase();
          const tag =
            outcome === "FAILURE"
              ? "err"
              : routeHasMatchers(row)
                ? "if"
                : "ok";
          return `${tag} → ${row.toStepKey}`;
        })
        .join(" · ");
    };
    const firstRoutes = swapSummary(first.stepKey);
    const secondRoutes = swapSummary(second.stepKey);
    return (
      <aside className="loop-inspector" aria-label="Swap steps inspector">
        <div className="loop-inspector-card">
          <div className="card-head">
            <h3>Swap steps</h3>
            <span className="loop-trace-badge kind-success">2 selected</span>
          </div>
          <p className="inspector-desc">
            Moves both cards into each other&apos;s position and swaps order
            and final flag; route rows remap through the same swap so every
            arrow stays anchored to its workflow slot.
          </p>

          <div className="inspector-trace-flow">
            <div className="inspector-trace-node">
              <span className="inspector-trace-role">Slot 1</span>
              <div className="inspector-trace-static">
                <strong>{stepTitle(first)}</strong>
                <span className="muted mono tabular">
                  #{first.stepKey} · order {first.stepOrder}
                  {first.finalStep ? " · final" : ""}
                </span>
                <span className="muted mono">{firstRoutes}</span>
              </div>
            </div>

            <div className="inspector-trace-arrow" aria-hidden="true">
              ⇄
            </div>

            <div className="inspector-trace-node">
              <span className="inspector-trace-role">Slot 2</span>
              <div className="inspector-trace-static">
                <strong>{stepTitle(second)}</strong>
                <span className="muted mono tabular">
                  #{second.stepKey} · order {second.stepOrder}
                  {second.finalStep ? " · final" : ""}
                </span>
                <span className="muted mono">{secondRoutes}</span>
              </div>
            </div>
          </div>

          <div className="form-actions">
            <button type="button" className="mini" onClick={onClearSwap}>
              Cancel
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={onSwapSteps}
            >
              Swap steps
            </button>
          </div>
        </div>
      </aside>
    );
  }

  if (selectedEdge) {
    const sourceStep =
      selectedEdge.from === ORCHESTRATOR
        ? null
        : steps.find((candidate) => candidate.stepKey === selectedEdge.from) || null;
    const targetStep =
      steps.find((candidate) => candidate.stepKey === selectedEdge.to) || null;
    const routeTitle =
      selectedEdge.kind === "order"
        ? `Orchestrator order #${selectedEdge.sequence}`
        : selectedEdge.kind === "error"
          ? "Failure route (err)"
          : selectedEdge.kind === "conditional"
            ? "Conditional route (if)"
            : "Success route (ok)";
    const routeExplanation =
      selectedEdge.kind === "order"
        ? "Default execution step dispatched by the central orchestrator in step order."
        : selectedEdge.kind === "error"
          ? "Custom error redirect taken immediately when the source step fails, bypassing retry."
          : selectedEdge.kind === "conditional"
            ? "Taken when every matcher on the row holds (outcome, kind, text, tool flag, exact map); failed turns always prefer FAILURE rows first."
            : "Custom success redirect taken when the source step finishes, overriding default order.";
    const selectedRoute = selectedEdge.route || null;

    return (
      <aside className="loop-inspector" aria-label="Connector trace inspector">
        <div className="loop-inspector-card">
          <div className="card-head">
            <h3>Connector trace</h3>
            <span className={`loop-trace-badge kind-${selectedEdge.kind}`}>
              {routeTitle}
            </span>
          </div>
          <p className="inspector-desc">{routeExplanation}</p>

          {selectedRoute && (
            <dl className="inspector-meta">
              <div>
                <dt>Priority</dt>
                <dd className="mono tabular">{selectedRoute.priority ?? 0}</dd>
              </div>
              <div>
                <dt>Outcome</dt>
                <dd className="mono tabular">
                  {String(selectedRoute.conditionOutcome || "ANY").toUpperCase()}
                </dd>
              </div>
              {selectedRoute.conditionKind && (
                <div>
                  <dt>Kind</dt>
                  <dd className="mono tabular">{selectedRoute.conditionKind}</dd>
                </div>
              )}
              {selectedRoute.conditionText && (
                <div>
                  <dt>Text</dt>
                  <dd className="mono tabular">{selectedRoute.conditionText}</dd>
                </div>
              )}
              {(selectedRoute.conditionToolFailed === true ||
                selectedRoute.conditionToolFailed === false) && (
                <div>
                  <dt>Tool failed</dt>
                  <dd className="mono tabular">
                    {String(selectedRoute.conditionToolFailed)}
                  </dd>
                </div>
              )}
              {selectedRoute.conditionExactJson && (
                <div>
                  <dt>Exact</dt>
                  <dd className="mono tabular">
                    {selectedRoute.conditionExactJson}
                  </dd>
                </div>
              )}
            </dl>
          )}

          <div className="inspector-trace-flow">
            <div className="inspector-trace-node">
              <span className="inspector-trace-role">From</span>
              {selectedEdge.from === ORCHESTRATOR ? (
                <div className="inspector-trace-static">
                  <strong>Orchestrator</strong>
                  <span className="muted mono">{loop.name}</span>
                </div>
              ) : (
                <button
                  type="button"
                  className="inspector-step-btn"
                  onClick={() => onSelectStep(selectedEdge.from)}
                >
                  <span className="tabular muted">
                    #{selectedEdge.from}
                  </span>
                  <span>
                    {sourceStep ? stepTitle(sourceStep) : selectedEdge.from}
                  </span>
                </button>
              )}
            </div>

            <div className="inspector-trace-arrow" aria-hidden="true">
              ↓
            </div>

            <div className="inspector-trace-node">
              <span className="inspector-trace-role">To</span>
              <button
                type="button"
                className="inspector-step-btn"
                onClick={() => onSelectStep(selectedEdge.to)}
              >
                <span className="tabular muted">#{selectedEdge.to}</span>
                <span>{targetStep ? stepTitle(targetStep) : selectedEdge.to}</span>
              </button>
            </div>
          </div>

          {selectedEdge.kind !== "error" && agentList.length > 0 && (
            <div className="inspector-section">
              <h4>Insert step on this route</h4>
              <div className="inspector-insert-row">
                <select
                  aria-label="Agent to insert"
                  value={effectiveInsertAgent}
                  disabled={busy}
                  onChange={(event) => setInsertAgentName(event.target.value)}
                >
                  {agentList.map((agent) => (
                    <option key={agent.id ?? agent.name} value={agent.name}>
                      {agent.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="mini"
                  disabled={busy || !effectiveInsertAgent}
                  onClick={() => onInsertAgentOnEdge(effectiveInsertAgent, selectedEdge)}
                >
                  Insert
                </button>
              </div>
            </div>
          )}

          <div className="form-actions">
            {selectedEdge.explicit && (
              <button
                type="button"
                className="mini danger btn-split-start"
                disabled={busy}
                onClick={() => {
                  onClearSingleConnection(
                    selectedEdge.from,
                    selectedEdge.kind,
                    selectedRoute?.priority,
                  );
                  onClearEdge();
                }}
              >
                Remove route
              </button>
            )}
            <button type="button" className="mini" onClick={onClearEdge}>
              Clear highlight
            </button>
          </div>
        </div>
      </aside>
    );
  }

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
          <p className="muted mono inspector-subline">{loop.name}</p>
          {loop.description && (
            <p className="inspector-desc inspector-desc-scroll">{loop.description}</p>
          )}
          <dl className="inspector-meta">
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
  const stepRoutes = orderedRoutes(
    asArray(routes).filter((row) => row.fromStepKey === step.stepKey),
  );
  const defaultTarget = (outcome) =>
    stepRoutes.find(
      (row) =>
        String(row.conditionOutcome || "ANY").toUpperCase() === outcome &&
        isDefaultRoute(row),
    )?.toStepKey || "";
  const defaultSuccess = defaultTarget("SUCCESS") || defaultTarget("ANY");
  const defaultFailure = defaultTarget("FAILURE");
  const conditionalRoutes = stepRoutes.filter(routeHasMatchers);
  const routeSummary = (row) => {
    const bits = [`#${row.priority ?? 0}`, String(row.conditionOutcome || "ANY").toUpperCase()];
    if (row.conditionKind) bits.push(row.conditionKind);
    if (row.conditionText) bits.push(`~${row.conditionText}`);
    if (row.conditionExactJson) {
      try {
        const parsed = JSON.parse(row.conditionExactJson);
        if (parsed && typeof parsed === "object") {
          if (parsed.src) bits.push(`src=${parsed.src}`);
          const { src: _src, ...rest } = parsed;
          const restText = JSON.stringify(rest);
          if (restText !== "{}") bits.push(restText);
        } else {
          bits.push(row.conditionExactJson);
        }
      } catch {
        bits.push(row.conditionExactJson);
      }
    }
    return `${bits.join(" ")} → ${row.toStepKey}`;
  };

  const promptText = String(step.instructionPrompt || "");
  const promptChars = promptText.length;
  const promptLines = promptText ? promptText.split(/\r?\n/).length : 0;
  const isLongPrompt = promptChars > 220 || promptLines > 5;
  const isPromptExpanded = expandedPromptKey === step.stepKey;
  const isPromptCopied = copiedPromptKey === step.stepKey;

  return (
    <aside className="loop-inspector" aria-label="Step inspector">
      <div className="loop-inspector-card">
        <div className="card-head">
          <h3 title={stepTitle(step)}>{stepTitle(step)}</h3>
          <span className={`loop-role role-${roleValue(step.role)}`}>
            {roleLabel(step.role)}
          </span>
        </div>
        <p className="muted mono inspector-subline" title={`#${step.stepKey} · ${step.agentName}`}>
          #{step.stepKey} · {step.agentName}
        </p>

        {promptText && (
          <div className="inspector-section inspector-prompt-section">
            <div className="inspector-prompt-head">
              <h4>Instruction prompt</h4>
              <div className="inspector-prompt-actions">
                <button
                  type="button"
                  className={`mini${isPromptCopied ? " is-copied" : ""}`}
                  onClick={() => void copyInstructionPrompt(promptText, step.stepKey)}
                >
                  {isPromptCopied ? "Copied" : "Copy"}
                </button>
                <button
                  type="button"
                  className="mini"
                  onClick={() =>
                    setFullscreenPrompt({
                      title: `${step.stepKey} — Instruction prompt`,
                      text: promptText,
                    })
                  }
                >
                  Fullscreen
                </button>
              </div>
            </div>
            <div
              className={`inspector-prompt-wrap${
                isLongPrompt && !isPromptExpanded ? " is-clamped" : ""
              }`}
            >
              <div
                className={`inspector-prompt-body${
                  isPromptExpanded ? " is-expanded" : ""
                }`}
              >
                {promptText}
              </div>
            </div>
            {isLongPrompt && (
              <div className="inspector-prompt-foot">
                <span className="muted tabular">
                  {promptChars.toLocaleString()} chars · {promptLines}{" "}
                  {promptLines === 1 ? "line" : "lines"}
                </span>
                <button
                  type="button"
                  className="inspector-prompt-toggle"
                  onClick={() =>
                    setExpandedPromptKey(isPromptExpanded ? null : step.stepKey)
                  }
                >
                  {isPromptExpanded ? "Show less" : "Show more"}
                </button>
              </div>
            )}
          </div>
        )}

        <div className="inspector-section">
          <h4>Connections</h4>
          <label className="inspector-field">
            On success
            <div className="inspector-route-row">
              <select
                value={defaultSuccess}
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
              {defaultSuccess && (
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
                value={defaultFailure}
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
              {defaultFailure && (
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

          {conditionalRoutes.length > 0 && (
            <div className="inspector-conditional">
              <span className="muted mono">Conditional</span>
              {conditionalRoutes.map((row) => (
                <div
                  className="inspector-route-row inspector-cond-row"
                  key={`${row.priority ?? 0}`}
                >
                  <span className="mono inspector-cond-summary">{routeSummary(row)}</span>
                  <button
                    type="button"
                    className="mini"
                    disabled={busy}
                    onClick={() =>
                      onClearSingleConnection(
                        step.stepKey,
                        "conditional",
                        row.priority ?? 0,
                      )
                    }
                  >
                    Clear
                  </button>
                </div>
              ))}
              <p className="muted loop-hint">
                Edit matchers in Step settings; failed turns always prefer
                FAILURE rows first.
              </p>
            </div>
          )}
        </div>

        <dl className="inspector-meta">
          <div>
            <dt>Order</dt>
            <dd className="inspector-order-dd tabular">
              <span>{step.stepOrder}</span>
              <span className="inspector-order-btns" role="group" aria-label="Reorder step">
                <button
                  type="button"
                  className="mini inspector-order-btn"
                  disabled={busy || steps.findIndex((s) => s.stepKey === step.stepKey) <= 0}
                  onClick={() =>
                    onMoveStepOrder(
                      step.stepKey,
                      steps.findIndex((s) => s.stepKey === step.stepKey),
                    )
                  }
                  title="Move earlier in execution order"
                  aria-label="Move step earlier"
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="mini inspector-order-btn"
                  disabled={
                    busy ||
                    steps.findIndex((s) => s.stepKey === step.stepKey) >= steps.length - 1
                  }
                  onClick={() =>
                    onMoveStepOrder(
                      step.stepKey,
                      steps.findIndex((s) => s.stepKey === step.stepKey) + 2,
                    )
                  }
                  title="Move later in execution order"
                  aria-label="Move step later"
                >
                  ↓
                </button>
              </span>
            </dd>
          </div>
        </dl>

        <div className="form-actions">
          <button
            type="button"
            className="ghost danger btn-split-start"
            disabled={busy}
            onClick={() => onRemoveStep(step)}
          >
            Delete
          </button>
          <button type="button" className="primary" onClick={onOpenStepModal}>
            Edit step
          </button>
        </div>
      </div>
      {fullscreenPrompt && (
        <FullscreenViewer
          title={fullscreenPrompt.title}
          text={fullscreenPrompt.text}
          onClose={() => setFullscreenPrompt(null)}
        />
      )}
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
  const [routes, setRoutes] = useState([]);
  const [layout, setLayout] = useState({});
  const [savedSnapshot, setSavedSnapshot] = useState({
    loop: null,
    steps: [],
    routes: [],
    layout: {},
  });
  const [undoStack, setUndoStack] = useState([]);
  const [stepsLoading, setStepsLoading] = useState(false);
  const [loopRuns, setLoopRuns] = useState([]);
  const [selectedStepKey, setSelectedStepKey] = useState(null);
  const [swapKeys, setSwapKeys] = useState([]);
  const [selectedEdgeId, setSelectedEdgeId] = useState(null);
  const [showLoopSettings, setShowLoopSettings] = useState(false);
  const [showStepModal, setShowStepModal] = useState(false);
  const [draggingAgentName, setDraggingAgentName] = useState(null);
  const [pendingPlacement, setPendingPlacement] = useState(null);
  const [sandboxMode, setSandboxMode] = useState(false);
  const [sandboxStepsByLoop, setSandboxStepsByLoop] = useState({});
  const [sandboxRoutesByLoop, setSandboxRoutesByLoop] = useState({});

  const loadRef = useRef(0);
  const stepsRef = useRef(0);
  const stepsLoadedRef = useRef(false);
  const loopByNameRef = useRef(new Map());

  const selectedLoop = loops.find((loop) => loop.name === selectedName) || null;
  const selectedStep =
    steps.find((step) => step.stepKey === selectedStepKey) || null;
  const { edges: currentEdges } = buildLoopEdges(steps, routes);
  const selectedEdge =
    currentEdges.find((edge) => edge.id === selectedEdgeId) || null;

  useEffect(() => {
    const map = new Map();
    for (const item of loops) {
      map.set(item.name, item);
    }
    loopByNameRef.current = map;
  }, [loops]);

  const isDirty = (() => {
    if (!selectedLoop || !savedSnapshot.loop) return false;
    if (selectedLoop.name !== savedSnapshot.loop.name) return false;
    if (
      JSON.stringify(canonicalLoop(selectedLoop)) !==
      JSON.stringify(canonicalLoop(savedSnapshot.loop))
    ) {
      return true;
    }
    const draftStepsCanon = orderedSteps(steps).map(canonicalStep);
    const savedStepsCanon = orderedSteps(savedSnapshot.steps).map(canonicalStep);
    if (JSON.stringify(draftStepsCanon) !== JSON.stringify(savedStepsCanon)) {
      return true;
    }
    const draftRoutesCanon = orderedRoutes(routes).map(canonicalRoute);
    const savedRoutesCanon = orderedRoutes(savedSnapshot.routes || []).map(canonicalRoute);
    if (JSON.stringify(draftRoutesCanon) !== JSON.stringify(savedRoutesCanon)) {
      return true;
    }
    if (
      JSON.stringify(canonicalLayout(layout)) !==
      JSON.stringify(canonicalLayout(savedSnapshot.layout))
    ) {
      return true;
    }
    return false;
  })();

  function pushUndo(overrideSnapshot) {
    const snap = overrideSnapshot || {
      loop: cloneLoop(selectedLoop),
      steps: cloneSteps(steps),
      routes: cloneRoutes(routes),
      layout: cloneLayout(layout),
    };
    setUndoStack((prev) => [...prev.slice(-39), snap]);
  }

  const refreshAgents = useCallback(async () => {
    try {
      setAgents(asArray(await listManagedAgents(apiBase)));
    } catch {
      // Keep the stale list; the editor already shows the saved state.
    }
  }, [apiBase]);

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
    const nextMap = new Map();
    for (const item of list) nextMap.set(item.name, item);
    loopByNameRef.current = nextMap;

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
        setRoutes([]);
        setLayout({});
        setSavedSnapshot({ loop: null, steps: [], routes: [], layout: {} });
        setUndoStack([]);
        setSelectedStepKey(null);
        setStepsLoading(false);
        return;
      }
      setStepsLoading(true);
      try {
        const [stepRows, routeRows] = await Promise.all([
          listLoopSteps(apiBase, selectedName),
          listLoopRoutes(apiBase, selectedName).catch(() => []),
        ]);
        if (cancelled || requestId !== stepsRef.current) return;
        const nextSteps = orderedSteps(stepRows);
        const nextRoutes = orderedRoutes(routeRows);
        await fetchLoopLayout(apiBase, selectedName);
        if (cancelled || requestId !== stepsRef.current) return;
        const savedL = readSavedLayout(selectedName);
        const loopObj = loopByNameRef.current.get(selectedName) || null;
        setSteps(nextSteps);
        setRoutes(nextRoutes);
        setLayout(cloneLayout(savedL));
        setSavedSnapshot({
          loop: cloneLoop(loopObj),
          steps: cloneSteps(nextSteps),
          routes: cloneRoutes(nextRoutes),
          layout: cloneLayout(savedL),
        });
        setUndoStack([]);
        setSelectedStepKey((previous) => {
          if (previous && nextSteps.some((step) => step.stepKey === previous)) return previous;
          const savedStep = readSavedStep(apiBase, selectedName);
          return savedStep && nextSteps.some((step) => step.stepKey === savedStep) ? savedStep : null;
        });
        stepsLoadedRef.current = true;
      } catch (err) {
        if (cancelled || requestId !== stepsRef.current) return;
        setSteps([]);
        setRoutes([]);
        setLayout({});
        setSavedSnapshot({ loop: null, steps: [], routes: [], layout: {} });
        setUndoStack([]);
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

  useEffect(() => {
    if (!stepsLoadedRef.current) return;
    saveSavedStep(apiBase, selectedName, selectedStepKey);
  }, [apiBase, selectedName, selectedStepKey]);

  // Recent executions of the selected loop (read-only status).
  // A slow poll keeps running executions fresh, but only while the tab is visible and at least one loaded run is
  // still non-terminal — settled loops never need refetching, so idle views cost nothing.
  const runsRef = useRef([]);
  useEffect(() => {
    runsRef.current = loopRuns;
  }, [loopRuns]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      await Promise.resolve();
      if (cancelled) return;
      if (sandboxMode || !selectedName) {
        setLoopRuns([]);
        return;
      }
      try {
        const runs = await listLoopRuns(apiBase, selectedName);
        if (!cancelled) setLoopRuns(asArray(runs));
      } catch {
        if (!cancelled) setLoopRuns([]);
      }
    })();
    const poll = window.setInterval(() => {
      if (cancelled || document.hidden || sandboxMode || !selectedName) return;
      const active = asArray(runsRef.current).some(
        (run) => run && run.status !== "COMPLETED" && run.status !== "FAILED",
      );
      if (!active) return;
      listLoopRuns(apiBase, selectedName)
        .then((runs) => {
          if (!cancelled) setLoopRuns(asArray(runs));
        })
        .catch(() => {});
    }, 15000);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
    };
  }, [apiBase, selectedName, sandboxMode]);

  function refresh() {
    if (
      isDirty &&
      !window.confirm("Discard unsaved changes and reload loops from the API?")
    ) {
      return;
    }
    setSandboxMode(false);
    setUndoStack([]);
    setStatus("loading");
    setError("");
    setNotice("");
    void load();
  }

  function enterSandboxPreview() {
    const sampleLoop = cloneLoop(SAMPLE_LOOPS[0]);
    const sampleSteps = orderedSteps(SAMPLE_STEPS);
    const savedL = readSavedLayout(sampleLoop.name);
    setSandboxMode(true);
    setAgents(SAMPLE_AGENTS);
    setLoops([sampleLoop]);
    setSandboxStepsByLoop({
      [sampleLoop.name]: cloneSteps(sampleSteps),
    });
    setSteps(cloneSteps(sampleSteps));
    setRoutes(cloneRoutes(SAMPLE_ROUTES));
    setLayout(cloneLayout(savedL));
    setSandboxStepsByLoop({
      [sampleLoop.name]: cloneSteps(sampleSteps),
    });
    setSandboxRoutesByLoop({
      [sampleLoop.name]: cloneRoutes(SAMPLE_ROUTES),
    });
    setSavedSnapshot({
      loop: cloneLoop(sampleLoop),
      steps: cloneSteps(sampleSteps),
      routes: cloneRoutes(SAMPLE_ROUTES),
      layout: cloneLayout(savedL),
    });
    setUndoStack([]);
    setStepsLoading(false);
    setSelectedName(sampleLoop.name);
    setSelectedStepKey(null);
    setSelectedEdgeId(null);
    setStatus("ready");
    setError("");
    setNotice(
      "Interactive preview loaded. Edit routes or drag cards, then click Save to apply.",
    );
  }

  function selectLoop(name) {
    if (name === selectedName) return;
    if (
      isDirty &&
      !window.confirm(
        `Discard unsaved changes to "${selectedName}" and switch to "${name}"?`,
      )
    ) {
      return;
    }
    if (isDirty && savedSnapshot.loop) {
      setLoops((prev) =>
        prev.map((l) =>
          l.name === savedSnapshot.loop.name ? cloneLoop(savedSnapshot.loop) : l,
        ),
      );
    }
    setSelectedStepKey(null);
    setSelectedEdgeId(null);
    setSwapKeys([]);
    setSelectedName(name);
    setUndoStack([]);
    setError("");
    setNotice("");
    if (sandboxMode) {
      const nextLoop = loops.find((l) => l.name === name) || null;
      const nextSteps = orderedSteps(sandboxStepsByLoop[name] || []);
      const nextRoutes = orderedRoutes(sandboxRoutesByLoop[name] || []);
      const savedL = readSavedLayout(name);
      setSteps(cloneSteps(nextSteps));
      setRoutes(cloneRoutes(nextRoutes));
      setLayout(cloneLayout(savedL));
      setSavedSnapshot({
        loop: cloneLoop(nextLoop),
        steps: cloneSteps(nextSteps),
        routes: cloneRoutes(nextRoutes),
        layout: cloneLayout(savedL),
      });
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
    if (
      isDirty &&
      !window.confirm("Discard unsaved changes to the current loop?")
    ) {
      return false;
    }
    if (sandboxMode) {
      const created = {
        name: payload.name,
        description: payload.description || "",
        maxAttempts: payload.max_attempts ?? 3,
        active: true,
      };
      setLoops((prev) =>
        [...prev.filter((l) => l.name !== created.name), created].sort((a, b) =>
          String(a.name).localeCompare(String(b.name)),
        ),
      );
      setSandboxStepsByLoop((prev) => ({ ...prev, [created.name]: [] }));
      setSandboxRoutesByLoop((prev) => ({ ...prev, [created.name]: [] }));
      setSteps([]);
      setRoutes([]);
      setLayout({});
      setSavedSnapshot({ loop: cloneLoop(created), steps: [], routes: [], layout: {} });
      setUndoStack([]);
      setSelectedStepKey(null);
      setSwapKeys([]);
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
    setUndoStack([]);
    setSelectedStepKey(null);
    setSwapKeys([]);
    setSelectedName(created.name);
    saveSavedLoop(apiBase, created.name);
    return true;
  }

  function applyLoopSettingsDraft(payload) {
    if (!selectedLoop) return false;
    pushUndo();
    const updated = {
      ...selectedLoop,
      description: payload.description,
      maxAttempts: payload.max_attempts,
      active: payload.active,
    };
    setLoops((prev) =>
      prev.map((l) => (l.name === updated.name ? updated : l)),
    );
    setError("");
    setNotice("Staged loop settings change. Click Save to apply.");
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
      setSwapKeys([]);
      setUndoStack([]);
      const nextName = remaining[0]?.name || "";
      setSelectedName(nextName);
      if (nextName) {
        const nextSteps = orderedSteps(sandboxStepsByLoop[nextName] || []);
        const nextRoutes = orderedRoutes(sandboxRoutesByLoop[nextName] || []);
        const savedL = readSavedLayout(nextName);
        setSteps(cloneSteps(nextSteps));
        setRoutes(cloneRoutes(nextRoutes));
        setLayout(cloneLayout(savedL));
        setSavedSnapshot({
          loop: cloneLoop(remaining[0]),
          steps: cloneSteps(nextSteps),
          routes: cloneRoutes(nextRoutes),
          layout: cloneLayout(savedL),
        });
      } else {
        setSteps([]);
        setRoutes([]);
        setLayout({});
        setSavedSnapshot({ loop: null, steps: [], routes: [], layout: {} });
      }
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
    setLayout({});
    setSteps([]);
    setRoutes([]);
    setLayout({});
    setSavedSnapshot({ loop: null, steps: [], routes: [], layout: {} });
    setUndoStack([]);
    setSelectedStepKey(null);
    setSwapKeys([]);
    setSelectedName(remaining[0]?.name || "");
    if (remaining[0]) saveSavedLoop(apiBase, remaining[0].name);
  }

  async function cloneCurrentLoop(payload) {
    if (!selectedLoop) return false;
    const newName = payload?.name?.trim() || "";
    if (!newName) {
      setError("A name for the copy is required.");
      return false;
    }
    if (
      isDirty &&
      !window.confirm(
        `Clone the last saved version of "${selectedLoop.name}"? Unsaved changes stay on "${selectedLoop.name}".`,
      )
    ) {
      return false;
    }
    if (sandboxMode) {
      const created = {
        ...cloneLoop(selectedLoop),
        name: newName,
        description: selectedLoop.description || "",
        active: selectedLoop.active !== false,
      };
      setLoops((prev) =>
        [...prev.filter((l) => l.name !== created.name), created].sort((a, b) =>
          String(a.name).localeCompare(String(b.name)),
        ),
      );
      setSandboxStepsByLoop((prev) => ({
        ...prev,
        [created.name]: cloneSteps(orderedSteps(savedSnapshot.steps || [])),
      }));
      setSandboxRoutesByLoop((prev) => ({
        ...prev,
        [created.name]: cloneRoutes(savedSnapshot.routes || []),
      }));
      setSteps([]);
      setRoutes([]);
      setLayout({});
      setSavedSnapshot({ loop: cloneLoop(created), steps: [], routes: [], layout: {} });
      setUndoStack([]);
      setSelectedStepKey(null);
      setSwapKeys([]);
      setSelectedName(created.name);
      setShowLoopSettings(false);
      setNotice("Loop cloned in preview.");
      return true;
    }

    const result = await runMutation(
      () => cloneLoopOnApi(apiBase, selectedLoop.name, { name: newName }),
      "Loop cloned.",
    );
    if (!result.ok || !result.value) return false;
    const created = result.value;
    setLoops((previous) =>
      [...previous.filter((loop) => loop.name !== created.name), created].sort(
        (a, b) => String(a.name).localeCompare(String(b.name)),
      ),
    );
    setUndoStack([]);
    setSelectedStepKey(null);
    setSwapKeys([]);
    setSelectedName(created.name);
    setShowLoopSettings(false);
    saveSavedLoop(apiBase, created.name);
    return true;
  }

  function toggleSwapStep(key) {
    const validSwap = swapKeys.filter((k) =>
      steps.some((step) => step.stepKey === k),
    );
    const validSelection =
      selectedStepKey && steps.some((step) => step.stepKey === selectedStepKey)
        ? selectedStepKey
        : null;
    let next;
    if (validSwap.includes(key)) {
      next = validSwap.filter((k) => k !== key);
      if (next.length === 0 && selectedStepKey === key) {
        setSelectedStepKey(null);
      }
    } else if (validSwap.length === 0 && validSelection && validSelection !== key) {
      next = [validSelection, key];
    } else {
      const combined = [...validSwap, key];
      next = combined.length > 2 ? combined.slice(combined.length - 2) : combined;
    }
    setSwapKeys(next);
    setSelectedEdgeId(null);
  }

  function swapSelectedSteps() {
    if (!selectedLoop || busy) return;
    const { keys, first, second } = getSwapState(steps, swapKeys);
    if (keys.length !== 2 || !first || !second) {
      setSwapKeys([]);
      return;
    }
    const [firstKey, secondKey] = keys;
    // Bijection that keeps every arrow anchored to its workflow slot after the two cards swap places.
    const remapKey = (targetKey) => {
      if (!targetKey) return "";
      if (targetKey === firstKey) return secondKey;
      if (targetKey === secondKey) return firstKey;
      return targetKey;
    };

    pushUndo();
    setSteps((prev) =>
      normalizeStepOrders(
        orderedSteps(
          prev.map((step) => {
            if (step.stepKey === firstKey) {
              return {
                ...step,
                stepOrder: second.stepOrder,
                finalStep: Boolean(second.finalStep),
              };
            }
            if (step.stepKey === secondKey) {
              return {
                ...step,
                stepOrder: first.stepOrder,
                finalStep: Boolean(first.finalStep),
              };
            }
            return step;
          }),
        ),
      ),
    );
    // Route rows remap through the same bijection, so every arrow stays
    // anchored to its workflow slot while the two cards trade places.
    setRoutes((prev) =>
      orderedRoutes(
        prev.map((row) => ({
          ...row,
          fromStepKey: remapKey(row.fromStepKey) || row.fromStepKey,
          toStepKey: remapKey(row.toStepKey) || row.toStepKey,
        })),
      ),
    );
    setLayout((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      const firstPos = prev[firstKey] ? { ...prev[firstKey] } : { x: 24, y: 160 };
      const secondPos = prev[secondKey] ? { ...prev[secondKey] } : { x: 24, y: 160 };
      return {
        ...prev,
        [firstKey]: secondPos,
        [secondKey]: firstPos,
      };
    });
    setSwapKeys([]);
    setError("");
    setNotice(
      `Swapped "${stepTitle(first)}" and "${stepTitle(second)}" while preserving the workflow. Click Save to apply.`,
    );
  }

  function applyStepDraft(step, payload) {
    if (!selectedLoop) return false;
    pushUndo();
    const orderChanged = Number(payload.step_order) !== Number(step.stepOrder);
    const updated = {
      ...step,
      name: payload.name,
      agentName: payload.agent_name,
      role: payload.role,
      stepOrder: payload.step_order,
      instructionPrompt: payload.instruction_prompt,
      outputPolicyPrompt: payload.output_policy_prompt,
      finalStep: payload.final_step,
      active: payload.active,
    };
    delete updated.onSuccessNext;
    delete updated.onErrorNext;
    setSteps((prev) => {
      const mapped = prev.map((c) => (c.stepKey === step.stepKey ? updated : c));
      return orderChanged
        ? moveStepToOrder(mapped, step.stepKey, payload.step_order)
        : orderedSteps(mapped);
    });
    setError("");
    setNotice(
      orderChanged
        ? `Moved "${stepTitle(updated)}" and renumbered workflow order. Click Save to apply.`
        : "Staged step changes. Click Save to apply.",
    );
    return true;
  }

  function moveStepOrderDraft(stepKey, targetOrder) {
    if (!selectedLoop || busy) return;
    const step = steps.find((s) => s.stepKey === stepKey);
    if (!step) return;
    pushUndo();
    setSteps((prev) => moveStepToOrder(prev, stepKey, targetOrder));
    setError("");
    setNotice(
      `Moved "${stepTitle(step)}" to position ${clamp(Math.round(targetOrder), 1, steps.length)} and renumbered order. Click Save to apply.`,
    );
  }

  function removeStepDraft(step) {
    if (!selectedLoop || busy) return;
    pushUndo();
    const deletedKey = step.stepKey;
    // Bridge incoming routes through the deleted step's default success target
    // (avoiding self-loops); without a bridge the incoming rows are dropped.
    const successBridge =
      routes.find(
        (row) =>
          row.fromStepKey === deletedKey &&
          String(row.conditionOutcome || "ANY").toUpperCase() === "SUCCESS" &&
          isDefaultRoute(row),
      )?.toStepKey || "";
    setSteps((prev) =>
      normalizeStepOrders(
        orderedSteps(prev.filter((c) => c.stepKey !== deletedKey)),
      ),
    );
    setRoutes((prev) =>
      orderedRoutes(
        prev
          .filter((row) => row.fromStepKey !== deletedKey)
          .map((row) =>
            row.toStepKey === deletedKey
              ? {
                  ...row,
                  toStepKey:
                    successBridge && successBridge !== row.fromStepKey
                      ? successBridge
                      : "",
                }
              : row,
          )
          .filter((row) => row.toStepKey),
      ),
    );
    if (Object.prototype.hasOwnProperty.call(layout, deletedKey)) {
      setLayout((prev) => {
        const next = { ...prev };
        delete next[deletedKey];
        return next;
      });
    }
    if (selectedStepKey === deletedKey) {
      setSelectedStepKey(null);
    }
    setSwapKeys((prev) => prev.filter((k) => k !== deletedKey));
    setError("");
    setNotice(
      `Removed "${stepTitle(step)}" and renumbered remaining steps. Click Save or Undo.`,
    );
  }

  function addStepFromAgentDraft(agentName, position = null) {
    if (!selectedLoop || busy) return;
    pushUndo();
    const key = uniqueStepKey(agentName, steps);
    const created = {
      stepKey: key,
      name: stepTitleFor(agentName),
      agentName,
      role: "agent",
      stepOrder: steps.length + 1,
      instructionPrompt: "",
      outputPolicyPrompt: "",
      finalStep: false,
      active: true,
    };
    setPendingPlacement({ stepKey: created.stepKey, position });
    setSteps((prev) => insertStepAtIndex(prev, created, prev.length));
    setSelectedStepKey(created.stepKey);
    setSelectedEdgeId(null);
    setSwapKeys([]);
    setError("");
    setNotice(`${agentName} added to draft. Click Save to apply.`);
  }

  function insertStepOnEdgeDraft(agentName, edge, position = null) {
    if (!selectedLoop || busy || !edge || edge.kind === "error" || edge.kind === "order") return;
    const sorted = orderedSteps(steps);
    const fromIdx =
      edge.from === ORCHESTRATOR
        ? -1
        : sorted.findIndex((s) => s.stepKey === edge.from);
    const toIdx = sorted.findIndex((s) => s.stepKey === edge.to);
    if (toIdx === -1) {
      addStepFromAgentDraft(agentName, position);
      return;
    }
    const insertIndex =
      edge.kind === "success" && fromIdx !== -1 ? fromIdx + 1 : toIdx;
    const key = uniqueStepKey(agentName, sorted);
    const created = {
      stepKey: key,
      name: stepTitleFor(agentName),
      agentName,
      role: "agent",
      stepOrder: insertIndex + 1,
      instructionPrompt: "",
      outputPolicyPrompt: "",
      finalStep: false,
      active: true,
    };
    const edgeRoute = edge.route || null;
    pushUndo();
    setPendingPlacement({
      stepKey: created.stepKey,
      position,
      between: position ? null : [edge.from, edge.to],
    });
    setRoutes((prev) => {
      if (!edgeRoute) return prev;
      // The inserted step takes over the split edge's target; the edge's
      // source now points at the new step, keeping matchers and priority.
      return orderedRoutes(
        prev.map((row) =>
          row.fromStepKey === edgeRoute.fromStepKey &&
          Number(row.priority ?? 0) === Number(edgeRoute.priority ?? 0) &&
          row.toStepKey === edgeRoute.toStepKey
            ? { ...row, toStepKey: key }
            : row,
        ),
      );
    });
    if (edgeRoute) {
      setRoutes((prev) =>
        orderedRoutes([
          ...prev,
          {
            fromStepKey: key,
            priority: edgeRoute.priority ?? 1,
            conditionOutcome: edgeRoute.conditionOutcome || "SUCCESS",
            conditionKind: "",
            conditionText: "",
            conditionToolFailed: null,
            conditionExactJson: "",
            toStepKey: edgeRoute.toStepKey,
          },
        ]),
      );
    }
    setSteps((prev) => insertStepAtIndex(prev, created, insertIndex));
    setSelectedStepKey(created.stepKey);
    setSelectedEdgeId(null);
    setSwapKeys([]);
    setError("");
    setNotice(
      `Inserted ${agentName} at step ${insertIndex + 1} and renumbered workflow order. Click Save to apply.`,
    );
  }

  /** Default (unconditional) rows back the canvas drag and quick-connect actions. */
  function defaultRouteFor(outcome) {
    return outcome === "FAILURE"
      ? { priority: 0, conditionOutcome: "FAILURE" }
      : { priority: 1, conditionOutcome: "SUCCESS" };
  }

  function connectStepsDraft(sourceKey, targetKey, route) {
    if (!selectedLoop || busy) return;
    const source = steps.find((step) => step.stepKey === sourceKey);
    if (!source) return;
    const outcome = route === "error" ? "FAILURE" : "SUCCESS";
    const existing = routes.find(
      (row) =>
        row.fromStepKey === sourceKey &&
        String(row.conditionOutcome || "ANY").toUpperCase() === outcome &&
        isDefaultRoute(row),
    );
    if (existing && existing.toStepKey === targetKey) return;
    pushUndo();
    setRoutes((prev) => {
      const kept = prev.filter(
        (row) =>
          !(
            row.fromStepKey === sourceKey &&
            String(row.conditionOutcome || "ANY").toUpperCase() === outcome &&
            isDefaultRoute(row)
          ),
      );
      const defaults = defaultRouteFor(outcome);
      return orderedRoutes([
        ...kept,
        {
          fromStepKey: sourceKey,
          priority: defaults.priority,
          conditionOutcome: defaults.conditionOutcome,
          conditionKind: "",
          conditionText: "",
          conditionToolFailed: null,
          conditionExactJson: "",
          toStepKey: targetKey,
        },
      ]);
    });
    setSelectedEdgeId(`route:${sourceKey}->${targetKey}:${outcome === "FAILURE" ? 0 : 1}`);
    setError("");
    setNotice(
      `${stepTitle(source)} → ${targetKey} (${
        route === "error" ? "on failure" : "on success"
      }) staged. Click Save to apply.`,
    );
  }

  function clearSingleConnectionDraft(sourceKey, route, priority) {
    if (!selectedLoop || busy) return;
    const source = steps.find((step) => step.stepKey === sourceKey);
    if (!source) return;
    const matches = (row) => {
      if (row.fromStepKey !== sourceKey) return false;
      if (Number.isInteger(priority)) {
        return Number(row.priority ?? 0) === Number(priority);
      }
      const outcome = route === "error" ? "FAILURE" : "SUCCESS";
      return (
        String(row.conditionOutcome || "ANY").toUpperCase() === outcome &&
        isDefaultRoute(row)
      );
    };
    if (!routes.some(matches)) return;
    pushUndo();
    setRoutes((prev) => orderedRoutes(prev.filter((row) => !matches(row))));
    setSelectedEdgeId(null);
    setError("");
    setNotice(
      `Cleared ${route} route on ${stepTitle(source)} in draft. Click Save to apply.`,
    );
  }

  const ROUTE_OUTCOMES = ["SUCCESS", "FAILURE", "ANY"];
  const ROUTE_KINDS = ["REPLY", "QUESTION", "ERROR", "CONTINUE", "RETRY", "HANDOFF"];

  function routeDraftProblem(row, allSteps, allRoutes) {
    if (!row || !row.fromStepKey || !row.toStepKey) {
      return "Every route needs a source step and a target step.";
    }
    const keys = new Set(asArray(allSteps).map((step) => step.stepKey));
    if (!keys.has(row.fromStepKey)) {
      return `Route from unknown step '${row.fromStepKey}'.`;
    }
    if (!keys.has(row.toStepKey)) {
      return `Route from step '${row.fromStepKey}' targets unknown step '${row.toStepKey}'.`;
    }
    const outcome = String(row.conditionOutcome || "ANY").toUpperCase();
    if (!ROUTE_OUTCOMES.includes(outcome)) {
      return `Route from step '${row.fromStepKey}' has unknown outcome '${row.conditionOutcome}'.`;
    }
    const priority = Number(row.priority ?? 0);
    if (!Number.isInteger(priority) || priority < 0) {
      return "Route priority must be a non-negative integer.";
    }
    if (row.conditionKind && !ROUTE_KINDS.includes(String(row.conditionKind).toUpperCase())) {
      return `Route from step '${row.fromStepKey}' has unknown kind '${row.conditionKind}'.`;
    }
    const exactText = (row.conditionExactJson || "").trim();
    if (exactText) {
      let parsed = null;
      try {
        parsed = JSON.parse(exactText);
      } catch {
        parsed = null;
      }
      const valid =
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        Object.values(parsed).every((value) => typeof value === "string");
      if (!valid) {
        return "Route condition_exact must be a JSON object of string pairs.";
      }
      const srcValue = (parsed.src || "").trim();
      if (!srcValue) {
        return "Route condition_exact needs a src naming where the run came from.";
      }
      const incoming = new Set(
        asArray(allRoutes)
          .filter(
            (other) =>
              other.toStepKey === row.fromStepKey && other.fromStepKey,
          )
          .map((other) => other.fromStepKey),
      );
      if (
        !incoming.has(srcValue) &&
        !(srcValue === "delegator" && incoming.size === 0)
      ) {
        return `Route src '${srcValue}' is not an incoming source${
          incoming.size === 0
            ? " (or 'delegator' for the entry step)"
            : ` (${[...incoming].join(", ")})`
        }.`;
      }
    }
    const clash = asArray(allRoutes).some(
      (other) =>
        other.fromStepKey === row.fromStepKey &&
        Number(other.priority ?? 0) === priority,
    );
    if (clash) {
      return `Step '${row.fromStepKey}' already has a route at priority ${priority}.`;
    }
    return null;
  }

  function addRouteDraft(row) {
    if (!selectedLoop || busy) return "Loop is busy.";
    const problem = routeDraftProblem(row, steps, routes);
    if (problem) return problem;
    pushUndo();
    setRoutes((prev) =>
      orderedRoutes([
        ...prev,
        {
          fromStepKey: row.fromStepKey,
          priority: Number(row.priority ?? 0),
          conditionOutcome: String(row.conditionOutcome || "ANY").toUpperCase(),
          conditionKind: (row.conditionKind || "").toUpperCase(),
          conditionText: row.conditionText || "",
          conditionToolFailed:
            row.conditionToolFailed === true
              ? true
              : row.conditionToolFailed === false
                ? false
                : null,
          conditionExactJson: (row.conditionExactJson || "").trim(),
          toStepKey: row.toStepKey,
        },
      ]),
    );
    setError("");
    setNotice(
      `Route ${row.fromStepKey} → ${row.toStepKey} staged. Click Save to apply.`,
    );
    return null;
  }

  function deleteRouteDraft(fromKey, priority) {
    if (!selectedLoop || busy) return;
    if (
      !routes.some(
        (row) =>
          row.fromStepKey === fromKey &&
          Number(row.priority ?? 0) === Number(priority),
      )
    ) {
      return;
    }
    pushUndo();
    setRoutes((prev) =>
      orderedRoutes(
        prev.filter(
          (row) =>
            !(
              row.fromStepKey === fromKey &&
              Number(row.priority ?? 0) === Number(priority)
            ),
        ),
      ),
    );
    setSelectedEdgeId(null);
    setError("");
    setNotice("Route deleted in draft. Click Save to apply.");
  }

  function clearConnectionDraft(sourceKey) {
    if (!selectedLoop || busy) return;
    const source = steps.find((step) => step.stepKey === sourceKey);
    if (!source || !routes.some((row) => row.fromStepKey === sourceKey)) return;
    pushUndo();
    setRoutes((prev) =>
      orderedRoutes(prev.filter((row) => row.fromStepKey !== sourceKey)),
    );
    setSelectedEdgeId(null);
    setError("");
    setNotice(
      `${stepTitle(source)} reset to default routing in draft. Click Save to apply.`,
    );
  }

  const handleCommitLayout = useCallback(
    (nextLayout, prevLayout, customNotice) => {
      setUndoStack((prev) => [
        ...prev.slice(-39),
        {
          loop: cloneLoop(selectedLoop),
          steps: cloneSteps(steps),
          routes: cloneRoutes(routes),
          layout: cloneLayout(prevLayout),
        },
      ]);
      setLayout(cloneLayout(nextLayout));
      setError("");
      setNotice(
        customNotice || "Updated card arrangement in draft. Click Save to apply.",
      );
    },
    [selectedLoop, steps, routes],
  );

  function handleUndo() {
    if (busy || undoStack.length === 0) return;
    const target = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));
    if (target.loop) {
      setLoops((prev) =>
        prev.map((l) =>
          l.name === target.loop.name ? cloneLoop(target.loop) : l,
        ),
      );
    }
    const restoredSteps = cloneSteps(target.steps);
    setSteps(restoredSteps);
    setRoutes(cloneRoutes(target.routes));
    setLayout(cloneLayout(target.layout));
    setSelectedStepKey((prev) =>
      restoredSteps.some((s) => s.stepKey === prev) ? prev : null,
    );
    setSwapKeys([]);
    setError("");
    setNotice("Undid last change.");
  }

  function handleReset() {
    if (busy || !isDirty || !savedSnapshot.loop) return;
    pushUndo();
    setLoops((prev) =>
      prev.map((l) =>
        l.name === savedSnapshot.loop.name ? cloneLoop(savedSnapshot.loop) : l,
      ),
    );
    const restoredSteps = cloneSteps(savedSnapshot.steps);
    setSteps(restoredSteps);
    setRoutes(cloneRoutes(savedSnapshot.routes));
    setLayout(cloneLayout(savedSnapshot.layout));
    setSelectedStepKey((prev) =>
      restoredSteps.some((s) => s.stepKey === prev) ? prev : null,
    );
    setSwapKeys([]);
    setError("");
    setNotice("Reverted all unsaved changes to last saved state.");
  }

  async function handleSaveAll() {
    if (busy || !isDirty || !selectedLoop || !savedSnapshot.loop) return;

    if (sandboxMode) {
      writeSavedLayout(selectedLoop.name, layout);
      setSandboxStepsByLoop((prev) => ({
        ...prev,
        [selectedLoop.name]: cloneSteps(steps),
      }));
      setSandboxRoutesByLoop((prev) => ({
        ...prev,
        [selectedLoop.name]: cloneRoutes(routes),
      }));
      setSavedSnapshot({
        loop: cloneLoop(selectedLoop),
        steps: cloneSteps(steps),
        routes: cloneRoutes(routes),
        layout: cloneLayout(layout),
      });
      setUndoStack([]);
      setSwapKeys([]);
      setError("");
      setNotice("All changes saved.");
      return;
    }

    setBusy(true);
    setError("");
    setNotice("");

    let currentSavedLoop = cloneLoop(savedSnapshot.loop);
    let workingSavedSteps = cloneSteps(savedSnapshot.steps);
    let workingSavedRoutes = cloneRoutes(savedSnapshot.routes);

    try {
      // 1. Update loop settings if modified
      if (
        JSON.stringify(canonicalLoop(selectedLoop)) !==
        JSON.stringify(canonicalLoop(currentSavedLoop))
      ) {
        const updatedLoop = await updateLoop(
          apiBase,
          currentSavedLoop.name,
          loopToPayload(selectedLoop),
        );
        if (updatedLoop) {
          currentSavedLoop = updatedLoop;
          setLoops((prev) =>
            prev.map((l) => (l.name === updatedLoop.name ? updatedLoop : l)),
          );
        }
      }

      // 2. Atomically replace every step in one call, so a failure
      // leaves the previously saved set intact. The steps replace wipes
      // routes, so routes are written right after in step 3.
      const syncedSteps = await replaceLoopSteps(
        apiBase,
        currentSavedLoop.name,
        steps.map((draftStep) => ({
          step_key: draftStep.stepKey,
          name: (draftStep.name || "").trim(),
          agent_name: (draftStep.agentName || "").trim(),
          role: roleValue(draftStep.role),
          step_order: Math.max(0, Number(draftStep.stepOrder) || 0),
          instruction_prompt: (draftStep.instructionPrompt || "").trim(),
          output_policy_prompt: (draftStep.outputPolicyPrompt || "").trim() || null,
          final_step: Boolean(draftStep.finalStep),
          active: draftStep.active !== false,
        })),
      );
      if (syncedSteps) {
        workingSavedSteps = cloneSteps(syncedSteps);
      }

      // 3. Atomically replace every route in one call, after the steps
      // they reference. A blank condition_exact means no exact map.
      const syncedRoutes = await replaceLoopRoutes(
        apiBase,
        currentSavedLoop.name,
        orderedRoutes(routes).map((draftRoute) => {
          const exactText = (draftRoute.conditionExactJson || "").trim();
          let exact = null;
          if (exactText) {
            try {
              exact = JSON.parse(exactText);
            } catch {
              throw new Error(
                `Route ${draftRoute.fromStepKey || "?"} → ${draftRoute.toStepKey || "?"} has a condition_exact value that is not a JSON object of string pairs.`,
              );
            }
          }
          return {
            from_step_key: draftRoute.fromStepKey,
            priority: Math.max(0, Number(draftRoute.priority ?? 0) || 0),
            condition_outcome: (draftRoute.conditionOutcome || "ANY").toUpperCase(),
            condition_kind: draftRoute.conditionKind || null,
            condition_text: draftRoute.conditionText || null,
            condition_tool_failed:
              draftRoute.conditionToolFailed === true
                ? true
                : draftRoute.conditionToolFailed === false
                  ? false
                  : null,
            condition_exact: exact,
            to_step_key: draftRoute.toStepKey,
          };
        }),
      );
      if (syncedRoutes) {
        workingSavedRoutes = orderedRoutes(syncedRoutes);
      }

      // 5. Persist card layout to the server (local copy as fallback)
      writeSavedLayout(currentSavedLoop.name, layout, { apiBase, persist: true });

      const finalSteps = orderedSteps(workingSavedSteps);
      const finalRoutes = orderedRoutes(workingSavedRoutes);
      setSteps(cloneSteps(finalSteps));
      setRoutes(cloneRoutes(finalRoutes));
      setSavedSnapshot({
        loop: cloneLoop(currentSavedLoop),
        steps: cloneSteps(finalSteps),
        routes: cloneRoutes(finalRoutes),
        layout: cloneLayout(layout),
      });
      setUndoStack([]);
      setSwapKeys([]);
      setNotice("All changes saved.");
    } catch (err) {
      // Keep remaining unsaved draft intact while updating baseline with what succeeded.
      setSavedSnapshot({
        loop: cloneLoop(currentSavedLoop),
        steps: cloneSteps(orderedSteps(workingSavedSteps)),
        routes: cloneRoutes(orderedRoutes(workingSavedRoutes)),
        layout: cloneLayout(savedSnapshot.layout),
      });
      setError(errorText(err));
    } finally {
      setBusy(false);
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
          onAdd={(agentName) => addStepFromAgentDraft(agentName)}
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
            Shift-click two steps to swap · Drag ports (ok → / err →) or cards
            to wire · Shift-drag for error · Drag ⠿ to reposition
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
          className="mini sidebar-refresh-btn"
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
            {selectedLoop && !sandboxMode && loopRuns.length > 0 && (
              <p className="context tabular loop-recent-runs">
                Recent runs:{" "}
                {loopRuns.slice(0, 3).map((run, index) => (
                  <span key={run.loopRunId} className="loop-run-item" title={run.loopRunId}>
                    {index > 0 && <span aria-hidden="true"> · </span>}
                    {run.status}
                    {run.currentStepKey ? ` @ ${run.currentStepKey}` : ""}
                  </span>
                ))}
              </p>
            )}
          </div>
          {selectedLoop && (
            <div className="loop-header-actions">
              {isDirty && (
                <span className="loop-unsaved-badge" role="status">
                  Unsaved changes
                </span>
              )}
              <button
                type="button"
                className="mini"
                onClick={() => setShowLoopSettings(true)}
              >
                Loop settings
              </button>
              <span className="action-divider" aria-hidden="true" />
              <button
                type="button"
                className="mini"
                disabled={busy || undoStack.length === 0}
                onClick={handleUndo}
                title="Undo last change"
              >
                Undo
              </button>
              <button
                type="button"
                className="mini"
                disabled={busy || !isDirty}
                onClick={handleReset}
                title="Discard all unsaved changes and revert to saved state"
              >
                Reset
              </button>
              <button
                type="button"
                className="primary loop-save-btn"
                disabled={busy || !isDirty}
                onClick={() => void handleSaveAll()}
              >
                {busy ? "Saving…" : "Save"}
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
                routes={routes}
                layout={layout}
                busy={busy}
                isDirty={isDirty}
                canUndo={undoStack.length > 0}
                selectedStepKey={selectedStepKey}
                selectedEdgeId={selectedEdge?.id || null}
                draggingAgentName={draggingAgentName}
                pendingPlacement={pendingPlacement}
                onClearPendingPlacement={() => setPendingPlacement(null)}
                onPreviewLayout={setLayout}
                onCommitLayout={handleCommitLayout}
                onUndo={handleUndo}
                onReset={handleReset}
                onSave={() => void handleSaveAll()}
                onSelectStep={(key) => {
                  setSelectedStepKey(key);
                  setSelectedEdgeId(null);
                  setSwapKeys([]);
                }}
                onSelectEdge={(edgeId) => {
                  setSelectedEdgeId(edgeId);
                  if (edgeId) setSelectedStepKey(null);
                }}
                onEditStep={(key) => {
                  setSelectedStepKey(key);
                  setSelectedEdgeId(null);
                  setSwapKeys([]);
                  setShowStepModal(true);
                }}
                onSelectLoop={() => {
                  setSelectedStepKey(null);
                  setSelectedEdgeId(null);
                  setSwapKeys([]);
                }}
                onConnect={connectStepsDraft}
                onClearConnection={clearConnectionDraft}
                onClearSingleConnection={clearSingleConnectionDraft}
                onAddAgent={addStepFromAgentDraft}
                onInsertAgentOnEdge={insertStepOnEdgeDraft}
                swapKeys={swapKeys}
                onToggleSwapStep={toggleSwapStep}
                onSwapSteps={swapSelectedSteps}
                onClearSwap={() => setSwapKeys([])}
              />
              <QuickInspector
                loop={selectedLoop}
                step={selectedStep}
                steps={steps}
                routes={routes}
                agents={agents}
                selectedEdge={selectedEdge}
                swapState={getSwapState(steps, swapKeys)}
                busy={busy}
                onSelectStep={(key) => {
                  setSelectedStepKey(key);
                  setSelectedEdgeId(null);
                  setSwapKeys([]);
                }}
                onClearEdge={() => setSelectedEdgeId(null)}
                onSwapSteps={swapSelectedSteps}
                onClearSwap={() => setSwapKeys([])}
                onMoveStepOrder={moveStepOrderDraft}
                onInsertAgentOnEdge={insertStepOnEdgeDraft}
                onConnect={connectStepsDraft}
                onClearSingleConnection={clearSingleConnectionDraft}
                onOpenStepModal={() => setShowStepModal(true)}
                onOpenLoopSettings={() => setShowLoopSettings(true)}
                onRemoveStep={removeStepDraft}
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
                    key={`${selectedLoop.name}-${undoStack.length}`}
                    loop={selectedLoop}
                    busy={busy}
                    onSave={(payload) => {
                      const ok = applyLoopSettingsDraft(payload);
                      if (ok) setShowLoopSettings(false);
                      return ok;
                    }}
                    onDelete={() => void removeLoop()}
                    onClone={(payload) => cloneCurrentLoop(payload)}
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
                    key={`${selectedStep.stepKey}-${undoStack.length}`}
                    step={selectedStep}
                    steps={steps}
                    routes={routes}
                    agents={agents}
                    busy={busy}
                    onSave={(step, payload) => {
                      const ok = applyStepDraft(step, payload);
                      if (ok) setShowStepModal(false);
                      return ok;
                    }}
                    onDelete={() => {
                      removeStepDraft(selectedStep);
                      setShowStepModal(false);
                    }}
                    onAddRoute={addRouteDraft}
                    onDeleteRoute={deleteRouteDraft}
                    apiBase={apiBase}
                    onAgentSaved={refreshAgents}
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
