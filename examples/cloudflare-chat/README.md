# pi-durable chat on Cloudflare, with alchemy and pi-alchemy

The [`pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare)
chat example, ported to this repository's seam:

- **alchemy** declares and deploys the whole app in `alchemy.run.ts`. There is
  no `wrangler.jsonc` in the deploy path.
- **pi-alchemy** hosts the agent: a `Cloudflare.Website.Vite` site declares the
  SQLite-backed `Session` Durable Object class and binds it in `env`,
  `Cloudflare.InferEnv` types the Worker's `env`, and the shared `agentObject`
  core opens the host through `CloudflareAgentSession`, acquires the
  `Agent.define("Chat", ...)` definition, arms the conversation's single alarm,
  serves the published `AgentApi` over HTTP, and serves live reads over a
  hibernating WebSocket accepted with `cloudflareAgentSockets(ctx)`. The same
  Session passes `agentTelemetry` to the definition, so the durable run joins
  the request's OTLP trace.
- **Effect** runs the HTTP surface (`effect/http-api`) and the client's async
  fetch (`effect/reactivity` + `@effect/atom-react`).

What you can try is unchanged from upstream: shared sessions, parallel
conversations, forks, reconnects, scheduled follow-ups, a history-search
subagent, and the Activity panel.

## Run it locally

You need Node.js 24.18 or newer, pnpm 11, and an OpenAI API key.

```sh
pnpm install
cp .env.example .env
```

Put the key in `.env`:

```dotenv
OPENAI_API_KEY=your-key
```

Then:

```sh
pnpm dev
```

Open the URL alchemy prints, create a session, and send a message. Open the
session URL in another browser to try the multiplayer flow.

`pnpm dev` first builds this repository's `lib/`, because `alchemy.run.ts`
imports the workspace package through its published export map.

## Where to look

- [`alchemy.run.ts`](./alchemy.run.ts) — the stack. A
  `Cloudflare.Website.Vite` site owns the build, the `SESSIONS` namespace
  binding to the app-owned `Session` class, and the OpenAI secret; alchemy
  declares the class with SQLite storage in the Worker's `exports` map, and
  `Models.validate` runs while the stack plans. [`src/env.ts`](./src/env.ts)
  derives `AgentEnv` from it with `Cloudflare.InferEnv`, so `env.SESSIONS` is a
  `DurableObjectNamespace<Session>` and the app never casts. The class is the
  app's own because this example also runs it directly in Workerd;
  `CloudflareAgent` is the declaration to reach for when it need not.
- [`src/session.ts`](./src/session.ts) — the `Session` Durable Object, built on
  the shared `agentObject` core. The core opens the Harness through
  `CloudflareAgentSession`, serves the published `AgentApi` at
  `/api/sessions/:id/api/agent` (rewritten to `/api/agent` inside the object),
  and serves live reads on a hibernating WebSocket at
  `/api/sessions/:id/api/agent/live` (rewritten to `/api/agent/live`) through
  `cloudflareAgentSockets(this.ctx)`. The live socket is accepted with
  `ctx.acceptWebSocket`, keeps only a small schema-versioned attachment, and is
  rebuilt from that attachment when the object wakes. `ChatApi` declares a
  `Session` middleware (`src/auth.ts`) that checks the demo's display name
  before any handler runs: writes and page reads send it in `x-chat-user`, and
  the live handshake carries it in a display-name cookie because a browser
  cannot set a header on a WebSocket. Presence uses the same object socket API:
  the core hands every socket to `socketHandlers`, and `PresenceHub` claims only
  the sockets it accepted. `src/session.ts` builds one OTLP tracer and passes it
  to both the Api and live handlers and to `agentTelemetry`, so the Harness's
  durable spans join the request trace. No hand-written command protocol sits
  between the browser and the agent.
- [`src/api.ts`](./src/api.ts) — the `HttpApi` declaration shared by the Worker
  and the React client for `POST /api/sessions`.
- [`src/worker.ts`](./src/worker.ts) — the Worker entry: `HttpApiBuilder` for
  `POST /api/sessions`, then the presence upgrade and the AgentApi/live routes
  forwarded to the `Session` object without buffering. The object rewrites the
  session-scoped path to its own declared route before serving it.
- [`src/chat.ts`](./src/chat.ts) — the app-owned agent composition: models,
  registry, tools, tasks, and the default conversation settings. The deployed
  Session builds its models from the secret alchemy provisioned.
- [`src/client/session-creation.ts`](./src/client/session-creation.ts) — the
  typed `AtomHttpApi` client. `createSession` is an atom mutation; the landing
  page renders its `AsyncResult` with `useAtom` instead of a hand-written
  loading flag.
- [`src/client/`](./src/client/) — the React client. `chat.ts` builds one
  `makeAgentChat` client per session (`makeChat`): writes, `agentInfo`, and the
  transcript's history pages stay on the HTTP `AgentApi`, while
  `conversations`, `activity`, and `conversation(id).view` ride the hibernating
  socket through `agentWebSocketClient` as the client's `liveClient`, with
  `retryTransientErrors: true` so a dropped socket redials. The live client and
  the HTTP runtime share `browserAtomRuntimeFactory` and the `x-chat-user`
  header for HTTP calls. `use-chat.ts` wraps those atoms in focused hooks:
  `useSessionUi` chooses the active conversation and reads the activity graph,
  `useActiveConversation` folds each live view into a per-conversation
  `ConversationTranscript` for paging, and `useChatWrites` renders the
  `Submit`/`CreateConversation`/`ForkConversation` results and their typed
  failures. `presence.ts` owns the ephemeral typing socket, and
  `session-state.ts` is only the view-to-render conversion
  (`conversationSnapshot`), with no client state of its own. There is no
  `usePiSession` or second `ManagedRuntime`.
- [`src/client/identity.ts`](./src/client/identity.ts) and
  [`src/auth.ts`](./src/auth.ts) — the display-name demo, not real
  authentication. The browser stores the display name and mirrors it into the
  `pi-durable-user` cookie so a WebSocket handshake can carry it; the
  `ChatApi` middleware accepts `x-chat-user` first and falls back to that
  cookie, and `authorizeUpgrade` refuses an anonymous live upgrade.
- [`src/routes.ts`](./src/routes.ts) — the session, AgentApi, live-read, and
  presence path builders and the matching routes shared by the Worker, the
  Session object, and the browser.

## Telemetry

The browser runs one OTLP tracer (`src/client/telemetry.ts`): every
`makeAgentChat` runtime and the transcript's history-page atom use
`browserAtomRuntimeFactory`, so a click and its `Submit` RPC carry one trace
id. There is no hand-run client effect or second `ManagedRuntime`. Spans export
as OTLP/JSON to the app's own origin, `POST /api/telemetry/v1/traces`, and
`src/worker.ts` relays each batch to the deployment's telemetry with the
deployment's credentials — no ingest token ever reaches the browser.

The trace continues on the server. `effect/rpc` sends the browser's trace id and
span id with each request; the Session's RPC server makes its handler span a
child of that span, and `src/session.ts` builds the `agentTracing(this.env)`
tracer once and passes it to both the Api and live handlers and
`agentTelemetry`, so every server and durable span is exported to the same
destination. A click, the `Submit` (or read) it causes, and the durable work it
starts therefore meet in the collector as one trace.

That is not only the RPC carriage: the agent's durable run, phase, and tool
spans come from pi-durable's `HarnessOptions.telemetry`. `src/session.ts`
builds one OTLP tracer from the same destination and passes
`agentTelemetry({ tracer, serviceName: "pi-durable-chat-agent" })` to
`Agent.define`, so a browser click, the `Submit` handler, and the durable
phase/tool spans meet in the collector as one trace. The tracer instance is
shared with the Api and live handlers, not built twice.

The demo ships no destination on purpose: with none configured the Session's
server tracer is absent (a no-op) and the relay accepts each batch and drops
it, so the app works without a collector. Turn both on by binding
`ALCHEMY_OTEL_EXPORTERS` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or
`OTEL_EXPORTER_OTLP_ENDPOINT`, with `OTEL_EXPORTER_OTLP_TRACES_HEADERS` or
`OTEL_EXPORTER_OTLP_HEADERS`) on the deployed Worker; a Durable Object sees the
Worker's bindings, so the relay and the Session's tracer read the same
destination. The site's `env` in `alchemy.run.ts` binds the app's own keys; add
the telemetry destination there (it reaches the Session, because a Durable
Object sees the Worker's bindings). The relay itself
accepts only `POST /api/telemetry/v1/traces` (405 otherwise, 404 for another
signal, 413 over 1 MiB) and is a public endpoint: this demo has no session
cookie to gate it with, so add authentication and rate limiting before exposing
a deployment.

## Commands

```sh
pnpm dev        # local development through alchemy
pnpm test       # the full suite in real Workerd
pnpm check      # format, types, and tests
pnpm deploy     # deploy the stack with alchemy
pnpm destroy    # tear the stack down
```

The repository root ships the `pi-alchemy` agent skill under `skills/`. Its own
`prepare` runs `skills-npm`, which links it at `.agents/skills/pi-alchemy`; a
consumer that installs this package gets the skill linked the same way.

## Deploy

Alchemy deploys with the Cloudflare credentials it already uses — either a
browser login locally, or `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in
CI. `OPENAI_API_KEY` is read from the environment and bound as a Worker secret:

```sh
pnpm deploy
```

Before exposing a deployment, add authentication, authorization, and rate
limiting. Anyone who can reach this sample can create sessions that use your
model credentials.

## Tests and the deploy path

The tests drive the Worker through `@cloudflare/vitest-plugin` in real Workerd.
`wrangler.test.jsonc` is the plugin's own harness file, checked in beside
`vitest.config.ts`: it names the module, the class, and the SQLite migration the
test Workerd hosts. It is not part of the deploy path — `alchemy.run.ts`
declares the class and the namespace binding, and alchemy derives the deployed
migration from that binding.

Upstream pinned pi-durable 1.5.2. This port uses 1.6.0, where one open Harness
drives a storage. The tests that used to seed a second Harness beside the live
one now seed committed entries directly, and the recovery suite covers a
persisted scheduled delivery and an idle alarm.

`test/atoms.test.ts` drives the per-session `makeAgentChat` client over the
Worker, `test/live.test.ts` proves the live route upgrades with the
`pi-durable-user` cookie and answers a plain GET with 426, and
`test/chat-client.test.ts` covers the transcript store's earlier page, gap fill,
and page serialization.

## License

MIT. The example is derived from `earendil-works/pi-durable-cloudflare`; see the
repository [`NOTICE`](../../NOTICE).
