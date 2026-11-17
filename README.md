# Zenith Chat Client

Simple React chat app for the Zenith API in `../zenith`.

## API

Defaults to `http://localhost:8081` (run the backend with `--serve --port 8081`):

- `GET /api/health` — connection indicator, no model call.
- `POST /api/chat` — body `{ message, projectId?, sessionId?, conversationId?,
  provider?, model?, ... }`, reply `{ reply, actions, provider, model,
  projectId, sessionId, projectName, sessionName }`.
- `POST /api/chat/stream` — same body, `text/event-stream` response. Sends
  `status`, `planned`, and `running` events while the turn works, then a
  final `result` (same payload as `/api/chat`) or `error` event, with
  heartbeat comments during long model calls.
- `GET /api/sessions/{id}/turns?limit=200` — stored conversation history,
  oldest turn first. Each turn carries the user `message`, assistant `reply`,
  delegation `actions`, `provider`, `model`, and `createdAt`.
- `GET`/`POST /api/projects`, `GET`/`PATCH /api/projects/{id}`,
  `GET`/`POST /api/projects/{id}/sessions`, `GET`/`PATCH /api/sessions/{id}` —
  project/session library with rename support.
- `/api/v1/llm-admin/...` — LLM agent management API from
  `../zenith/docs/llm_agent_management_system_design.md`:
  `GET`/`POST /providers`, `PUT /providers/{id}`,
  `POST /providers/{id}/accounts`, `PATCH /accounts/{id}`,
  `GET`/`POST /models`, `GET`/`POST /instances`, `PATCH /instances/{id}`,
  `GET /agents`, `PATCH /agents/{id}`, and
  `PUT /agents/{id}/mappings` (atomic priority-chain replacement).

Chats use the streaming endpoint so the bubble shows routing and progress
instead of a silent wait, and the composer offers **Stop** to abort a turn.
Against a backend without `/api/chat/stream` the client falls back to
`POST /api/chat` automatically.

The sidebar lists projects and their sessions (most recent first). New
projects, sessions, and renames use the library endpoints; chatting in a
project without a session starts one on the first send. Selecting a session
reloads its turns from the server, so history survives page reloads; the
in-memory transcript renders instantly while that request runs and remains
as a fallback when the history endpoint is unavailable. The header shows the
current project/session names, refreshed from every reply (the agent
auto-names new conversations). Against a backend without the library API the
sidebar hides itself and the app works as a single chat as before.

## Pages

The top navigation switches between two pages without losing the chat:

- **Chat** — the project/session chat described above.
- **Agents** — LLM agent management. It reads the whole admin graph
  (providers with their accounts, models, instances, and agents with their
  priority mappings) and lets operators:
  - edit an agent's system prompt and active flag;
  - add, remove, reorder, tag, override the system prompt, and
    enable/disable priority LLM mappings (saved atomically, priorities follow
    row order);
  - register providers and their accounts, editing endpoints, rotating
    credentials, and disabling accounts;
  - register models, and create LLM instances, edit their parameter
    overrides, or toggle availability.

Credentials are write-only in the UI: the page never displays stored
secrets. Changes are meant to be hot-reloaded by the backend, so no restart
is needed after saving. The backend API base is configured on the Chat page
and shared with the Agents page. Against a backend without
`/api/v1/llm-admin` the page shows an unavailable notice with a retry button;
the chat keeps working.

## Run

```sh
npm install
npm run dev
```

Open the printed local URL in a browser. To point at another backend, set
`VITE_API_BASE` (see `.env.example`).

## Build

```sh
npm run build
```
