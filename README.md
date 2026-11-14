# Zenith Chat Client

Simple React chat app for the Zenith API in `../zenith`.

## API

Defaults to `http://localhost:8081` (run the backend with `--serve --port 8081`):

- `GET /api/health` — connection indicator, no model call.
- `POST /api/chat` — body `{ message, conversationId?, provider?, model? }`,
  reply `{ reply, actions, provider, model }`.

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
