import { useRef, useState } from "react";
import FullscreenViewer from "./FullscreenViewer.jsx";
import {
  activeFlag,
  agentMappings,
  agentName,
  agentSkills,
  agentTools,
  mappingInstanceId,
  mappingPrompt,
  mappingTag,
  skillLinkId,
  toolCountLabel,
} from "./agentUtils.js";

export function StatusIndicator({ active }) {
  return (
    <span className={`admin-status ${active ? "is-on" : "is-off"}`}>
      <span
        className={`dot ${active ? "dot-ok" : "dot-down"}`}
        aria-hidden="true"
      />
      <span>{active ? "Active" : "Inactive"}</span>
    </span>
  );
}


export function FormError({ message }) {
  if (!message) return null;
  return (
    <p className="form-error" role="alert">
      {message}
    </p>
  );
}


export function AgentSkillsEditor({ agent, skills, busy, onSave }) {
  const rowKeyRef = useRef(0);
  const [rows, setRows] = useState(() =>
    agentSkills(agent).map((link, index) => ({
      key: `initial-${index}`,
      skillId: skillLinkId(link) == null ? "" : String(skillLinkId(link)),
    })),
  );
  const [formError, setFormError] = useState("");

  function updateRow(key, patch) {
    setRows((prev) =>
      prev.map((row) => (row.key === key ? { ...row, ...patch } : row)),
    );
  }

  function moveRow(index, delta) {
    setRows((prev) => {
      const next = prev.slice();
      const target = index + delta;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  function addRow() {
    setRows((prev) => [
      ...prev,
      { key: rowKeyRef.current++, skillId: "" },
    ]);
  }

  function removeRow(key) {
    setRows((prev) => prev.filter((row) => row.key !== key));
  }

  async function save() {
    setFormError("");
    if (rows.length === 0) {
      setFormError("Attach at least one skill before saving.");
      return;
    }
    if (rows.some((row) => !row.skillId)) {
      setFormError("Every skill row needs a skill.");
      return;
    }
    await onSave(
      rows.map((row, index) => ({
        skillId: Number(row.skillId),
        priority: index + 1,
      })),
    );
  }

  return (
    <section className="mappings">
      <div className="section-head">
        <div>
          <h4>Attached skills</h4>
          <p className="muted">
            Ordered capability packs loaded into this agent’s context.
          </p>
        </div>
        <button
          type="button"
          className="mini"
          onClick={addRow}
          disabled={busy || skills.length === 0}
        >
          + Attach skill
        </button>
      </div>
      {skills.length === 0 ? (
        <p className="muted">
          Register a skill in the Skills section before attaching one.
        </p>
      ) : rows.length === 0 ? (
        <p className="muted">
          No skills attached. Add at least one to save changes, because the
          backend requires a non-empty skill list.
        </p>
      ) : (
        <ol className="mapping-list">
          {rows.map((row, index) => (
            <li key={row.key} className="mapping-row skill-row">
              <span className="priority" aria-label={`Priority ${index + 1}`}>
                #{index + 1}
              </span>
              <select
                value={row.skillId}
                onChange={(e) =>
                  updateRow(row.key, { skillId: e.target.value })
                }
                aria-label={`Skill for priority ${index + 1}`}
              >
                <option value="">Select a skill…</option>
                {skills.map((skill) => (
                  <option key={skill.id} value={skill.id}>
                    {skill.name}
                    {skill.category ? ` · ${skill.category}` : ""}
                    {skill.subCategory ? ` / ${skill.subCategory}` : ""}
                  </option>
                ))}
              </select>
              <div className="mapping-actions">
                <div className="mapping-reorder-group" role="group" aria-label={`Reorder skill ${index + 1}`}>
                  <button
                    type="button"
                    className="mini"
                    onClick={() => moveRow(index, -1)}
                    disabled={busy || index === 0}
                    aria-label={`Move skill ${index + 1} up`}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="mini"
                    onClick={() => moveRow(index, 1)}
                    disabled={busy || index === rows.length - 1}
                    aria-label={`Move skill ${index + 1} down`}
                  >
                    ↓
                  </button>
                </div>
                <button
                  type="button"
                  className="mini danger"
                  onClick={() => removeRow(row.key)}
                  disabled={busy}
                  aria-label={`Remove skill ${index + 1}`}
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ol>
      )}
      <FormError message={formError} />
      <div className="form-actions">
        <button
          type="button"
          className="primary"
          onClick={() => void save()}
          disabled={busy || skills.length === 0}
        >
          Save skills
        </button>
        <span className="muted">
          Saved atomically; priorities follow the listed order.
        </span>
      </div>
    </section>
  );
}


export function AgentToolsEditor({ agent, tools, busy, onSave }) {
  const [checked, setChecked] = useState(() => new Set(agentTools(agent)));
  const [formError, setFormError] = useState("");

  function toggle(name) {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(name)) {
        next.delete(name);
      } else {
        next.add(name);
      }
      return next;
    });
  }

  async function save() {
    setFormError("");
    await onSave(
      [...checked].sort().map((toolName) => ({ toolName })),
    );
  }

  return (
    <section className="mappings">
      <div className="section-head">
        <div>
          <h4>Attached tools</h4>
          <p className="muted">
            Callable tools this agent is offered and may execute. An empty
            mapping means the agent may use every tool.
          </p>
        </div>
      </div>
      {tools.length === 0 ? (
        <p className="muted">
          No tools reported by this backend (the tools endpoint is missing or
          no tool beans are registered).
        </p>
      ) : (
        <ul className="mapping-list">
          {tools.map((tool) => (
            <li key={tool.name} className="mapping-row tool-row">
              <label className="tool-check">
                <input
                  type="checkbox"
                  checked={checked.has(tool.name)}
                  onChange={() => toggle(tool.name)}
                  disabled={busy}
                  aria-label={`Map tool ${tool.name}`}
                />
                <span>
                  <strong className="mono">{tool.name}</strong>
                  {tool.description ? (
                    <span className="muted"> — {tool.description}</span>
                  ) : null}
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
      <FormError message={formError} />
      <div className="form-actions">
        <button
          type="button"
          className="primary"
          onClick={() => void save()}
          disabled={busy || tools.length === 0}
        >
          Save tools
        </button>
        <span className="muted">
          Saved atomically; unchecking every tool restores full access.
        </span>
      </div>
    </section>
  );
}


function PromptPartEditor({ label, placeholder, value, onChange, onCopy, copied, onFullscreen, hint }) {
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
      {hint && <span className="muted">{hint}</span>}
      <textarea
        className="prompt"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
      />
    </label>
  );
}


export default function AgentEditor({
  agent,
  instances,
  instanceLabel,
  skills,
  tools,
  busy,
  onSaveAgent,
  onSaveMappings,
  onSaveSkills,
  onSaveTools,
  onShowHistory,
}) {
  const [rolePrompt, setRolePrompt] = useState(agent.rolePrompt || "");
  const [actionsPrompt, setActionsPrompt] = useState(agent.actionsPrompt || "");
  const [outputPolicyPrompt, setOutputPolicyPrompt] = useState(agent.outputPolicyPrompt || "");
  const [copiedSection, setCopiedSection] = useState(null);
  const [fullSection, setFullSection] = useState(null);
  const copyTimerRef = useRef(null);
  const [isActive, setIsActive] = useState(activeFlag(agent));
  const rowKeyRef = useRef(0);
  const [rows, setRows] = useState(() =>
    agentMappings(agent).map((mapping, index) => ({
      key: `initial-${index}`,
      instanceId:
        mappingInstanceId(mapping) == null
          ? ""
          : String(mappingInstanceId(mapping)),
      tag: mappingTag(mapping),
      systemPrompt: mappingPrompt(mapping),
      active: mapping.active !== false,
    })),
  );
  const [formError, setFormError] = useState("");

  function updateRow(key, patch) {
    setRows((prev) =>
      prev.map((row) => (row.key === key ? { ...row, ...patch } : row)),
    );
  }

  function moveRow(index, delta) {
    setRows((prev) => {
      const next = prev.slice();
      const target = index + delta;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  function addRow() {
    setRows((prev) => [
      ...prev,
      {
        key: rowKeyRef.current++,
        instanceId: "",
        tag: "",
        systemPrompt: "",
        active: true,
      },
    ]);
  }

  function removeRow(key) {
    setRows((prev) => prev.filter((row) => row.key !== key));
  }

  async function copySection(text, section) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        // Fallback for non-secure contexts without the async API.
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

  async function saveAgent(e) {
    e.preventDefault();
    setFormError("");
    await onSaveAgent(agent, { rolePrompt, actionsPrompt, outputPolicyPrompt, active: isActive });
  }

  async function saveMappings() {
    setFormError("");
    if (rows.length === 0) {
      setFormError("At least one mapping is required.");
      return;
    }
    if (rows.some((row) => !row.instanceId)) {
      setFormError("Every mapping row needs an LLM instance.");
      return;
    }
    const payload = rows.map((row, index) => ({
      instanceId: Number(row.instanceId),
      priority: index + 1,
      tag: row.tag.trim() || null,
      systemPrompt: row.systemPrompt.trim() || null,
      active: row.active,
    }));
    await onSaveMappings(agent, payload);
  }

  return (
    <div className="agent-editor">
      <div className="agent-editor-head">
        <div>
          <div className="card-head">
            <h3>{agentName(agent)}</h3>
            <StatusIndicator active={isActive} />
          </div>
          <p className="muted mono admin-row-meta">{agent.className}</p>
        </div>
        <div className="agent-editor-actions">
          <div className="agent-editor-stats tabular">
            <span>
              {rows.length} {rows.length === 1 ? "LLM mapping" : "LLM mappings"}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {agentSkills(agent).length}{" "}
              {agentSkills(agent).length === 1 ? "skill" : "skills"}
            </span>
            <span aria-hidden="true">·</span>
            <span>{toolCountLabel(agent)}</span>
          </div>
          {onShowHistory && (
            <button type="button" className="mini" onClick={onShowHistory}>
              History
            </button>
          )}
        </div>
      </div>

      {agent.description && <p className="agent-desc">{agent.description}</p>}

      <form className="admin-form agent-base-form" onSubmit={saveAgent}>
        <label className="check-row">
          <input
            type="checkbox"
            checked={isActive}
            onChange={(e) => setIsActive(e.target.checked)}
          />
          Agent active
        </label>
        <PromptPartEditor
          label="Role prompt"
          placeholder="Who this agent is and who reads its output…"
          value={rolePrompt}
          onChange={setRolePrompt}
          onCopy={() => copySection(rolePrompt, "role")}
          copied={copiedSection === "role"}
          onFullscreen={() => setFullSection("role")}
        />
        <PromptPartEditor
          label="Actions prompt"
          hint="Discarded when this agent runs inside a loop — the step's instruction prompt applies instead."
          placeholder="Domain rules and deliverable structure…"
          value={actionsPrompt}
          onChange={setActionsPrompt}
          onCopy={() => copySection(actionsPrompt, "actions")}
          copied={copiedSection === "actions"}
          onFullscreen={() => setFullSection("actions")}
        />
        <PromptPartEditor
          label="Output policy prompt"
          hint="Discarded when this agent runs inside a loop — the step's output policy prompts apply instead."
          placeholder="Response contract and envelope rules…"
          value={outputPolicyPrompt}
          onChange={setOutputPolicyPrompt}
          onCopy={() => copySection(outputPolicyPrompt, "policy")}
          copied={copiedSection === "policy"}
          onFullscreen={() => setFullSection("policy")}
        />
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            Save agent
          </button>
        </div>
      </form>

      <section className="mappings">
        <div className="section-head">
          <div>
            <h4>Priority LLM chain</h4>
            <p className="muted">
              Tried top-to-bottom at runtime; override prompt or tag per slot.
            </p>
          </div>
          <button
            type="button"
            className="mini"
            onClick={addRow}
            disabled={busy || instances.length === 0}
          >
            + Add mapping
          </button>
        </div>
        {instances.length === 0 ? (
          <p className="muted">
            Create an LLM instance in the Instances section before adding
            mappings.
          </p>
        ) : rows.length === 0 ? (
          <p className="muted">
            No mappings. This agent cannot resolve an LLM until one is added.
          </p>
        ) : (
          <ol className="mapping-list">
            {rows.map((row, index) => (
              <li key={row.key} className="mapping-item">
                <div className="mapping-item-top">
                  <span
                    className="priority"
                    aria-label={`Priority ${index + 1}`}
                  >
                    #{index + 1}
                  </span>
                  <select
                    value={row.instanceId}
                    onChange={(e) =>
                      updateRow(row.key, { instanceId: e.target.value })
                    }
                    aria-label={`LLM instance for priority ${index + 1}`}
                  >
                    <option value="">Select an instance…</option>
                    {instances.map((instance) => (
                      <option key={instance.id} value={instance.id}>
                        {instanceLabel(instance)}
                      </option>
                    ))}
                  </select>
                  <label className="check-row compact">
                    <input
                      type="checkbox"
                      checked={row.active}
                      onChange={(e) =>
                        updateRow(row.key, { active: e.target.checked })
                      }
                    />
                    Active
                  </label>
                  <div className="mapping-actions">
                    <div className="mapping-reorder-group" role="group" aria-label={`Reorder mapping ${index + 1}`}>
                      <button
                        type="button"
                        className="mini"
                        onClick={() => moveRow(index, -1)}
                        disabled={busy || index === 0}
                        aria-label={`Move mapping ${index + 1} up`}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="mini"
                        onClick={() => moveRow(index, 1)}
                        disabled={busy || index === rows.length - 1}
                        aria-label={`Move mapping ${index + 1} down`}
                      >
                        ↓
                      </button>
                    </div>
                    <button
                      type="button"
                      className="mini danger"
                      onClick={() => removeRow(row.key)}
                      disabled={busy}
                      aria-label={`Remove mapping ${index + 1}`}
                    >
                      Remove
                    </button>
                  </div>
                </div>
                <div className="mapping-item-fields">
                  <input
                    type="text"
                    value={row.tag}
                    onChange={(e) => updateRow(row.key, { tag: e.target.value })}
                    placeholder="Tag (optional, e.g. primary)"
                    aria-label={`Tag for priority ${index + 1}`}
                    spellCheck={false}
                  />
                  <input
                    type="text"
                    value={row.systemPrompt}
                    onChange={(e) =>
                      updateRow(row.key, { systemPrompt: e.target.value })
                    }
                    placeholder="System prompt override (optional)"
                    aria-label={`System prompt override for priority ${index + 1}`}
                    spellCheck={false}
                  />
                </div>
              </li>
            ))}
          </ol>
        )}
        <FormError message={formError} />
        <div className="form-actions">
          <button
            type="button"
            className="primary"
            onClick={() => void saveMappings()}
            disabled={busy || instances.length === 0}
          >
            Save mappings
          </button>
          <span className="muted">
            Saved atomically; priorities follow the listed order.
          </span>
        </div>
      </section>

      <AgentSkillsEditor
        agent={agent}
        skills={skills}
        busy={busy}
        onSave={(payload) => onSaveSkills(agent, payload)}
      />

      <AgentToolsEditor
        agent={agent}
        tools={tools}
        busy={busy}
        onSave={(payload) => onSaveTools(agent, payload)}
      />
      {fullSection && (
        <FullscreenViewer
          title={`${agentName(agent)} — ${
            fullSection === "role"
              ? "Role prompt"
              : fullSection === "actions"
                ? "Actions prompt"
                : "Output policy prompt"
          }`}
          text={
            fullSection === "role"
              ? rolePrompt
              : fullSection === "actions"
                ? actionsPrompt
                : outputPolicyPrompt
          }
          onClose={() => setFullSection(null)}
          onSave={(next) =>
            (fullSection === "role"
              ? setRolePrompt
              : fullSection === "actions"
                ? setActionsPrompt
                : setOutputPolicyPrompt)(next)
          }
        />
      )}
    </div>
  );
}

