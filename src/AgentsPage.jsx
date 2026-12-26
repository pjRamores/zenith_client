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
  listTools,
  replaceAgentMappings,
  replaceAgentSkills,
  replaceAgentTools,
  updateLlmAccount,
  updateLlmInstance,
  updateLlmProvider,
  updateManagedAgent,
  updateSkill,
} from "./api.js";
import AuditHistoryDrawer from "./AuditHistory.jsx";
import FullscreenViewer from "./FullscreenViewer.jsx";
import AgentEditor, { FormError, StatusIndicator } from "./AgentEditor.jsx";
import {
  activeFlag,
  agentMappings,
  agentName,
  agentSkills,
  agentTools,
  asArray,
  toolCountLabel,
} from "./agentUtils.js";

const AGENTS_SELECTION_KEY = "zenith:agents-selection";

const STATUS_FILTERS = new Set(["all", "active", "inactive"]);

function normalizeStatusFilter(value) {
  return STATUS_FILTERS.has(value) ? value : "all";
}

function normalizeQuery(value) {
  return typeof value === "string" ? value : "";
}

function loadSavedAgentsSelection(base) {
  try {
    const saved = JSON.parse(window.localStorage.getItem(AGENTS_SELECTION_KEY));
    if (!saved || saved.base !== (base || "").trim().replace(/\/$/, "")) return null;
    const filters =
      saved.filters && typeof saved.filters === "object" ? saved.filters : {};
    return {
      section: typeof saved.section === "string" ? saved.section : null,
      agentId: saved.agentId ?? null,
      filters: {
        agentQuery: normalizeQuery(filters.agentQuery),
        agentStatusFilter: normalizeStatusFilter(filters.agentStatusFilter),
        skillQuery: normalizeQuery(filters.skillQuery),
        skillStatusFilter: normalizeStatusFilter(filters.skillStatusFilter),
        providerQuery: normalizeQuery(filters.providerQuery),
        modelQuery: normalizeQuery(filters.modelQuery),
        instanceQuery: normalizeQuery(filters.instanceQuery),
        instanceStatusFilter: normalizeStatusFilter(
          filters.instanceStatusFilter,
        ),
      },
    };
  } catch {
    return null;
  }
}

const IMPLEMENTATIONS = [
  "OPENAI_COMPATIBLE",
  "GEMINI_NATIVE",
  "OLLAMA_NATIVE",
  "CUSTOM",
];

const SECTIONS = [
  {
    id: "models",
    step: 1,
    label: "Models",
    title: "Models",
    description:
      "Model identifiers, context windows, and default hyperparameters available to LLM instances.",
  },
  {
    id: "providers",
    step: 2,
    label: "Providers",
    title: "Providers & accounts",
    description:
      "Provider endpoints and pooled credentials. Saving changes takes effect on the next request; stored secrets are never displayed.",
  },
  {
    id: "instances",
    step: 3,
    label: "Instances",
    title: "LLM instances",
    description:
      "Executable bindings of a provider account and a model, with optional parameter overrides.",
  },
  {
    id: "skills",
    step: 4,
    label: "Skills",
    title: "Skills",
    description:
      "Reusable capability packs with category, content, and an active flag. Attach one or more skills to an agent from the Agents section.",
  },
  {
    id: "agents",
    step: 5,
    label: "Agents",
    title: "Agents",
    description:
      "Agents live in the registry, each mapping a name to an orchestrator bean. Edit prompts, activation, the priority LLM chain, and attached skills used at runtime.",
  },
];

function isMissingApi(error) {
  return [404, 405, 501, 503].includes(error?.status);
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

function shortClassName(className) {
  if (!className) return "";
  const parts = String(className).split(".");
  return parts[parts.length - 1] || className;
}

/** Display name of an agent registry row. */
function SectionCreatePanel({
  title,
  children,
  disabled,
  submitLabel,
  onSubmit,
  onCancel,
}) {
  return (
    <section className="admin-card admin-create-panel" aria-label={title}>
      <div className="admin-panel-head">
        <h3>{title}</h3>
      </div>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        {children}
        <div className="form-actions">
          <button type="button" className="ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={disabled}>
            {submitLabel}
          </button>
        </div>
      </form>
    </section>
  );
}

function ProviderForm({ busy, onCreate, onCancel }) {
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
    <SectionCreatePanel
      title="Register provider"
      disabled={busy}
      submitLabel="Add provider"
      onSubmit={submit}
      onCancel={onCancel}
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
    </SectionCreatePanel>
  );
}

function AccountForm({ busy, onCreate, onCancel }) {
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
      onCancel?.();
    }
  }

  return (
    <div className="admin-inline-editor">
      <div className="admin-panel-head">
        <h4>New pooled account</h4>
      </div>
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
          <button type="button" className="ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy}>
            Add account
          </button>
        </div>
      </form>
    </div>
  );
}

function ProviderEditForm({ provider, busy, onSave, onCancel }) {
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
    const ok = await onSave({
      endpoint: endpoint.trim(),
      implementationType,
      parameters: jsonText(providerParameters),
    });
    if (ok) onCancel?.();
  }

  return (
    <div className="admin-inline-editor">
      <div className="admin-panel-head">
        <h4>Edit provider configuration</h4>
      </div>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="form-row">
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
        </div>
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
          <button type="button" className="ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy}>
            Save provider
          </button>
        </div>
      </form>
    </div>
  );
}

function AccountEditForm({ account, busy, onSave, onCancel }) {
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
    if (ok) {
      setCredentials("");
      onCancel?.();
    }
  }

  return (
    <div className="admin-inline-editor">
      <div className="admin-panel-head">
        <h4>Edit or rotate credentials</h4>
      </div>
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
          <button type="button" className="ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy}>
            Save account
          </button>
        </div>
      </form>
    </div>
  );
}

function AccountRow({ account, busy, onUpdate }) {
  const [editing, setEditing] = useState(false);
  const isActive = activeFlag(account);

  return (
    <li className="admin-sublist-item">
      <div className="admin-row-head">
        <div className="admin-row-title">
          <strong>{accountName(account)}</strong>
          {account.description && (
            <span className="muted"> · {account.description}</span>
          )}
        </div>
        <div className="admin-row-actions">
          <StatusIndicator active={isActive} />
          <button
            type="button"
            className="mini"
            onClick={() => setEditing((v) => !v)}
          >
            {editing ? "Close" : "Edit / rotate"}
          </button>
          <button
            type="button"
            className="mini"
            disabled={busy}
            onClick={() =>
              void onUpdate({
                active: !isActive,
              })
            }
          >
            {isActive ? "Disable" : "Enable"}
          </button>
        </div>
      </div>
      {accountRateLimit(account) != null && (
        <p className="muted mono admin-row-meta">
          limits: {compactJson(accountRateLimit(account))}
        </p>
      )}
      {editing && (
        <AccountEditForm
          account={account}
          busy={busy}
          onSave={onUpdate}
          onCancel={() => setEditing(false)}
        />
      )}
    </li>
  );
}

function ProviderCard({
  provider,
  busy,
  onSaveProvider,
  onAddAccount,
  onUpdateAccount,
}) {
  const [editing, setEditing] = useState(false);
  const [addingAccount, setAddingAccount] = useState(false);
  const [showParams, setShowParams] = useState(false);
  const providerAccountList = providerAccounts(provider);
  const params = providerParameters(provider);

  return (
    <section className="admin-card">
      <div className="admin-row-head">
        <div className="admin-row-title">
          <h3>{provider.name}</h3>
          <span className="muted mono">{provider.implementationType}</span>
          <span className="muted tabular">
            · {providerAccountList.length}{" "}
            {providerAccountList.length === 1 ? "account" : "accounts"}
          </span>
        </div>
        <div className="admin-row-actions">
          {params != null && (
            <button
              type="button"
              className="mini"
              onClick={() => setShowParams((v) => !v)}
            >
              {showParams ? "Hide JSON" : "Parameters"}
            </button>
          )}
          <button
            type="button"
            className="mini"
            onClick={() => {
              setEditing((v) => !v);
              setAddingAccount(false);
            }}
          >
            {editing ? "Close" : "Edit"}
          </button>
          <button
            type="button"
            className={`mini${addingAccount ? "" : " is-accent"}`}
            onClick={() => {
              setAddingAccount((v) => !v);
              setEditing(false);
            }}
          >
            {addingAccount ? "Close" : "+ Account"}
          </button>
        </div>
      </div>

      <p className="muted mono admin-row-meta">{providerEndpoint(provider)}</p>

      {showParams && params != null && (
        <pre className="json">{prettyJson(params)}</pre>
      )}

      {editing && (
        <ProviderEditForm
          key={`${provider.id}-${provider.updatedAt || ""}`}
          provider={provider}
          busy={busy}
          onSave={onSaveProvider}
          onCancel={() => setEditing(false)}
        />
      )}

      {addingAccount && (
        <AccountForm
          busy={busy}
          onCreate={onAddAccount}
          onCancel={() => setAddingAccount(false)}
        />
      )}

      <div className="admin-subsection">
        <div className="section-head">
          <h4>Accounts</h4>
          {providerAccountList.length === 0 && !addingAccount && (
            <button
              type="button"
              className="mini"
              onClick={() => setAddingAccount(true)}
            >
              Add first account
            </button>
          )}
        </div>
        {providerAccountList.length === 0 ? (
          <p className="muted">No pooled accounts configured for this provider.</p>
        ) : (
          <ul className="admin-sublist">
            {providerAccountList.map((account) => (
              <AccountRow
                key={account.id}
                account={account}
                busy={busy}
                onUpdate={(payload) => onUpdateAccount(account.id, payload)}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function InstanceEditForm({ instance, busy, onSave, onCancel }) {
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
    const ok = await onSave({ overrides: jsonText(parameterOverrides) });
    if (ok) onCancel?.();
  }

  return (
    <div className="admin-inline-editor">
      <div className="admin-panel-head">
        <h4>Edit parameter overrides</h4>
      </div>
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
          <button type="button" className="ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy}>
            Save overrides
          </button>
        </div>
      </form>
    </div>
  );
}

function InstanceRow({ instance, detail, busy, onSave }) {
  const [editing, setEditing] = useState(false);
  const isActive = activeFlag(instance);
  const overrides = instanceOverrides(instance);

  return (
    <li className="admin-list-item">
      <div className="admin-row-head">
        <div className="admin-row-title">
          <strong>{instance.name}</strong>
          <span className="muted"> · {detail}</span>
        </div>
        <div className="admin-row-actions">
          <StatusIndicator active={isActive} />
          <button
            type="button"
            className="mini"
            onClick={() => setEditing((v) => !v)}
          >
            {editing ? "Close" : "Overrides"}
          </button>
          <button
            type="button"
            className="mini"
            disabled={busy}
            onClick={() => void onSave({ active: !isActive })}
          >
            {isActive ? "Disable" : "Enable"}
          </button>
        </div>
      </div>
      {overrides != null && (
        <p className="muted mono admin-row-meta">
          overrides: {compactJson(overrides)}
        </p>
      )}
      {editing && (
        <InstanceEditForm
          instance={instance}
          busy={busy}
          onSave={onSave}
          onCancel={() => setEditing(false)}
        />
      )}
    </li>
  );
}

function SkillForm({ busy, onCreate, onCancel }) {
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
    <SectionCreatePanel
      title="Register skill"
      disabled={busy}
      submitLabel="Add skill"
      onSubmit={submit}
      onCancel={onCancel}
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
    </SectionCreatePanel>
  );
}

function SkillEditForm({ skill, busy, onSave, onCancel }) {
  const [description, setDescription] = useState(skill.description || "");
  const [category, setCategory] = useState(skill.category || "");
  const [subCategory, setSubCategory] = useState(skill.subCategory || "");
  const [content, setContent] = useState(skill.content || "");
  const [formError, setFormError] = useState("");

  async function submit() {
    setFormError("");
    const ok = await onSave({
      description: description.trim() || null,
      category: category.trim() || null,
      subCategory: subCategory.trim() || null,
      content: content.trim() || null,
    });
    if (ok) onCancel?.();
  }

  return (
    <div className="admin-inline-editor">
      <div className="admin-panel-head">
        <h4>Edit skill</h4>
      </div>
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
          <button type="button" className="ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy}>
            Save skill
          </button>
        </div>
      </form>
    </div>
  );
}

function SkillRow({ skill, busy, onSave }) {
  const [editing, setEditing] = useState(false);
  const [showContent, setShowContent] = useState(false);
  const [fullContent, setFullContent] = useState(false);
  const isActive = activeFlag(skill);
  const catLabel =
    [skill.category, skill.subCategory].filter(Boolean).join(" / ") ||
    "uncategorized";

  return (
    <li className="admin-list-item">
      <div className="admin-row-head">
        <div className="admin-row-title">
          <strong>{skill.name}</strong>
          <span className="muted"> · {catLabel}</span>
        </div>
        <div className="admin-row-actions">
          <StatusIndicator active={isActive} />
          {skill.content && (
            <button
              type="button"
              className="mini"
              onClick={() => setShowContent((v) => !v)}
            >
              {showContent ? "Hide content" : "Content"}
            </button>
          )}
          <button
            type="button"
            className="mini"
            onClick={() => setEditing((v) => !v)}
          >
            {editing ? "Close" : "Edit"}
          </button>
          {skill.content && (
            <button
              type="button"
              className="mini"
              onClick={() => setFullContent(true)}
            >
              Fullscreen
            </button>
          )}
          <button
            type="button"
            className="mini"
            disabled={busy}
            onClick={() => void onSave({ active: !isActive })}
          >
            {isActive ? "Disable" : "Enable"}
          </button>
        </div>
      </div>
      {skill.description && (
        <p className="muted admin-row-desc">{skill.description}</p>
      )}
      {showContent && skill.content && (
        <pre className="json prompt">{skill.content}</pre>
      )}
      {editing && (
        <SkillEditForm
          key={`${skill.id}-${skill.updatedAt || ""}`}
          skill={skill}
          busy={busy}
          onSave={onSave}
          onCancel={() => setEditing(false)}
        />
      )}
      {fullContent && skill.content && (
        <FullscreenViewer
          title={`Skill — Content: ${skill.name}`}
          text={skill.content}
          onClose={() => setFullContent(false)}
          onSave={(next) => onSave({ content: next })}
        />
      )}
    </li>
  );
}

function ModelForm({ busy, onCreate, onCancel }) {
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
    <SectionCreatePanel
      title="Register model"
      disabled={busy}
      submitLabel="Add model"
      onSubmit={submit}
      onCancel={onCancel}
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
    </SectionCreatePanel>
  );
}

function InstanceForm({ busy, accounts, models, onCreate, onCancel }) {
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
    <SectionCreatePanel
      title="Create LLM instance"
      disabled={busy || !ready}
      submitLabel="Add instance"
      onSubmit={submit}
      onCancel={onCancel}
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
    </SectionCreatePanel>
  );
}

export default function AgentsPage({
  apiBase,
  health,
  sidebarCollapsed = false,
}) {
  const [initialSaved] = useState(() => loadSavedAgentsSelection(apiBase));
  const [section, setSection] = useState(() =>
    initialSaved?.section &&
    SECTIONS.some((item) => item.id === initialSaved.section)
      ? initialSaved.section
      : "agents",
  );
  const [providers, setProviders] = useState([]);
  const [models, setModels] = useState([]);
  const [instances, setInstances] = useState([]);
  const [agents, setAgents] = useState([]);
  const [skills, setSkills] = useState([]);
  const [tools, setTools] = useState([]);
  const [status, setStatus] = useState("loading");
  const [sectionErrors, setSectionErrors] = useState({});
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const [selectedAgentId, setSelectedAgentId] = useState(
    () => initialSaved?.agentId ?? null,
  );
  const [historyAgentId, setHistoryAgentId] = useState(null);
  const [agentQuery, setAgentQuery] = useState(
    () => initialSaved?.filters.agentQuery ?? "",
  );
  const [agentStatusFilter, setAgentStatusFilter] = useState(
    () => initialSaved?.filters.agentStatusFilter ?? "all",
  );

  const [skillQuery, setSkillQuery] = useState(
    () => initialSaved?.filters.skillQuery ?? "",
  );
  const [skillStatusFilter, setSkillStatusFilter] = useState(
    () => initialSaved?.filters.skillStatusFilter ?? "all",
  );
  const [creatingSkill, setCreatingSkill] = useState(false);

  const [providerQuery, setProviderQuery] = useState(
    () => initialSaved?.filters.providerQuery ?? "",
  );
  const [creatingProvider, setCreatingProvider] = useState(false);

  const [modelQuery, setModelQuery] = useState(
    () => initialSaved?.filters.modelQuery ?? "",
  );
  const [creatingModel, setCreatingModel] = useState(false);

  const [instanceQuery, setInstanceQuery] = useState(
    () => initialSaved?.filters.instanceQuery ?? "",
  );
  const [instanceStatusFilter, setInstanceStatusFilter] = useState(
    () => initialSaved?.filters.instanceStatusFilter ?? "all",
  );
  const [creatingInstance, setCreatingInstance] = useState(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        AGENTS_SELECTION_KEY,
        JSON.stringify({
          base: (apiBase || "").trim().replace(/\/$/, ""),
          section,
          agentId: selectedAgentId,
          filters: {
            agentQuery,
            agentStatusFilter,
            skillQuery,
            skillStatusFilter,
            providerQuery,
            modelQuery,
            instanceQuery,
            instanceStatusFilter,
          },
        }),
      );
    } catch {
      // Private mode: keep it for this mount only.
    }
  }, [
    apiBase,
    section,
    selectedAgentId,
    agentQuery,
    agentStatusFilter,
    skillQuery,
    skillStatusFilter,
    providerQuery,
    modelQuery,
    instanceQuery,
    instanceStatusFilter,
  ]);

  const loadRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++loadRef.current;
    const results = await Promise.allSettled([
      listLlmProviders(apiBase),
      listLlmModels(apiBase),
      listLlmInstances(apiBase),
      listManagedAgents(apiBase),
      listSkills(apiBase),
      listTools(apiBase),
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
    const [
      providerResult,
      modelResult,
      instanceResult,
      agentResult,
      skillResult,
      toolResult,
    ] = results;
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
    if (toolResult.status === "fulfilled") {
      setTools(asArray(toolResult.value));
    } else {
      errors.tools = errorText(toolResult.reason);
    }
    setSectionErrors(errors);
    setStatus("ready");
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
    return [
      instance.name || `Instance #${instance.id}`,
      instanceDetail(instance),
    ]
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

  const sectionInfo =
    SECTIONS.find((item) => item.id === section) || SECTIONS[0];
  const selectedAgent =
    agents.find((agent) => agent.id === selectedAgentId) || null;

  function renderAgents() {
    if (sectionErrors.agents) {
      return <p className="error">{sectionErrors.agents}</p>;
    }
    if (agents.length === 0) {
      return (
        <div className="admin-empty-card">
          <h3>No agents registered</h3>
          <p className="muted">
            Agents live in the agents registry, each mapping a name to an
            orchestrator bean validated at startup.
          </p>
        </div>
      );
    }

    const q = agentQuery.trim().toLowerCase();
    const filteredAgents = agents.filter((agent) => {
      const active = activeFlag(agent);
      if (agentStatusFilter === "active" && !active) return false;
      if (agentStatusFilter === "inactive" && active) return false;
      if (!q) return true;
      return (
        agentName(agent).toLowerCase().includes(q) ||
        (agent.className || "").toLowerCase().includes(q) ||
        (agent.description || "").toLowerCase().includes(q)
      );
    });

    return (
      <div className="admin-split">
        <div className="agent-picker">
          <div className="admin-search-wrap">
            <input
              type="search"
              className="admin-search-input"
              value={agentQuery}
              onChange={(e) => setAgentQuery(e.target.value)}
              placeholder="Search agents…"
              aria-label="Search agents"
              spellCheck={false}
            />
          </div>
          <div className="admin-filter-row">
            <div className="admin-segmented" role="group" aria-label="Agent status">
              {[
                { id: "all", label: "All" },
                { id: "active", label: "Active" },
                { id: "inactive", label: "Inactive" },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={agentStatusFilter === opt.id ? "is-active" : ""}
                  onClick={() => setAgentStatusFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <span className="muted tabular">
              {filteredAgents.length}/{agents.length}
            </span>
          </div>

          {filteredAgents.length === 0 ? (
            <p className="muted">No agents match your current filter.</p>
          ) : (
            <ul className="agent-list" role="listbox" aria-label="Discovered agents">
              {filteredAgents.map((agent) => {
                const isSelected = agent.id === selectedAgentId;
                const isActive = activeFlag(agent);
                const mapCount = agentMappings(agent).length;
                const skillCount = agentSkills(agent).length;
                return (
                  <li key={agent.id}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={`agent-card ${isSelected ? "is-active" : ""}`}
                      onClick={() => setSelectedAgentId(agent.id)}
                    >
                      <div className="agent-card-top">
                        <strong className="agent-card-name">
                          {agentName(agent)}
                        </strong>
                        <span
                          className={`dot ${isActive ? "dot-ok" : "dot-down"}`}
                          title={isActive ? "Active" : "Inactive"}
                          aria-label={isActive ? "Active" : "Inactive"}
                        />
                      </div>
                      <span className="agent-card-meta mono">
                        {shortClassName(agent.className)}
                      </span>
                      <span className="agent-card-counts tabular muted">
                        {mapCount} {mapCount === 1 ? "LLM" : "LLMs"} ·{" "}
                        {skillCount} {skillCount === 1 ? "skill" : "skills"} ·{" "}
                        {toolCountLabel(agent)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {selectedAgent ? (
          <AgentEditor
            key={selectedAgent.id}
            agent={selectedAgent}
            instances={instances}
            instanceLabel={instanceLabel}
            skills={skills}
            tools={tools}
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
            onSaveTools={(agent, payload) =>
              runMutation(
                () => replaceAgentTools(apiBase, agent.id, payload),
                "Tools saved.",
              )
            }
            onShowHistory={() => setHistoryAgentId(selectedAgent.id)}
          />
        ) : (
          <div className="admin-empty-card">
            <p className="muted">Select an agent from the directory to edit it.</p>
          </div>
        )}
      </div>
    );
  }

  function renderProviders() {
    if (sectionErrors.providers) {
      return <p className="error">{sectionErrors.providers}</p>;
    }
    const q = providerQuery.trim().toLowerCase();
    const filtered = providers.filter((provider) => {
      if (!q) return true;
      return (
        (provider.name || "").toLowerCase().includes(q) ||
        providerEndpoint(provider).toLowerCase().includes(q) ||
        (provider.implementationType || "").toLowerCase().includes(q)
      );
    });

    return (
      <div className="admin-stack">
        <div className="admin-toolbar">
          <div className="admin-toolbar-left">
            <input
              type="search"
              className="admin-search-input"
              value={providerQuery}
              onChange={(e) => setProviderQuery(e.target.value)}
              placeholder="Filter providers or endpoints…"
              aria-label="Filter providers"
              spellCheck={false}
            />
          </div>
          <div className="admin-toolbar-right">
            <span className="muted tabular">
              {filtered.length} of {providers.length} providers ·{" "}
              {accounts.length} accounts
            </span>
            <button
              type="button"
              className={creatingProvider ? "ghost" : "primary"}
              onClick={() => setCreatingProvider((v) => !v)}
            >
              {creatingProvider ? "Close" : "+ New provider"}
            </button>
          </div>
        </div>

        {creatingProvider && (
          <ProviderForm
            busy={busy}
            onCreate={async (payload) => {
              const ok = await runMutation(
                () => createLlmProvider(apiBase, payload),
                "Provider registered.",
              );
              if (ok) setCreatingProvider(false);
              return ok;
            }}
            onCancel={() => setCreatingProvider(false)}
          />
        )}

        {providers.length === 0 && !creatingProvider && (
          <div className="admin-empty-card">
            <h3>No providers registered yet</h3>
            <p className="muted">
              Register an LLM provider endpoint and attach pooled API keys to
              begin creating instances.
            </p>
            <button
              type="button"
              className="primary"
              onClick={() => setCreatingProvider(true)}
            >
              Register first provider
            </button>
          </div>
        )}

        {providers.length > 0 && filtered.length === 0 && (
          <p className="muted">No providers match "{providerQuery}".</p>
        )}

        {filtered.map((provider) => (
          <ProviderCard
            key={provider.id}
            provider={provider}
            busy={busy}
            onSaveProvider={(payload) =>
              runMutation(
                () => updateLlmProvider(apiBase, provider.id, payload),
                "Provider updated.",
              )
            }
            onAddAccount={(payload) =>
              runMutation(
                () => createLlmAccount(apiBase, provider.id, payload),
                "Account added.",
              )
            }
            onUpdateAccount={(accountId, payload) =>
              runMutation(
                () => updateLlmAccount(apiBase, accountId, payload),
                "Account updated.",
              )
            }
          />
        ))}
      </div>
    );
  }

  function renderModels() {
    if (sectionErrors.models) {
      return <p className="error">{sectionErrors.models}</p>;
    }
    const q = modelQuery.trim().toLowerCase();
    const filtered = models.filter((model) => {
      if (!q) return true;
      return (
        (model.name ?? model.modelName ?? "").toLowerCase().includes(q) ||
        String(model.version || "").toLowerCase().includes(q)
      );
    });

    return (
      <div className="admin-stack">
        <div className="admin-toolbar">
          <div className="admin-toolbar-left">
            <input
              type="search"
              className="admin-search-input"
              value={modelQuery}
              onChange={(e) => setModelQuery(e.target.value)}
              placeholder="Filter models by name or version…"
              aria-label="Filter models"
              spellCheck={false}
            />
          </div>
          <div className="admin-toolbar-right">
            <span className="muted tabular">
              {filtered.length} of {models.length} models
            </span>
            <button
              type="button"
              className={creatingModel ? "ghost" : "primary"}
              onClick={() => setCreatingModel((v) => !v)}
            >
              {creatingModel ? "Close" : "+ New model"}
            </button>
          </div>
        </div>

        {creatingModel && (
          <ModelForm
            busy={busy}
            onCreate={async (payload) => {
              const ok = await runMutation(
                () => createLlmModel(apiBase, payload),
                "Model registered.",
              );
              if (ok) setCreatingModel(false);
              return ok;
            }}
            onCancel={() => setCreatingModel(false)}
          />
        )}

        {models.length === 0 && !creatingModel && (
          <div className="admin-empty-card">
            <h3>No models registered yet</h3>
            <p className="muted">
              Add model identifiers and context window sizes for use in LLM
              instances.
            </p>
            <button
              type="button"
              className="primary"
              onClick={() => setCreatingModel(true)}
            >
              Register first model
            </button>
          </div>
        )}

        {models.length > 0 && filtered.length === 0 && (
          <p className="muted">No models match "{modelQuery}".</p>
        )}

        {filtered.length > 0 && (
          <section className="admin-card admin-table-card">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Version</th>
                  <th className="num">Context</th>
                  <th>Defaults</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((model) => (
                  <tr key={model.id}>
                    <td>
                      <strong>{model.name ?? model.modelName}</strong>
                    </td>
                    <td className="mono">{model.version}</td>
                    <td className="num tabular">
                      {model.contextSize != null
                        ? model.contextSize.toLocaleString()
                        : "—"}
                    </td>
                    <td>
                      {modelDefaults(model) != null ? (
                        <code>{compactJson(modelDefaults(model))}</code>
                      ) : (
                        <span className="muted">—</span>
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
    const q = instanceQuery.trim().toLowerCase();
    const filtered = instances.filter((instance) => {
      const active = activeFlag(instance);
      if (instanceStatusFilter === "active" && !active) return false;
      if (instanceStatusFilter === "inactive" && active) return false;
      if (!q) return true;
      return (
        (instance.name || "").toLowerCase().includes(q) ||
        instanceDetail(instance).toLowerCase().includes(q)
      );
    });

    return (
      <div className="admin-stack">
        <div className="admin-toolbar">
          <div className="admin-toolbar-left">
            <input
              type="search"
              className="admin-search-input"
              value={instanceQuery}
              onChange={(e) => setInstanceQuery(e.target.value)}
              placeholder="Filter instances, providers, or models…"
              aria-label="Filter LLM instances"
              spellCheck={false}
            />
            <div className="admin-segmented" role="group" aria-label="Instance status">
              {[
                { id: "all", label: "All" },
                { id: "active", label: "Active" },
                { id: "inactive", label: "Inactive" },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={instanceStatusFilter === opt.id ? "is-active" : ""}
                  onClick={() => setInstanceStatusFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <div className="admin-toolbar-right">
            <span className="muted tabular">
              {filtered.length} of {instances.length} instances
            </span>
            <button
              type="button"
              className={creatingInstance ? "ghost" : "primary"}
              onClick={() => setCreatingInstance((v) => !v)}
            >
              {creatingInstance ? "Close" : "+ New instance"}
            </button>
          </div>
        </div>

        {creatingInstance && (
          <InstanceForm
            busy={busy}
            accounts={accounts}
            models={models}
            onCreate={async (payload) => {
              const ok = await runMutation(
                () => createLlmInstance(apiBase, payload),
                "Instance created.",
              );
              if (ok) setCreatingInstance(false);
              return ok;
            }}
            onCancel={() => setCreatingInstance(false)}
          />
        )}

        {instances.length === 0 && !creatingInstance && (
          <div className="admin-empty-card">
            <h3>No LLM instances configured yet</h3>
            <p className="muted">
              Bind a provider account and a model into an executable instance
              that agents can reference in their priority chain.
            </p>
            <button
              type="button"
              className="primary"
              onClick={() => setCreatingInstance(true)}
            >
              Create first instance
            </button>
          </div>
        )}

        {instances.length > 0 && filtered.length === 0 && (
          <p className="muted">No instances match your current filter.</p>
        )}

        {filtered.length > 0 && (
          <section className="admin-card admin-list-card">
            <ul className="admin-list">
              {filtered.map((instance) => (
                <InstanceRow
                  key={instance.id}
                  instance={instance}
                  detail={instanceDetail(instance)}
                  busy={busy}
                  onSave={(payload) =>
                    runMutation(
                      () => updateLlmInstance(apiBase, instance.id, payload),
                      "Instance updated.",
                    )
                  }
                />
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
    const q = skillQuery.trim().toLowerCase();
    const filtered = skills.filter((skill) => {
      const active = activeFlag(skill);
      if (skillStatusFilter === "active" && !active) return false;
      if (skillStatusFilter === "inactive" && active) return false;
      if (!q) return true;
      return (
        (skill.name || "").toLowerCase().includes(q) ||
        (skill.category || "").toLowerCase().includes(q) ||
        (skill.subCategory || "").toLowerCase().includes(q) ||
        (skill.description || "").toLowerCase().includes(q)
      );
    });

    return (
      <div className="admin-stack">
        <div className="admin-toolbar">
          <div className="admin-toolbar-left">
            <input
              type="search"
              className="admin-search-input"
              value={skillQuery}
              onChange={(e) => setSkillQuery(e.target.value)}
              placeholder="Filter skills by name or category…"
              aria-label="Filter skills"
              spellCheck={false}
            />
            <div className="admin-segmented" role="group" aria-label="Skill status">
              {[
                { id: "all", label: "All" },
                { id: "active", label: "Active" },
                { id: "inactive", label: "Inactive" },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={skillStatusFilter === opt.id ? "is-active" : ""}
                  onClick={() => setSkillStatusFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <div className="admin-toolbar-right">
            <span className="muted tabular">
              {filtered.length} of {skills.length} skills
            </span>
            <button
              type="button"
              className={creatingSkill ? "ghost" : "primary"}
              onClick={() => setCreatingSkill((v) => !v)}
            >
              {creatingSkill ? "Close" : "+ New skill"}
            </button>
          </div>
        </div>

        {creatingSkill && (
          <SkillForm
            busy={busy}
            onCreate={async (payload) => {
              const ok = await runMutation(
                () => createSkill(apiBase, payload),
                "Skill registered.",
              );
              if (ok) setCreatingSkill(false);
              return ok;
            }}
            onCancel={() => setCreatingSkill(false)}
          />
        )}

        {skills.length === 0 && !creatingSkill && (
          <div className="admin-empty-card">
            <h3>No skills registered yet</h3>
            <p className="muted">
              Create reusable skill packs with category metadata and prompt
              instructions to attach across agents.
            </p>
            <button
              type="button"
              className="primary"
              onClick={() => setCreatingSkill(true)}
            >
              Register first skill
            </button>
          </div>
        )}

        {skills.length > 0 && filtered.length === 0 && (
          <p className="muted">No skills match your current filter.</p>
        )}

        {filtered.length > 0 && (
          <section className="admin-card admin-list-card">
            <ul className="admin-list">
              {filtered.map((skill) => (
                <SkillRow
                  key={skill.id}
                  skill={skill}
                  busy={busy}
                  onSave={(payload) =>
                    runMutation(
                      () => updateSkill(apiBase, skill.id, payload),
                      "Skill updated.",
                    )
                  }
                />
              ))}
            </ul>
          </section>
        )}
      </div>
    );
  }

  return (
    <div
      className={`admin-shell ${sidebarCollapsed ? "is-sidebar-collapsed" : ""}`}
    >
      <aside className="admin-sidebar" aria-label="Agent management sections">
        <h2>Setup &amp; Admin</h2>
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
              <span className="admin-nav-label">
                <span className="admin-nav-step tabular">{item.step}.</span>
                <span>{item.label}</span>
              </span>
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
          className="mini sidebar-refresh-btn"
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
        {historyAgentId != null &&
          (() => {
            const agent = agents.find((item) => item.id === historyAgentId);
            if (!agent) return null;
            const withAgentId = (rows) =>
              (Array.isArray(rows) ? rows : []).map((row) => ({ ...row, agentId: agent.id }));
            return (
              <AuditHistoryDrawer
                apiBase={apiBase}
                title={`History: ${agentName(agent)}`}
                subtitle={`Agent ${agent.id} · prompts, mappings, skill links, and tool links`}
                groups={[
                  { key: "agent", table: "agents", rowId: String(agent.id), label: "Agent", current: agent },
                  {
                    key: "mappings",
                    table: "agent_llm_mappings",
                    rowId: String(agent.id),
                    label: "LLM mappings",
                    current: withAgentId(agentMappings(agent)),
                  },
                  {
                    key: "skills",
                    table: "agent_skills",
                    rowId: String(agent.id),
                    label: "Skill links",
                    current: withAgentId(agentSkills(agent)),
                  },
                  {
                    key: "tools",
                    table: "agent_tools",
                    rowId: String(agent.id),
                    label: "Tool links",
                    current: agentTools(agent).map((toolName) => ({
                      toolName,
                      agentId: agent.id,
                    })),
                  },
                ]}
                onClose={() => setHistoryAgentId(null)}
              />
            );
          })()}
      </div>
    </div>
  );
}
