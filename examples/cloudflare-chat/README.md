# pi-durable chat on Cloudflare, with alchemy and pi-alchemy

The [`pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare)
chat example, ported to this repository's seam:

- **alchemy** declares and deploys the whole app in `alchemy.run.ts`. There is
  no `wrangler.jsonc` in the deploy path.
- **pi-alchemy** hosts the agent: a `Cloudflare.Website.Vite` site declares the
  SQLite-backed `Session` Durable Object class and binds it in `env`,
  `Cloudflare.InferEnv` types the Worker's `env`, and
  `CloudflareAgentSession(ctx, Assistant)` opens the host, acquires the
  `Agent.define("Chat", ...)` definition, and arms the conversation's single
  alarm in one scoped effect. The same Session passes `agentTelemetry` to the
  definition, so the durable run joins the request's OTLP trace.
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
  binding to the app-owned `Session` class, the OpenAI secret, and the
  `new_sqlite_classes` migration alchemy derives from the binding;
  `Models.validate` runs while the stack plans. [`src/env.ts`](./src/env.ts)
  derives `AgentEnv` from it with `Cloudflare.InferEnv`, so `env.SESSIONS` is a
  `DurableObjectNamespace<Session>` and the app never casts. The class is the
  app's own because this example also runs it directly in Workerd;
  `CloudflareAgent` is the declaration to reach for when it need not.
- [`src/session.ts`](./src/session.ts) — the `Session` Durable Object. It opens
  `CloudflareAgentSession` once, then serves the published `AgentApi` at
  `/api/sessions/:id/api/agent` through `agentApiHandler`; `ChatApi` declares a
  `Session` middleware (`src/auth.ts`) that checks the demo's `x-chat-user`
  header before any handler runs. It builds one OTLP tracer from the
  deployment's destination and shares it between that handler and
  `agentTelemetry`, so the Harness's durable spans join the request trace. The
  example keeps the hand-written object rather than `CloudflareAgentObject`
  because it also owns an ephemeral presence socket and its
  `webSocketMessage`/`close`/`error` hooks. Every other read and write, including
  the conversation and activity streams, is `AgentApi` over NDJSON. No
  hand-written command protocol sits between the browser and the agent.
- [`src/api.ts`](./src/api.ts) — the `HttpApi` declaration shared by the Worker
  and the React client for `POST /api/sessions`.
- [`src/worker.ts`](./src/worker.ts) — the Worker entry: `HttpApiBuilder` for
  `POST /api/sessions`, then the presence upgrade and the streaming `AgentApi`
  route forwarded to the `Session` object without buffering.
- [`src/chat.ts`](./src/chat.ts) — the app-owned agent composition: models,
  registry, tools, tasks, and the default conversation settings. The deployed
  Session builds its models from the secret alchemy provisioned.
- [`src/client/session-creation.ts`](./src/client/session-creation.ts) — the
  typed `AtomHttpApi` client. `createSession` is an atom mutation; the landing
  page renders its `AsyncResult` with `useAtom` instead of a hand-written
  loading flag.
- [`src/client/`](./src/client/) — the React client. `usePiSession` reads through
  `ChatApi.clientHttp` (`Conversations.watch`, `resumableConversation`,
  `Activity.watch`, `Entries.list`), mutates through `makeAgentAtoms`
  (`Submit`, `CreateConversation`, `ForkConversation`), and opens the small
  presence `WebSocket` for typing. It applies view operations with
  `ConversationTranscript` and renders entries plus `pi.live`.

## Telemetry

The browser runs one OTLP tracer (`src/client/telemetry.ts`): the client's
streams, the one-shot reads, and every atom mutation share it, so a click and
its `Submit` RPC carry one trace id. Spans export as OTLP/JSON to the app's own
origin, `POST /api/telemetry/v1/traces`, and `src/worker.ts` relays each batch
to the deployment's telemetry with the deployment's credentials — no ingest
token ever reaches the browser.

The trace continues on the server. `effect/rpc` sends the browser's trace id and
span id with each request; the Session's RPC server makes its handler span a
child of that span, and `src/session.ts` builds the `agentTracing(this.env)`
tracer once and passes it to both `agentApiHandler` and `agentTelemetry`, so
every server and durable span is exported to the same destination. A click, the
`Submit` (or read) it causes, and the durable work it starts therefore meet in
the collector as one trace.

That is not only the RPC carriage: the agent's durable run, phase, and tool
spans come from pi-durable's `HarnessOptions.telemetry`. `src/session.ts`
builds one OTLP tracer from the same destination and passes
`agentTelemetry({ tracer, serviceName: "pi-durable-chat-agent" })` to
`Agent.define`, so a browser click, the `Submit` handler, and the durable
phase/tool spans meet in the collector as one trace. The tracer instance is
shared with `agentApiHandler`, not built twice.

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

## License

MIT. The example is derived from `earendil-works/pi-durable-cloudflare`; see the
repository [`NOTICE`](../../NOTICE).
