# pi-durable chat on Cloudflare, with alchemy and pi-alchemy

The [`pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare)
chat example, ported to this repository's seam:

- **alchemy** declares and deploys the whole app in `alchemy.run.ts`. There is
  no `wrangler.jsonc` in the deploy path.
- **pi-alchemy** hosts the agent: `CloudflareHost(ctx)` opens the Harness on the
  conversation's Durable Object, `PiDurable(...)` returns the typed handle,
  and `CloudflareAlarm(ctx, config)` owns the object's single alarm.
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

- [`alchemy.run.ts`](./alchemy.run.ts) — the stack. `AgentWorker` owns the
  SQLite-backed Durable Object namespace, the `SESSIONS` binding, the OpenAI
  secret, and the deploy-time model lock; `Cloudflare.Website.Vite` builds and
  serves the React client and the Worker entry together.
- [`src/session.ts`](./src/session.ts) — the `Session` Durable Object. It builds
  the pi-alchemy host layer once, acquires the agent through `PiDurable`, and
  delegates `alarm()` to `CloudflareAlarm`. Everything else is the upstream
  conversation protocol; the Harness escape hatch (`agent.harness`) carries
  conversations, watches, forks, and scans.
- [`src/api.ts`](./src/api.ts) — the `HttpApi` declaration shared by the Worker
  and the React client.
- [`src/worker.ts`](./src/worker.ts) — the Worker entry: `HttpApiBuilder` for
  `POST /api/sessions`, then the WebSocket route into the `Session` object.
- [`src/chat.ts`](./src/chat.ts) — the app-owned agent composition: models,
  registry, tools, tasks, and the default conversation settings. The deployed
  Session builds its models from the secret alchemy provisioned.
- [`src/client/session-creation.ts`](./src/client/session-creation.ts) — the
  typed `AtomHttpApi` client. `createSession` is an atom mutation; the landing
  page renders its `AsyncResult` with `useAtom` instead of a hand-written
  loading flag.
- [`src/client/`](./src/client/) — the upstream React client, unchanged in
  behavior. It applies view operations with `ConversationTranscript` and renders
  entries plus `pi.live`.

## Commands

```sh
pnpm dev        # local development through alchemy
pnpm test       # the full suite in real Workerd
pnpm check      # format, types, and tests
pnpm deploy     # deploy the stack with alchemy
pnpm destroy    # tear the stack down
```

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
[`wrangler.test.jsonc`](./wrangler.test.jsonc) exists only as that test harness;
it mirrors the namespace, class, and SQLite migration that `AgentWorker`
declares in `alchemy.run.ts`. It is not used to deploy.

Upstream pinned pi-durable 1.5.2. This port uses 1.6.0, where one open Harness
drives a storage. The tests that used to seed a second Harness beside the live
one now seed committed entries directly, and the recovery suite covers a
persisted scheduled delivery and an idle alarm.

## License

MIT. The example is derived from `earendil-works/pi-durable-cloudflare`; see the
repository [`NOTICE`](../../NOTICE).
