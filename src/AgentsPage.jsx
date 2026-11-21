import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createLlmAccount,
  createLlmInstance,
  createLlmModel,
  createLlmProvider,
  createSkill,
  listLlmInstances,
  listLlmModels,
  listLlmProviders,
  listManagedAgents,
  listSkills,
  replaceAgentMappings,
  replaceAgentSkills,
  updateLlmAccount,
  updateLlmInstance,
  updateLlmProvider,
  updateManagedAgent,
  updateSkill,
} from "./api.js";

const IMPLEMENTATIONS = [
  "OPENAI_COMPATIBLE",
  "GEMINI_NATIVE",
  "OLLAMA_NATIVE",
  "CUSTOM",
];

const SECTIONS = [
  {
    id: "agents",
    label: "Agents",
    title: "Agents",
    description:
      "Spring @Agent beans discovered at startup. Edit prompts, activation, the priority LLM chain, and attached skills used at runtime.",
  },
  {
    id: "skills",
    label: "Skills",
    title: "Skills",
    description:
      "Reusable capability packs with category, content, and an active flag. Attach one or more skills to an agent from the Agents section.",
  },
  {
    id: "providers",
    label: "Providers",
    title: "Providers & accounts",
    description:
      "Provider endpoints and pooled credentials. Saving changes takes effect on the next request; stored secrets are never displayed.",
  },
  {
    id: "models",
    label: "Models",
    title: "Models",
    description:
      "Model identifiers, context windows, and default hyperparameters available to LLM instances.",
  },
  {
    id: "instances",
    label: "Instances",
    title: "LLM instances",
    description:
      "Executable bindings of a provider account and a model, with optional parameter overrides.",
  },
];

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function isMissingApi(error) {
  return [404, 405, 501, 503].includes(error?.status);
}

function activeFlag(record) {
  return record?.isActive !== false && record?.active !== false;
}

function providerAccounts(provider) {
  return asArray(
    provider?.accounts ??
      provider?.providerAccounts ??
      provider?.llmProviderAccounts,
  );
}

function providerEndpoint(provider) {
  return provider?.endpoint ?? provider?.apiEndpoint ?? "";
}

function providerParameters(provider) {
  return provider?.parametersJson ?? provider?.providerParameters ?? null;
}

function accountName(account) {
  return account?.name ?? account?.accountName ?? "";
}

function accountRateLimit(account) {
  return account?.rateLimitConfig ?? account?.rateLimit ?? null;
}

function modelDefaults(model) {
  return model?.defaultsJson ?? model?.defaultParameters ?? null;
}

function instanceOverrides(instance) {
  return instance?.overridesJson ?? instance?.parameterOverrides ?? null;
}

function mappingTag(mapping) {
  return mapping?.tag ?? mapping?.descriptionTag ?? "";
}

function mappingPrompt(mapping) {
  return mapping?.systemPrompt ?? mapping?.prompt ?? "";
}

function agentMappings(agent) {
  return asArray(
    agent?.mappings ?? agent?.agentLlmMappings ?? agent?.llmMappings,
  )
    .filter((mapping) => mapping && typeof mapping === "object")
    .slice()
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
}

function agentSkills(agent) {
  return asArray(agent?.skills ?? agent?.agentSkills)
    .filter((link) => link && typeof link === "object")
    .slice()
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
}

function skillLinkId(link) {
  return link?.skillId ?? link?.skill?.id ?? null;
}

function mappingInstanceId(mapping) {
  return (
    mapping?.llmInstanceId ??
    mapping?.instanceId ??
    mapping?.llmInstance?.id ??
    mapping?.instance?.id ??
    null
  );
}

function instanceAccountId(instance) {
  return (
    instance?.providerAccountId ??
    instance?.providerAccount?.id ??
    instance?.account?.id ??
    null
  );
}

function instanceModelId(instance) {
  return instance?.modelId ?? instance?.model?.id ?? null;
}

function prettyJson(value) {
  if (value == null) return "";
  if (typeof value === "string") {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function parseJson(text, label) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(`${label} must be valid JSON.`);
  }
}

/** Serializes a parsed JSON value for APIs that store JSON as text columns. */
function jsonText(value) {
  return value == null ? null : JSON.stringify(value);
}

/** One-line JSON for compact table cells. */
function compactJson(value) {
  if (value == null) return "";
  if (typeof value === "string") {
    try {
      return JSON.stringify(JSON.parse(value));
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function errorText(error) {
  return error?.message || "The request failed.";
}

function modelLabel(model) {
  if (!model) return "Unknown model";
  return [model.name ?? model.modelName, model.version]
    .filter(Boolean)
    .join(":");
}

function SectionForm({ title, children, disabled, submitLabel, onSubmit }) {
  return (
    <details className="admin-card">
      <summary>{title}</summary>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        {children}
        <div className="form-actions">
          <button type="submit" className="primary" disabled={disabled}>
            {submitLabel}
          </button>
        </div>
      </form>
    </details>
  );
}

function FormError({ message }) {
  if (!message) return null;
  return (
    <p className="form-error" role="alert">
      {message}
    </p>
  );
}

function ProviderForm({ busy, onCreate }) {
  const [name, setName] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [implementationType, setImplementationType] = useState(
    IMPLEMENTATIONS[0],
  );
  const [parameters, setParameters] = useState("");
  const [formError, setFormError] = useState("");

  async function submit() {
    setFormError("");
    if (!name.trim() || !endpoint.trim()) {
      setFormError("Name and API endpoint are required.");
      return;
    }
    let providerParameters;
    try {
      providerParameters = parseJson(parameters, "Provider parameters");
    } catch (err) {
      setFormError(err.message);
      return;
    }
    const ok = await onCreate({
      name: name.trim(),
      endpoint: endpoint.trim(),
      implementationType,
      parameters: jsonText(providerParameters),
    });
    if (ok) {
      setName("");
      setEndpoint("");
      setParameters("");
      setImplementationType(IMPLEMENTATIONS[0]);
    }
  }

  return (
    <SectionForm
      title="Register provider"
      disabled={busy}
      submitLabel="Add provider"
      onSubmit={submit}
    >
      <div className="form-row">
        <label>
          Name
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="OpenRouter"
            spellCheck={false}
          />
        </label>
        <label>
          Implementation
          <select
            value={implementationType}
            onChange={(e) => setImplementationType(e.target.value)}
          >
            {IMPLEMENTATIONS.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        API endpoint
        <input
          value={endpoint}
          onChange={(e) => setEndpoint(e.target.value)}
          placeholder="https://openrouter.ai/api/v1"
          spellCheck={false}
        />
      </label>
      <label>
        Provider parameters (JSON, optional)
        <textarea
          value={parameters}
          onChange={(e) => setParameters(e.target.value)}
          placeholder='{"timeoutSeconds": 60}'
          spellCheck={false}
        />
      </label>
      <FormError message={formError} />
    </SectionForm>
  );
}

function AccountForm({ busy, onCreate }) {
  const [accountName, setAccountName] = useState("");
  const [description, setDescription] = useState("");
  const [credentials, setCredentials] = useState("");
  const [rateLimits, setRateLimits] = useState("");
  const [formError, setFormError] = useState("");

  async function submit() {
    setFormError("");
    if (!accountName.trim()) {
      setFormError("An account name is required.");
      return;
    }
    let parsedCredentials;
    let rateLimitConfig;
    try {
      parsedCredentials = parseJson(credentials, "Credentials");
      rateLimitConfig = parseJson(rateLimits, "Rate limits");
    } catch (err) {
      setFormError(err.message);
      return;
    }
    const ok = await onCreate({
      name: accountName.trim(),
      description: description.trim() || null,
      credentials: jsonText(parsedCredentials),
      rateLimit: jsonText(rateLimitConfig),
      active: true,
    });
    if (ok) {
      setAccountName("");
      setDescription("");
      setCredentials("");
      setRateLimits("");
    }
  }

  return (
    <details className="account-form">
      <summary>Add account</summary>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="form-row">
          <label>
            Account name
            <input
              value={accountName}
              onChange={(e) => setAccountName(e.target.value)}
              placeholder="gemini-paid-prod"
              spellCheck={false}
            />
          </label>
          <label>
            Description
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Production key"
            />
          </label>
        </div>
        <label>
          Credentials (JSON, optional — never displayed)
          <textarea
            value={credentials}
            onChange={(e) => setCredentials(e.target.value)}
            placeholder='{"apiKey": "..."}'
            spellCheck={false}
          />
        </label>
        <label>
          Rate limits (JSON, optional)
          <textarea
            value={rateLimits}
            onChange={(e) => setRateLimits(e.target.value)}
            placeholder='{"rpm": 60, "tpm": 100000}'
            spellCheck={false}
          />
        </label>
        <FormError message={formError} />
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            Add account
          </button>
        </div>
      </form>
    </details>
  );
}

function ProviderEditForm({ provider, busy, onSave }) {
  const [endpoint, setEndpoint] = useState(providerEndpoint(provider));
  const [implementationType, setImplementationType] = useState(
    provider.implementationType || IMPLEMENTATIONS[0],
  );
  const [parameters, setParameters] = useState(
    prettyJson(providerParameters(provider)),
  );
  const [formError, setFormError] = useState("");

  async function submit() {
    setFormError("");
    if (!endpoint.trim()) {
      setFormError("An API endpoint is required.");
      return;
    }
    let providerParameters;
    try {
      providerParameters = parseJson(parameters, "Provider parameters");
    } catch (err) {
      setFormError(err.message);
      return;
    }
    await onSave({
      endpoint: endpoint.trim(),
      implementationType,
      parameters: jsonText(providerParameters),
    });
  }

  return (
    <details className="account-form">
      <summary>Edit provider</summary>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label>
          API endpoint
          <input
            value={endpoint}
            onChange={(e) => setEndpoint(e.target.value)}
            spellCheck={false}
          />
        </label>
        <label>
          Implementation
          <select
            value={implementationType}
            onChange={(e) => setImplementationType(e.target.value)}
          >
            {IMPLEMENTATIONS.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </label>
        <label>
          Provider parameters (JSON, optional)
          <textarea
            value={parameters}
            onChange={(e) => setParameters(e.target.value)}
            spellCheck={false}
          />
        </label>
        <FormError message={formError} />
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            Save provider
          </button>
        </div>
      </form>
    </details>
  );
}

function AccountEditForm({ account, busy, onSave }) {
  const [description, setDescription] = useState(account.description || "");
  const [credentials, setCredentials] = useState("");
  const [rateLimits, setRateLimits] = useState(
    prettyJson(accountRateLimit(account)),
  );
  const [formError, setFormError] = useState("");

  async function submit() {
    setFormError("");
    let parsedCredentials;
    let rateLimitConfig;
    try {
      parsedCredentials = parseJson(credentials, "Credentials");
      rateLimitConfig = parseJson(rateLimits, "Rate limits");
    } catch (err) {
      setFormError(err.message);
      return;
    }
    const payload = {
      description: description.trim() || null,
      rateLimit: jsonText(rateLimitConfig),
    };
    // An empty credentials box leaves the stored secret untouched.
    if (credentials.trim()) payload.credentials = jsonText(parsedCredentials);
    const ok = await onSave(payload);
    if (ok) setCredentials("");
  }

  return (
    <details className="account-form">
      <summary>Edit / rotate</summary>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label>
          Description
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <label>
          New credentials (JSON, optional — leave blank to keep)
          <textarea
            value={credentials}
            onChange={(e) => setCredentials(e.target.value)}
            placeholder='{"apiKey": "..."}'
            spellCheck={false}
          />
        </label>
        <label>
          Rate limits (JSON, optional)
          <textarea
            value={rateLimits}
            onChange={(e) => setRateLimits(e.target.value)}
            placeholder='{"rpm": 60, "tpm": 100000}'
            spellCheck={false}
          />
        </label>
        <FormError message={formError} />
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            Save account
          </button>
        </div>
      </form>
    </details>
  );
}

function InstanceEditForm({ instance, busy, onSave }) {
  const [overrides, setOverrides] = useState(
    prettyJson(instanceOverrides(instance)),
  );
  const [formError, setFormError] = useState("");

  async function submit() {
    setFormError("");
    let parameterOverrides;
    try {
      parameterOverrides = parseJson(overrides, "Parameter overrides");
    } catch (err) {
      setFormError(err.message);
      return;
    }
    await onSave({ overrides: jsonText(parameterOverrides) });
  }

  return (
    <details className="account-form">
      <summary>Edit overrides</summary>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label>
          Parameter overrides (JSON, optional)
          <textarea
            value={overrides}
            onChange={(e) => setOverrides(e.target.value)}
            placeholder='{"temperature": 0.1}'
            spellCheck={false}
          />
        </label>
        <FormError message={formError} />
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            Save overrides
          </button>
        </div>
      </form>
    </details>
  );
}

function SkillForm({ busy, onCreate }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("");
  const [subCategory, setSubCategory] = useState("");
  const [content, setContent] = useState("");
  const [formError, setFormError] = useState("");

  async function submit() {
    setFormError("");
    if (!name.trim()) {
      setFormError("A skill name is required.");
      return;
    }
    const ok = await onCreate({
      name: name.trim(),
      description: description.trim() || null,
      category: category.trim() || null,
      subCategory: subCategory.trim() || null,
      content: content.trim() || null,
    });
    if (ok) {
      setName("");
      setDescription("");
      setCategory("");
      setSubCategory("");
      setContent("");
    }
  }

  return (
    <SectionForm
      title="Register skill"
      disabled={busy}
      submitLabel="Add skill"
      onSubmit={submit}
    >
      <div className="form-row">
        <label>
          Name
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="iosswiftui"
            spellCheck={false}
          />
        </label>
        <label>
          Category
          <input
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            placeholder="agent or language"
            spellCheck={false}
          />
        </label>
      </div>
      <div className="form-row">
        <label>
          Sub-category
          <input
            value={subCategory}
            onChange={(e) => setSubCategory(e.target.value)}
            placeholder="ios"
            spellCheck={false}
          />
        </label>
        <label>
          Description
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Short summary of the skill"
          />
        </label>
      </div>
      <label>
        Content
        <textarea
          className="prompt"
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="Skill instructions or capability pack content…"
        />
      </label>
      <FormError message={formError} />
    </SectionForm>
  );
}

function SkillEditForm({ skill, busy, onSave }) {
  const [description, setDescription] = useState(skill.description || "");
  const [category, setCategory] = useState(skill.category || "");
  const [subCategory, setSubCategory] = useState(skill.subCategory || "");
  const [content, setContent] = useState(skill.content || "");
  const [formError, setFormError] = useState("");

  async function submit() {
    setFormError("");
    await onSave({
      description: description.trim() || null,
      category: category.trim() || null,
      subCategory: subCategory.trim() || null,
      content: content.trim() || null,
    });
  }

  return (
    <details className="account-form">
      <summary>Edit skill</summary>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="form-row">
          <label>
            Category
            <input
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              spellCheck={false}
            />
          </label>
          <label>
            Sub-category
            <input
              value={subCategory}
              onChange={(e) => setSubCategory(e.target.value)}
              spellCheck={false}
            />
          </label>
        </div>
        <label>
          Description
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <label>
          Content
          <textarea
            className="prompt"
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
        </label>
        <FormError message={formError} />
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            Save skill
          </button>
        </div>
      </form>
    </details>
  );
}

function AgentSkillsEditor({ agent, skills, busy, onSave }) {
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
        <h4>Attached skills</h4>
        <button
          type="button"
          className="mini"
          onClick={addRow}
          disabled={busy || skills.length === 0}
        >
          Attach skill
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
                {index + 1}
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

function ModelForm({ busy, onCreate }) {
  const [modelName, setModelName] = useState("");
  const [version, setVersion] = useState("");
  const [contextSize, setContextSize] = useState("8192");
  const [parameters, setParameters] = useState("");
  const [formError, setFormError] = useState("");

  async function submit() {
    setFormError("");
    if (!modelName.trim() || !version.trim()) {
      setFormError("Model name and version are required.");
      return;
    }
    const size = Number(contextSize);
    if (!Number.isInteger(size) || size <= 0) {
      setFormError("Context size must be a positive integer.");
      return;
    }
    let defaultParameters;
    try {
      defaultParameters = parseJson(parameters, "Default parameters");
    } catch (err) {
      setFormError(err.message);
      return;
    }
    const ok = await onCreate({
      name: modelName.trim(),
      version: version.trim(),
      contextSize: size,
      defaults: jsonText(defaultParameters),
    });
    if (ok) {
      setModelName("");
      setVersion("");
      setContextSize("8192");
      setParameters("");
    }
  }

  return (
    <SectionForm
      title="Register model"
      disabled={busy}
      submitLabel="Add model"
      onSubmit={submit}
    >
      <div className="form-row">
        <label>
          Model name
          <input
            value={modelName}
            onChange={(e) => setModelName(e.target.value)}
            placeholder="qwen3-coder"
            spellCheck={false}
          />
        </label>
        <label>
          Version
          <input
            value={version}
            onChange={(e) => setVersion(e.target.value)}
            placeholder="30b"
            spellCheck={false}
          />
        </label>
      </div>
      <label>
        Context size (tokens)
        <input
          type="number"
          min="1"
          value={contextSize}
          onChange={(e) => setContextSize(e.target.value)}
        />
      </label>
      <label>
        Default parameters (JSON, optional)
        <textarea
          value={parameters}
          onChange={(e) => setParameters(e.target.value)}
          placeholder='{"temperature": 0.7, "top_p": 0.95}'
          spellCheck={false}
        />
      </label>
      <FormError message={formError} />
    </SectionForm>
  );
}

function InstanceForm({ busy, accounts, models, onCreate }) {
  const [name, setName] = useState("");
  const [accountId, setAccountId] = useState("");
  const [modelId, setModelId] = useState("");
  const [overrides, setOverrides] = useState("");
  const [formError, setFormError] = useState("");

  async function submit() {
    setFormError("");
    if (!name.trim() || !accountId || !modelId) {
      setFormError("Name, provider account, and model are required.");
      return;
    }
    let parameterOverrides;
    try {
      parameterOverrides = parseJson(overrides, "Parameter overrides");
    } catch (err) {
      setFormError(err.message);
      return;
    }
    const ok = await onCreate({
      name: name.trim(),
      providerAccountId: Number(accountId),
      modelId: Number(modelId),
      overrides: jsonText(parameterOverrides),
      active: true,
    });
    if (ok) {
      setName("");
      setAccountId("");
      setModelId("");
      setOverrides("");
    }
  }

  const ready = accounts.length > 0 && models.length > 0;

  return (
    <SectionForm
      title="Create LLM instance"
      disabled={busy || !ready}
      submitLabel="Add instance"
      onSubmit={submit}
    >
      {!ready && (
        <p className="muted">
          Register at least one provider account and one model first.
        </p>
      )}
      <label>
        Instance name
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="qwen3-local-coding"
          spellCheck={false}
        />
      </label>
      <div className="form-row">
        <label>
          Provider account
          <select
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
          >
            <option value="">Select an account…</option>
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {[account.providerName, accountName(account)]
                  .filter(Boolean)
                  .join(" / ")}
              </option>
            ))}
          </select>
        </label>
        <label>
          Model
          <select value={modelId} onChange={(e) => setModelId(e.target.value)}>
            <option value="">Select a model…</option>
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {modelLabel(model)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        Parameter overrides (JSON, optional)
        <textarea
          value={overrides}
          onChange={(e) => setOverrides(e.target.value)}
          placeholder='{"temperature": 0.1}'
          spellCheck={false}
        />
      </label>
      <FormError message={formError} />
    </SectionForm>
  );
}

function AgentEditor({
  agent,
  instances,
  instanceLabel,
  skills,
  busy,
  onSaveAgent,
  onSaveMappings,
  onSaveSkills,
}) {
  const [prompt, setPrompt] = useState(agent.systemPrompt || "");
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

  async function saveAgent(e) {
    e.preventDefault();
    setFormError("");
    await onSaveAgent(agent, { systemPrompt: prompt, active: isActive });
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
      <div className="card-head">
        <h3>{agent.beanName}</h3>
        <span className={`badge ${isActive ? "badge-on" : "badge-off"}`}>
          {isActive ? "active" : "inactive"}
        </span>
      </div>
      <p className="muted mono">{agent.className}</p>
      {agent.description && <p className="agent-desc">{agent.description}</p>}

      <form className="admin-form" onSubmit={saveAgent}>
        <label className="check-row">
          <input
            type="checkbox"
            checked={isActive}
            onChange={(e) => setIsActive(e.target.checked)}
          />
          Agent active
        </label>
        <label>
          System prompt
          <textarea
            className="prompt"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Base system instructions for this agent…"
          />
        </label>
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            Save agent
          </button>
        </div>
      </form>

      <section className="mappings">
        <div className="section-head">
          <h4>Priority LLM chain</h4>
          <button
            type="button"
            className="mini"
            onClick={addRow}
            disabled={busy || instances.length === 0}
          >
            Add mapping
          </button>
        </div>
        {instances.length === 0 ? (
          <p className="muted">
            Create an LLM instance before adding mappings.
          </p>
        ) : rows.length === 0 ? (
          <p className="muted">
            No mappings. This agent cannot resolve an LLM until one is added.
          </p>
        ) : (
          <ol className="mapping-list">
            {rows.map((row, index) => (
              <li key={row.key} className="mapping-row">
                <span className="priority" aria-label={`Priority ${index + 1}`}>
                  {index + 1}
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
                <input
                  type="text"
                  value={row.tag}
                  onChange={(e) => updateRow(row.key, { tag: e.target.value })}
                  placeholder="tag"
                  aria-label={`Tag for priority ${index + 1}`}
                  spellCheck={false}
                />
                <input
                  type="text"
                  value={row.systemPrompt}
                  onChange={(e) =>
                    updateRow(row.key, { systemPrompt: e.target.value })
                  }
                  placeholder="prompt override (optional)"
                  aria-label={`System prompt override for priority ${index + 1}`}
                  spellCheck={false}
                />
                <label className="check-row compact">
                  <input
                    type="checkbox"
                    checked={row.active}
                    onChange={(e) =>
                      updateRow(row.key, { active: e.target.checked })
                    }
                  />
                  active
                </label>
                <div className="mapping-actions">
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
    </div>
  );
}

export default function AgentsPage({ apiBase, health }) {
  const [section, setSection] = useState("agents");
  const [providers, setProviders] = useState([]);
  const [models, setModels] = useState([]);
  const [instances, setInstances] = useState([]);
  const [agents, setAgents] = useState([]);
  const [skills, setSkills] = useState([]);
  const [status, setStatus] = useState("loading");
  const [sectionErrors, setSectionErrors] = useState({});
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState(null);
  const [agentQuery, setAgentQuery] = useState("");
  const [agentOpen, setAgentOpen] = useState(false);
  const agentPickerRef = useRef(null);
  const loadRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++loadRef.current;
    const results = await Promise.allSettled([
      listLlmProviders(apiBase),
      listLlmModels(apiBase),
      listLlmInstances(apiBase),
      listManagedAgents(apiBase),
      listSkills(apiBase),
    ]);
    if (requestId !== loadRef.current) return;
    const failures = results
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason);
    if (failures.length === results.length) {
      const missing = failures.every(isMissingApi);
      setSectionErrors({});
      setStatus(missing ? "unavailable" : "unreachable");
      setError(missing ? "" : errorText(failures[0]));
      return;
    }

    setError("");
    const errors = {};
    const [providerResult, modelResult, instanceResult, agentResult, skillResult] =
      results;
    if (providerResult.status === "fulfilled") {
      setProviders(asArray(providerResult.value));
    } else {
      errors.providers = errorText(providerResult.reason);
    }
    if (modelResult.status === "fulfilled") {
      setModels(asArray(modelResult.value));
    } else {
      errors.models = errorText(modelResult.reason);
    }
    if (instanceResult.status === "fulfilled") {
      setInstances(asArray(instanceResult.value));
    } else {
      errors.instances = errorText(instanceResult.reason);
    }
    if (agentResult.status === "fulfilled") {
      const nextAgents = asArray(agentResult.value);
      setAgents(nextAgents);
      setSelectedAgentId((prev) => {
        if (prev != null && nextAgents.some((a) => a.id === prev)) {
          return prev;
        }
        return nextAgents[0]?.id ?? null;
      });
    } else {
      errors.agents = errorText(agentResult.reason);
    }
    if (skillResult.status === "fulfilled") {
      setSkills(asArray(skillResult.value));
    } else {
      errors.skills = errorText(skillResult.reason);
    }
    setSectionErrors(errors);
    setStatus("ready");
  }, [apiBase]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // Defer the fetch one tick so the effect's synchronous phase performs no
      // state updates; loading state is rendered from the initial value.
      await Promise.resolve();
      if (!cancelled) await load();
    })();
    return () => {
      cancelled = true;
      loadRef.current += 1;
    };
  }, [load]);

  useEffect(() => {
    function handlePointer(event) {
      if (agentPickerRef.current && !agentPickerRef.current.contains(event.target)) {
        setAgentOpen(false);
      }
    }
    document.addEventListener("mousedown", handlePointer);
    return () => document.removeEventListener("mousedown", handlePointer);
  }, []);

  const accounts = useMemo(
    () =>
      providers.flatMap((provider) =>
        providerAccounts(provider).map((account) => ({
          ...account,
          providerId: account.providerId ?? provider.id,
          providerName: account.providerName ?? provider.name,
        })),
      ),
    [providers],
  );

  const accountsById = useMemo(
    () => new Map(accounts.map((account) => [String(account.id), account])),
    [accounts],
  );
  const modelsById = useMemo(
    () => new Map(models.map((model) => [String(model.id), model])),
    [models],
  );
  const providersById = useMemo(
    () => new Map(providers.map((provider) => [String(provider.id), provider])),
    [providers],
  );
  const instancesById = useMemo(
    () => new Map(instances.map((instance) => [String(instance.id), instance])),
    [instances],
  );

  function instanceDetail(instance) {
    if (!instance) return "Unknown instance";
    const account =
      accountsById.get(String(instanceAccountId(instance))) ||
      instance.providerAccount ||
      instance.account ||
      null;
    const provider = account
      ? providersById.get(
          String(account.providerId ?? account.provider?.id ?? ""),
        )
      : null;
    const model =
      modelsById.get(String(instanceModelId(instance))) ||
      instance.model ||
      null;
    return [
      [provider?.name, accountName(account)].filter(Boolean).join(" / "),
      modelLabel(model),
    ]
      .filter(Boolean)
      .join(" · ");
  }

  function instanceLabel(instance) {
    if (!instance) return "Unknown instance";
    return [instance.name || `Instance #${instance.id}`, instanceDetail(instance)]
      .filter(Boolean)
      .join(" · ");
  }

  function refresh() {
    setStatus("loading");
    setError("");
    void load();
  }

  async function runMutation(action, message) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      setNotice(message);
      await load();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const sectionInfo = SECTIONS.find((item) => item.id === section) || SECTIONS[0];
  const selectedAgent =
    agents.find((agent) => agent.id === selectedAgentId) || null;

  function renderAgents() {
    if (sectionErrors.agents) {
      return <p className="error">{sectionErrors.agents}</p>;
    }
    if (agents.length === 0) {
      return (
        <p className="muted">
          No agents discovered yet. Agents are registered from Spring @Agent
          beans at startup.
        </p>
      );
    }
    return (
      <div className="admin-split">
        <div className="agent-picker" ref={agentPickerRef}>
          <div className="agent-combobox">
            <input
              type="text"
              className="agent-combobox-input"
              value={agentQuery}
              onChange={(e) => {
                setAgentQuery(e.target.value);
                setAgentOpen(true);
              }}
              onFocus={() => setAgentOpen(true)}
              placeholder={
                selectedAgent ? selectedAgent.beanName : "Search agents…"
              }
              spellCheck={false}
              aria-expanded={agentOpen}
              aria-haspopup="listbox"
              role="combobox"
            />
            {agentOpen && (
              <ul className="agent-combobox-list" role="listbox">
                {agents
                  .filter((agent) => {
                    const query = agentQuery.trim().toLowerCase();
                    if (!query) return true;
                    return (
                      (agent.beanName || "").toLowerCase().includes(query) ||
                      (agent.className || "").toLowerCase().includes(query)
                    );
                  })
                  .map((agent) => (
                    <li
                      key={agent.id}
                      role="option"
                      aria-selected={agent.id === selectedAgentId}
                      className={
                        agent.id === selectedAgentId
                          ? "is-selected"
                          : undefined
                      }
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setSelectedAgentId(agent.id);
                        setAgentQuery(agent.beanName);
                        setAgentOpen(false);
                      }}
                    >
                      <span className="agent-combobox-name">
                        {agent.beanName}
                      </span>
                      {activeFlag(agent) ? null : (
                        <span className="badge badge-off">inactive</span>
                      )}
                    </li>
                  ))}
                {agents.filter((agent) => {
                  const query = agentQuery.trim().toLowerCase();
                  if (!query) return true;
                  return (
                    (agent.beanName || "").toLowerCase().includes(query) ||
                    (agent.className || "").toLowerCase().includes(query)
                  );
                }).length === 0 && (
                  <li className="agent-combobox-empty">No matching agents.</li>
                )}
              </ul>
            )}
          </div>
          <p className="muted">
            {agents.filter((agent) => {
              const query = agentQuery.trim().toLowerCase();
              if (!query) return true;
              return (
                (agent.beanName || "").toLowerCase().includes(query) ||
                (agent.className || "").toLowerCase().includes(query)
              );
            }).length}{" "}
            of {agents.length} agents
          </p>
          {selectedAgent && (
            <p className="muted mono agent-picker-summary">
              {selectedAgent.className}
            </p>
          )}
          {selectedAgent && (
            <p className="muted agent-picker-chain">
              {agentMappings(selectedAgent)
                .filter((mapping) => mapping.active !== false)
                .map((mapping) => {
                  const instance = instancesById.get(
                    String(mappingInstanceId(mapping) ?? ""),
                  );
                  return instance ? instance.name || instanceLabel(instance) : "?";
                })
                .join(" → ") || "No active LLM mappings"}
            </p>
          )}
        </div>
        {selectedAgent ? (
          <AgentEditor
            key={selectedAgent.id}
            agent={selectedAgent}
            instances={instances}
            instanceLabel={instanceLabel}
            skills={skills}
            busy={busy}
            onSaveAgent={(agent, payload) =>
              runMutation(
                () => updateManagedAgent(apiBase, agent.id, payload),
                "Agent updated.",
              )
            }
            onSaveMappings={(agent, payload) =>
              runMutation(
                () => replaceAgentMappings(apiBase, agent.id, payload),
                "Mappings saved.",
              )
            }
            onSaveSkills={(agent, payload) =>
              runMutation(
                () => replaceAgentSkills(apiBase, agent.id, payload),
                "Skills saved.",
              )
            }
          />
        ) : (
          <p className="muted">Select an agent to edit it.</p>
        )}
      </div>
    );
  }

  function renderProviders() {
    if (sectionErrors.providers) {
      return <p className="error">{sectionErrors.providers}</p>;
    }
    return (
      <div className="admin-stack">
        <ProviderForm
          busy={busy}
          onCreate={(payload) =>
            runMutation(
              () => createLlmProvider(apiBase, payload),
              "Provider registered.",
            )
          }
        />
        {providers.length === 0 && (
          <p className="muted">No providers registered yet.</p>
        )}
        {providers.map((provider) => {
          const providerAccountList = providerAccounts(provider);
          return (
            <section className="admin-card" key={provider.id}>
              <div className="card-head">
                <h3>{provider.name}</h3>
                <span className="badge badge-muted">
                  {provider.implementationType}
                </span>
              </div>
              <p className="muted mono">{providerEndpoint(provider)}</p>
              {providerParameters(provider) != null && (
                <details className="json-details">
                  <summary>Provider parameters</summary>
                  <pre className="json">
                    {prettyJson(providerParameters(provider))}
                  </pre>
                </details>
              )}
              <ProviderEditForm
                key={`${provider.id}-${provider.updatedAt || ""}`}
                provider={provider}
                busy={busy}
                onSave={(payload) =>
                  runMutation(
                    () => updateLlmProvider(apiBase, provider.id, payload),
                    "Provider updated.",
                  )
                }
              />
              <h4>Accounts</h4>
              {providerAccountList.length === 0 ? (
                <p className="muted">No accounts on this provider yet.</p>
              ) : (
                <ul className="account-list">
                  {providerAccountList.map((account) => (
                    <li key={account.id}>
                      <div className="account-line">
                        <span>
                          <strong>{accountName(account)}</strong>
                          {account.description && (
                            <span className="muted">
                              {" "}
                              — {account.description}
                            </span>
                          )}
                        </span>
                        <span
                          className={`badge ${
                            activeFlag(account) ? "badge-on" : "badge-off"
                          }`}
                        >
                          {activeFlag(account) ? "active" : "inactive"}
                        </span>
                        <button
                          type="button"
                          className="mini"
                          disabled={busy}
                          onClick={() =>
                            void runMutation(
                              () =>
                                updateLlmAccount(apiBase, account.id, {
                                  active: !activeFlag(account),
                                }),
                              "Account updated.",
                            )
                          }
                        >
                          {activeFlag(account) ? "Disable" : "Enable"}
                        </button>
                      </div>
                      {accountRateLimit(account) != null && (
                        <p className="muted mono">
                          limits: {prettyJson(accountRateLimit(account))}
                        </p>
                      )}
                      <AccountEditForm
                        account={account}
                        busy={busy}
                        onSave={(payload) =>
                          runMutation(
                            () =>
                              updateLlmAccount(apiBase, account.id, payload),
                            "Account updated.",
                          )
                        }
                      />
                    </li>
                  ))}
                </ul>
              )}
              <AccountForm
                busy={busy}
                onCreate={(payload) =>
                  runMutation(
                    () => createLlmAccount(apiBase, provider.id, payload),
                    "Account added.",
                  )
                }
              />
            </section>
          );
        })}
      </div>
    );
  }

  function renderModels() {
    if (sectionErrors.models) {
      return <p className="error">{sectionErrors.models}</p>;
    }
    return (
      <div className="admin-stack">
        <ModelForm
          busy={busy}
          onCreate={(payload) =>
            runMutation(
              () => createLlmModel(apiBase, payload),
              "Model registered.",
            )
          }
        />
        {models.length === 0 && <p className="muted">No models registered yet.</p>}
        {models.length > 0 && (
          <section className="admin-card">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Version</th>
                  <th>Context</th>
                  <th>Defaults</th>
                </tr>
              </thead>
              <tbody>
                {models.map((model) => (
                  <tr key={model.id}>
                    <td>{model.name ?? model.modelName}</td>
                    <td>{model.version}</td>
                    <td>
                      {model.contextSize != null
                        ? model.contextSize.toLocaleString()
                        : "—"}
                    </td>
                    <td>
                      {modelDefaults(model) != null ? (
                        <code>{compactJson(modelDefaults(model))}</code>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </div>
    );
  }

  function renderInstances() {
    if (sectionErrors.instances) {
      return <p className="error">{sectionErrors.instances}</p>;
    }
    return (
      <div className="admin-stack">
        <InstanceForm
          busy={busy}
          accounts={accounts}
          models={models}
          onCreate={(payload) =>
            runMutation(
              () => createLlmInstance(apiBase, payload),
              "Instance created.",
            )
          }
        />
        {instances.length === 0 && (
          <p className="muted">No LLM instances configured yet.</p>
        )}
        {instances.length > 0 && (
          <section className="admin-card">
            <ul className="instance-list">
              {instances.map((instance) => (
                <li key={instance.id}>
                  <div className="account-line">
                    <span>
                      <strong>{instance.name}</strong>
                      <span className="muted"> — {instanceDetail(instance)}</span>
                    </span>
                    <span
                      className={`badge ${
                        activeFlag(instance) ? "badge-on" : "badge-off"
                      }`}
                    >
                      {activeFlag(instance) ? "active" : "inactive"}
                    </span>
                    <button
                      type="button"
                      className="mini"
                      disabled={busy}
                      onClick={() =>
                        void runMutation(
                          () =>
                            updateLlmInstance(apiBase, instance.id, {
                              active: !activeFlag(instance),
                            }),
                          "Instance updated.",
                        )
                      }
                    >
                      {activeFlag(instance) ? "Disable" : "Enable"}
                    </button>
                  </div>
                  {instanceOverrides(instance) != null && (
                    <p className="muted mono">
                      overrides: {prettyJson(instanceOverrides(instance))}
                    </p>
                  )}
                  <InstanceEditForm
                    instance={instance}
                    busy={busy}
                    onSave={(payload) =>
                      runMutation(
                        () =>
                          updateLlmInstance(apiBase, instance.id, payload),
                        "Instance updated.",
                      )
                    }
                  />
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    );
  }

  function renderSkills() {
    if (sectionErrors.skills) {
      return <p className="error">{sectionErrors.skills}</p>;
    }
    return (
      <div className="admin-stack">
        <SkillForm
          busy={busy}
          onCreate={(payload) =>
            runMutation(
              () => createSkill(apiBase, payload),
              "Skill registered.",
            )
          }
        />
        {skills.length === 0 && <p className="muted">No skills registered yet.</p>}
        {skills.length > 0 && (
          <section className="admin-card">
            <ul className="skill-list">
              {skills.map((skill) => (
                <li key={skill.id}>
                  <div className="account-line">
                    <span>
                      <strong>{skill.name}</strong>
                      <span className="muted">
                        {" — "}
                        {[skill.category, skill.subCategory]
                          .filter(Boolean)
                          .join(" / ") || "uncategorized"}
                      </span>
                    </span>
                    <span
                      className={`badge ${
                        activeFlag(skill) ? "badge-on" : "badge-off"
                      }`}
                    >
                      {activeFlag(skill) ? "active" : "inactive"}
                    </span>
                    <button
                      type="button"
                      className="mini"
                      disabled={busy}
                      onClick={() =>
                        void runMutation(
                          () =>
                            updateSkill(apiBase, skill.id, {
                              active: !activeFlag(skill),
                            }),
                          "Skill updated.",
                        )
                      }
                    >
                      {activeFlag(skill) ? "Disable" : "Enable"}
                    </button>
                  </div>
                  {skill.description && (
                    <p className="muted">{skill.description}</p>
                  )}
                  {skill.content && (
                    <details className="json-details">
                      <summary>Skill content</summary>
                      <pre className="json prompt">{skill.content}</pre>
                    </details>
                  )}
                  <SkillEditForm
                    key={`${skill.id}-${skill.updatedAt || ""}`}
                    skill={skill}
                    busy={busy}
                    onSave={(payload) =>
                      runMutation(
                        () => updateSkill(apiBase, skill.id, payload),
                        "Skill updated.",
                      )
                    }
                  />
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    );
  }

  return (
    <div className="admin-shell">
      <aside className="admin-sidebar" aria-label="Agent management sections">
        <h2>LLM Admin</h2>
        <nav className="admin-nav">
          {SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={section === item.id ? "is-active" : ""}
              aria-current={section === item.id ? "page" : undefined}
              onClick={() => {
                setSection(item.id);
                setNotice("");
                setError("");
              }}
            >
              <span>{item.label}</span>
              <span className="count">
                {item.id === "agents"
                  ? agents.length
                  : item.id === "skills"
                    ? skills.length
                    : item.id === "providers"
                      ? providers.length
                      : item.id === "models"
                        ? models.length
                        : instances.length}
              </span>
            </button>
          ))}
        </nav>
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
        <p className="side-note">
          {status === "ready"
            ? "Changes apply on the next request; no restart needed."
            : "Loads from /api/v1/llm-admin."}
        </p>
        <button
          type="button"
          className="mini"
          onClick={refresh}
          disabled={status === "loading"}
        >
          Refresh
        </button>
      </aside>

      <div className="admin-main">
        <header className="admin-header">
          <h1>{sectionInfo.title}</h1>
          <p className="subtitle">{sectionInfo.description}</p>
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

        {status === "loading" && <p className="muted">Loading…</p>}

        {status === "unavailable" && (
          <div className="admin-unavailable">
            <h2>Agent management API unavailable</h2>
            <p>
              This backend does not expose <code>/api/v1/llm-admin</code>. The
              page is ready for a backend that implements the LLM agent
              management design.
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

        {status === "ready" && (
          <>
            {section === "agents" && renderAgents()}
            {section === "skills" && renderSkills()}
            {section === "providers" && renderProviders()}
            {section === "models" && renderModels()}
            {section === "instances" && renderInstances()}
          </>
        )}
      </div>
    </div>
  );
}
