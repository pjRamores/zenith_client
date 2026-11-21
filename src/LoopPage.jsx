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

/** Cubic path from the bottom of one node to the top of another. */
function edgePath(from, to) {
  if (!from || !to) return null;
  if (from === to) {
    const sx = from.x + from.w - 26;
    const sy = from.y + 20;
    const tx = from.x + from.w;
    const ty = from.y + from.h / 2;
    return `M ${sx} ${sy} C ${from.x + from.w + 80} ${sy - 40}, ${
      from.x + from.w + 80
    } ${ty + 40}, ${tx} ${ty}`;
  }
  // Steps in the same grid row flow sideways, so route them horizontally
  // (right edge to left edge) instead of bending a vertical curve around.
  if (Math.abs(to.y - from.y) < 40) {
    const fromMid = from.y + from.h / 2;
    const toMid = to.y + to.h / 2;
    if (to.x > from.x) {
      const sx = from.x + from.w;
      const tx = to.x;
      const bend = Math.max(20, (tx - sx) / 2);
      return `M ${sx} ${fromMid} C ${sx + bend} ${fromMid}, ${
        tx - bend
      } ${toMid}, ${tx} ${toMid}`;
    }
    const sx = from.x;
    const tx = to.x + to.w;
    const bend = Math.max(20, (sx - tx) / 2);
    return `M ${sx} ${fromMid} C ${sx - bend} ${fromMid}, ${
      tx + bend
    } ${toMid}, ${tx} ${toMid}`;
  }
  const sx = from.x + from.w / 2;
  const sy = from.y + from.h;
  const tx = to.x + to.w / 2;
  const ty = to.y;
  if (ty <= sy) {
    // Back-edge: lift the curve above both cards so it stays readable.
    const lift = Math.max(60, (sy - ty) / 2 + 40);
    const midY = Math.min(sy, ty) - lift;
    return `M ${sx} ${sy} C ${sx} ${midY}, ${tx} ${midY}, ${tx} ${ty}`;
  }
  const bend = Math.max(24, (ty - sy) / 2);
  return `M ${sx} ${sy} C ${sx} ${sy + bend}, ${tx} ${ty - bend}, ${tx} ${ty}`;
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
                  placeholder="3 000"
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
          <p className="form-error" role="alert">
            {formError}
          </p>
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

function AgentPalette({ agents, busy, onAdd }) {
  return (
    <section className="loop-palette">
      <div className="section-head">
        <h4>Agents</h4>
        <span className="muted">{agents.length}</span>
      </div>
      <p className="muted">
        Drag an agent onto the canvas to add a step, or press Add.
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
                  event.dataTransfer.effectAllowed = "copy";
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
  onSelectStep,
  onEditStep,
  onSelectLoop,
  onConnect,
  onClearConnection,
  onAddAgent,
}) {
  const canvasRef = useRef(null);
  const orchestratorRef = useRef(null);
  const nodeRefs = useRef(new Map());
  const lastClickRef = useRef({ key: null, time: 0 });
  const [boxes, setBoxes] = useState({ orchestrator: null, steps: {} });
  const [dragging, setDragging] = useState(null);
  const [dropTarget, setDropTarget] = useState(null);
  const renderCountRef = useRef(0);
  renderCountRef.current += 1;
  if (renderCountRef.current % 200 === 0)
    console.log("LoopGraph renders", renderCountRef.current);
  const [layout, setLayout] = useState({});
  const [moving, setMoving] = useState(null);
  const loadedLoopRef = useRef(null);
  const layoutRef = useRef(layout);

  useEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(
        `zenith:loop-layout:${loop?.name || ""}`,
      );
      const parsed = raw ? JSON.parse(raw) : {};
      layoutRef.current = parsed;
      setLayout(parsed);
    } catch {
      layoutRef.current = {};
      setLayout({});
    }
    loadedLoopRef.current = loop?.name || null;
  }, [loop?.name]);

  useEffect(() => {
    if (loadedLoopRef.current !== (loop?.name || null)) return;
    if (!loop?.name) return;
    try {
      window.localStorage.setItem(
        `zenith:loop-layout:${loop.name}`,
        JSON.stringify(layoutRef.current),
      );
    } catch {
      // ignore quota errors
    }
  }, [layout, loop?.name]);

  const hasLayout = Object.keys(layout).length > 0;

  const measure = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const base = canvas.getBoundingClientRect();
    const scrollLeft = canvas.scrollLeft;
    const scrollTop = canvas.scrollTop;
    const stepBoxes = {};
    let maxX = 0;
    let maxY = 0;
    for (const [key, element] of nodeRefs.current) {
      if (!element) continue;
      const rect = element.getBoundingClientRect();
      const x = rect.left - base.left + scrollLeft;
      const y = rect.top - base.top + scrollTop;
      stepBoxes[key] = {
        x,
        y,
        w: rect.width,
        h: rect.height,
      };
      maxX = Math.max(maxX, x + rect.width);
      maxY = Math.max(maxY, y + rect.height);
    }
    const orchestratorElement = orchestratorRef.current;
    let orchestrator = null;
    if (orchestratorElement) {
      const rect = orchestratorElement.getBoundingClientRect();
      orchestrator = {
        x: rect.left - base.left + scrollLeft,
        y: rect.top - base.top + scrollTop,
        w: rect.width,
        h: rect.height,
      };
    }
    // Ensure the canvas is large enough to contain all cards so connectors
    // and scrolling work when cards are repositioned beyond the viewport.
    const pad = 32;
    const parentWidth = canvas.parentNode ? canvas.parentNode.clientWidth : 0;
    const minWidth = `${Math.max(Math.ceil(maxX + pad), parentWidth, 320)}px`;
    if (canvas.style.minWidth !== minWidth) canvas.style.minWidth = minWidth;
    const minHeight = `${Math.max(Math.ceil(maxY + pad), 320)}px`;
    if (canvas.style.minHeight !== minHeight) canvas.style.minHeight = minHeight;
    const svg = canvas.querySelector(".loop-edges");
    if (svg) {
      const sw = `${canvas.scrollWidth}px`;
      const sh = `${canvas.scrollHeight}px`;
      if (svg.style.width !== sw) svg.style.width = sw;
      if (svg.style.height !== sh) svg.style.height = sh;
    }
    setBoxes((previous) => {
      const next = { orchestrator, steps: stepBoxes };
      if (
        previous &&
        JSON.stringify(previous.orchestrator) === JSON.stringify(orchestrator) &&
        JSON.stringify(previous.steps) === JSON.stringify(stepBoxes)
      ) {
        return previous;
      }
      return next;
    });
  }, []);

  useEffect(() => {
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    schedule();
    const canvas = canvasRef.current;
    window.addEventListener("resize", schedule);
    canvas?.addEventListener("scroll", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      canvas?.removeEventListener("scroll", schedule);
    };
  }, [measure, steps, loop?.name, layout]);

  useEffect(() => {
    if (!moving) return;
    function handleMove(event) {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const nextX = Math.max(0, event.clientX - rect.left - moving.offsetX);
      const nextY = Math.max(0, event.clientY - rect.top - moving.offsetY);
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
      setMoving(null);
    }
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
    };
  }, [moving]);

  const activeSteps = steps.filter((step) => step.active !== false);
  const activeKeys = new Set(activeSteps.map((step) => step.stepKey));
  const edges = [];
  if (activeSteps.length > 0) {
    edges.push({
      id: "start",
      from: ORCHESTRATOR,
      to: activeSteps[0].stepKey,
      kind: "order",
    });
  }
  for (let index = 0; index < activeSteps.length; index += 1) {
    const step = activeSteps[index];
    const defaultNext =
      index < activeSteps.length - 1 ? activeSteps[index + 1] : null;
    if (step.onSuccessNext && activeKeys.has(step.onSuccessNext)) {
      edges.push({
        id: `success:${step.stepKey}->${step.onSuccessNext}`,
        from: step.stepKey,
        to: step.onSuccessNext,
        kind: "success",
      });
    } else if (!step.finalStep && defaultNext) {
      edges.push({
        id: `order:${step.stepKey}->${defaultNext.stepKey}`,
        from: step.stepKey,
        to: defaultNext.stepKey,
        kind: "order",
      });
    }
    if (step.onErrorNext && activeKeys.has(step.onErrorNext)) {
      edges.push({
        id: `error:${step.stepKey}->${step.onErrorNext}`,
        from: step.stepKey,
        to: step.onErrorNext,
        kind: "error",
      });
    }
  }

  function startStepDrag(event, step) {
    if (busy || step.active === false) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.setData(STEP_MIME, step.stepKey);
    event.dataTransfer.setData("text/plain", step.stepKey);
    event.dataTransfer.effectAllowed = "move";
    setDragging({
      key: step.stepKey,
      route: event.shiftKey ? "error" : "success",
    });
  }

  function overStep(event, step) {
    if (!hasType(event, STEP_MIME) || step.active === false) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect =
      dragging?.key === step.stepKey ? "none" : "link";
    if (dragging?.key !== step.stepKey) {
      setDropTarget(step.stepKey);
      setDropRoute(event.shiftKey ? "error" : "success");
    }
  }

  function leaveStep(event, step) {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    setDropTarget((previous) => (previous === step.stepKey ? null : previous));
  }

  function dropOnStep(event, step) {
    if (!hasType(event, STEP_MIME)) return;
    const source = event.dataTransfer.getData(STEP_MIME);
    const route = event.shiftKey ? "error" : "success";
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(null);
    if (!source || source === step.stepKey || step.active === false) return;
    onConnect(source, step.stepKey, route);
  }

  function overOrchestrator(event) {
    if (!hasType(event, STEP_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "link";
    setDropTarget(ORCHESTRATOR);
  }

  function leaveOrchestrator(event) {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    setDropTarget((previous) =>
      previous === ORCHESTRATOR ? null : previous,
    );
  }

  function dropOnOrchestrator(event) {
    if (!hasType(event, STEP_MIME)) return;
    const source = event.dataTransfer.getData(STEP_MIME);
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(null);
    if (source) onClearConnection(source);
  }

  function overCanvas(event) {
    if (!hasType(event, AGENT_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }

  function dropOnCanvas(event) {
    if (hasType(event, AGENT_MIME)) {
      const agent = event.dataTransfer.getData(AGENT_MIME);
      event.preventDefault();
      if (agent) onAddAgent(agent);
      return;
    }
  }

  function startMove(event, step) {
    if (event.button !== 0) return;
    const card = nodeRefs.current.get(step.stepKey);
    const canvas = canvasRef.current;
    if (!card || !canvas) return;
    // Seed positions for all cards on first move so nothing collapses.
    if (!hasLayout) {
      loadedLoopRef.current = loop?.name || null;
      const canvasRect = canvas.getBoundingClientRect();
      const seeded = {};
      for (const [key, element] of nodeRefs.current) {
        const rect = element.getBoundingClientRect();
        seeded[key] = {
          x: rect.left - canvasRect.left,
          y: rect.top - canvasRect.top,
        };
      }
      layoutRef.current = seeded;
      setLayout(seeded);
    }
    const cardRect = card.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();
    setMoving({
      key: step.stepKey,
      offsetX: event.clientX - cardRect.left,
      offsetY: event.clientY - cardRect.top,
    });
    event.preventDefault();
    event.stopPropagation();
  }

  function resetLayout() {
    loadedLoopRef.current = null;
    layoutRef.current = {};
    setLayout({});
    try {
      window.localStorage.removeItem(`zenith:loop-layout:${loop?.name || ""}`);
    } catch {
      // ignore
    }
  }

  return (
    <>
      {hasLayout && (
        <div className="loop-toolbar">
          <button type="button" className="mini" onClick={resetLayout}>
            Reset layout
          </button>
          <span className="muted">Drag cards by the ⠿ handle to rearrange.</span>
        </div>
      )}
      <div
        className={`loop-canvas ${moving ? "is-moving" : ""}`}
      ref={canvasRef}
      onDragOver={overCanvas}
      onDrop={dropOnCanvas}
      aria-label="Agent flow canvas"
    >
      <svg className="loop-edges" aria-hidden="true">
        <defs>
          <marker
            id="loop-arrow-success"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path
              d="M 0 0 L 10 5 L 0 10 z"
              className="loop-arrow-head success"
            />
          </marker>
          <marker
            id="loop-arrow-order"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" className="loop-arrow-head order" />
          </marker>
          <marker
            id="loop-arrow-error"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path
              d="M 0 0 L 10 5 L 0 10 z"
              className="loop-arrow-head error"
            />
          </marker>
        </defs>
        {edges.map((edge) => {
          const from =
            edge.from === ORCHESTRATOR
              ? boxes.orchestrator
              : boxes.steps[edge.from];
          const to = boxes.steps[edge.to];
          const path = edgePath(from, to);
          if (!path) return null;
          return (
            <path
              key={edge.id}
              className={`loop-edge ${edge.kind}`}
              d={path}
              markerEnd={`url(#loop-arrow-${edge.kind})`}
            />
          );
        })}
      </svg>

      <article
        ref={orchestratorRef}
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
          title="Click to edit the loop configuration"
        >
          <span className="loop-role role-orchestrator">Orchestrator</span>
          <strong>{loop.name}</strong>
          <span className="loop-orchestrator-note">
            Advances through {activeSteps.length} active step
            {activeSteps.length === 1 ? "" : "s"} in order unless a step
            defines a success route. Drop a step card here to reset its
            success and error routes.
          </span>
          {dropTarget === ORCHESTRATOR && (
            <span className="loop-drop-hint">
              Drop to reset this step&apos;s routing
            </span>
          )}
        </article>

        <div className={hasLayout ? "loop-steps-layer" : "loop-grid"}>
        {steps.map((step) => {
          const key = step.stepKey;
          const inactive = step.active === false;
          const missingSuccess =
            step.onSuccessNext && !activeKeys.has(step.onSuccessNext);
          const missingError =
            step.onErrorNext && !activeKeys.has(step.onErrorNext);
          return (
            <article
              key={key}
              data-step-key={key}
              ref={(element) => {
                if (element) nodeRefs.current.set(key, element);
                else nodeRefs.current.delete(key);
              }}
              className={[
                "loop-node",
                `role-${roleValue(step.role)}`,
                selectedStepKey === key ? "is-selected" : "",
                inactive ? "is-inactive" : "",
                dropTarget === key
                  ? dropRoute === "error"
                    ? "is-drop-target is-drop-error"
                    : "is-drop-target"
                  : "",
                dragging?.key === key ? "is-dragging" : "",
                moving?.key === key ? "is-moving" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              style={
                hasLayout
                  ? {
                      position: "absolute",
                      left: (layout[key]?.x ?? 0),
                      top: (layout[key]?.y ?? 0),
                    }
                  : undefined
              }
              draggable={!busy && !inactive}
              onDragStart={(event) => startStepDrag(event, step)}
              onDragEnd={() => {
                setDragging(null);
                setDropTarget(null);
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
              aria-label={`Step ${stepTitle(
                step,
              )}. Drag onto another step to set its success route; hold Shift to set its error route.`}
            >
              <header className="loop-node-head">
                <span
                  className="loop-move-handle"
                  onPointerDown={(event) => startMove(event, step)}
                  title="Drag to reposition this card"
                >
                  ⠿
                </span>
                <span className={`loop-role role-${roleValue(step.role)}`}>
                  {roleLabel(step.role)}
                </span>
                {step.finalStep && <span className="loop-flag">final</span>}
                {step.drainBefore && (
                  <span className="loop-flag drain">drain</span>
                )}
                {inactive && <span className="loop-flag muted">inactive</span>}
              </header>
              <strong className="loop-node-title">{stepTitle(step)}</strong>
              <span className="loop-node-agent mono">{step.agentName}</span>
              <span
                className={`loop-node-target mono ${
                  step.targetFile ? "" : "muted"
                }`}
              >
                {step.targetFile || "no target file"}
              </span>
              <footer className="loop-node-foot">
                <span className="mono">
                  #{step.stepKey} · order {step.stepOrder}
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
                      : "ok ↩ order"}
                  </span>
                  <span
                    className={`loop-handoff ${
                      step.onErrorNext ? "error" : "muted"
                    } ${missingError ? "is-missing" : ""}`}
                    title="Route after the step fails"
                  >
                    {step.onErrorNext
                      ? `err → ${step.onErrorNext}`
                      : "err ⟲ retry"}
                  </span>
                </span>
              </footer>
            </article>
          );
        })}
      </div>

      {steps.length === 0 && (
        <p className="loop-empty">
          Drag an agent from the sidebar onto this canvas to add the first
          step.
        </p>
      )}
    </div>
  </>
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
        <span
          className={`badge ${active ? "badge-on" : "badge-off"}`}
        >
          {active ? "active" : "inactive"}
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
        <p className="form-error" role="alert">
          {formError}
        </p>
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
          A success route wins over “final”; a failure route skips the
          automatic retry.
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
        <p className="form-error" role="alert">
          {formError}
        </p>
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

export default function LoopPage({ apiBase, health }) {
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
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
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
      // Defer the fetch one tick so the effect's synchronous phase performs no
      // state updates; loading is rendered from the initial status.
      await Promise.resolve();
      if (!cancelled) await load();
    })();
    return () => {
      cancelled = true;
      loadRef.current += 1;
    };
  }, [load]);

  useEffect(() => {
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
  }, [apiBase, selectedName]);

  function refresh() {
    setStatus("loading");
    setError("");
    setNotice("");
    void load();
  }

  function selectLoop(name) {
    if (name === selectedName) return;
    setSelectedStepKey(null);
    setSelectedName(name);
    setError("");
    setNotice("");
    saveSavedLoop(apiBase, name);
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

  async function addStepFromAgent(agentName) {
    if (!selectedLoop || busy) return;
    const order =
      steps.reduce(
        (highest, step) => Math.max(highest, Number(step.stepOrder) || 0),
        0,
      ) + 1;
    const result = await runMutation(
      () =>
        addLoopStep(apiBase, selectedLoop.name, {
          step_key: uniqueStepKey(agentName, steps),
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
    setSteps((previous) => orderedSteps([...previous, created]));
    setSelectedStepKey(created.stepKey);
  }

  async function connectSteps(sourceKey, targetKey, route) {
    if (!selectedLoop || busy) return;
    const source = steps.find((step) => step.stepKey === sourceKey);
    const field = route === "error" ? "onErrorNext" : "onSuccessNext";
    const payloadKey = route === "error" ? "on_error_next" : "on_success_next";
    if (!source || source[field] === targetKey) return;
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

  async function clearConnection(sourceKey) {
    if (!selectedLoop || busy) return;
    const source = steps.find((step) => step.stepKey === sourceKey);
    if (!source || (!source.onSuccessNext && !source.onErrorNext)) return;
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
      // An older backend treats blank links as "keep the current one"; say so
      // instead of silently leaving the old routes in place.
      setNotice("");
      setError(
        "The backend kept the previous routes. Clearing connections needs the success/error route API.",
      );
    }
  }

  const activeStepCount = steps.filter((step) => step.active !== false).length;

  return (
    <div className={`loop-shell ${sidebarCollapsed ? "is-sidebar-collapsed" : ""}`}>
      <button
        type="button"
        className="loop-panel-toggle"
        onClick={() => setSidebarCollapsed((value) => !value)}
        aria-label={sidebarCollapsed ? "Show left panel" : "Hide left panel"}
      >
        {sidebarCollapsed ? ">" : "<"}
      </button>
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
        />
        <div className="side-note loop-legend">
          <p>
            <span className="legend-line success" aria-hidden="true" /> success
            route
          </p>
          <p>
            <span className="legend-line error" aria-hidden="true" /> error route
          </p>
          <p>
            <span className="legend-line dashed" aria-hidden="true" />{" "}
            orchestrator order
          </p>
          <p className="loop-legend-hint">
            Drag to set success · Shift-drag for error · drop on the
            orchestrator to reset
          </p>
        </div>
        <p className={`side-note admin-health health-${health.state}`}>
          <span
            className={`dot dot-${health.state}`}
            aria-label={`API ${health.state}`}
          />
          {health.state === "ok"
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
          Refresh
        </button>
      </aside>

      <main className="loop-main">
        <header className="admin-header">
          <h1>{selectedLoop ? selectedLoop.name : "Agentic loops"}</h1>
          <p className="subtitle">
            {selectedLoop
              ? selectedLoop.description ||
                "Drag between step cards to set success routes; hold Shift for error routes."
              : "Configured flows that the central orchestrator runs."}
          </p>
          {selectedLoop && (
            <p className="context">
              {activeStepCount} active step{activeStepCount === 1 ? "" : "s"} ·{" "}
              {steps.length} total
            </p>
          )}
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
              This backend does not expose <code>/api/v1/loops</code>. The page
              is ready for a backend that implements the configured-loop API.
            </p>
            <button type="button" className="primary" onClick={refresh}>
              Retry
            </button>
          </div>
        )}

        {status === "unreachable" && (
          <div className="admin-unavailable">
            <h2>Could not reach the API</h2>
            <p>Check the API base and that the backend is running.</p>
            <button type="button" className="primary" onClick={refresh}>
              Retry
            </button>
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
                loop={selectedLoop}
                steps={steps}
                busy={busy}
                selectedStepKey={selectedStepKey}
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
                onAddAgent={(agentName) => void addStepFromAgent(agentName)}
              />
              <aside className="loop-inspector" aria-label="Loop inspector">
                <p className="muted">Double-click a step card to edit it.</p>
              </aside>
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
                    onSave={saveStep}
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
