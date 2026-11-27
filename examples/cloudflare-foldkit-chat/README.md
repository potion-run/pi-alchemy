# Cloudflare Foldkit chat

The [`pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare)
chat app as a Foldkit client, hosted by alchemy and pi-alchemy.

What you get is the upstream demo: create a shared session, talk in several
conversations, fork from any message, reconnect without losing committed turns,
schedule one-time or recurring follow-ups, ask a history-search subagent, and
watch the live Activity graph.

The difference is the seam:

- **alchemy** declares and deploys the whole app in [`alchemy.run.ts`](./alchemy.run.ts).
  `Cloudflare.Website.Foldkit` builds the client and defaults a client-only
  build to an SPA fallback; only `/api` is routed to the Worker first.
  There is no `wrangler.jsonc` in the deploy path and no compatibility block.
- **pi-alchemy** hosts the agent. `CloudflareAgentObject` owns the constructor,
  the session scope, the single alarm, the published `AgentApi`, and the
  hibernating live reads; the app-owned `Session` class adds the demo's
  presence socket, the one surface that needs the instance's `ctx`.
- **Foldkit** is the client. `agentFoldkit(ChatApi)` turns the published calls
  into Commands and the three live reads into Subscriptions. Every command id
  comes from the page's `session` in Flags, and every render is a pure function
  of one Model.

```text
src/client/
  entry.ts                  route the page, set the display-name cookie, boot the app
  api.ts                    agentFoldkit(ChatApi)
  page/
    landing/                create a session
    join/                   pick a display name for a shared session
    session/
      init.ts               Flags + init
      index.ts              Runtime.makeApplication + live resources
      model.ts message.ts command.ts update.ts subscription.ts view.ts
  domain/
    conversation.ts         view -> renderable snapshot
    transcript.ts           per-conversation paging and gap filling
    presence.ts             the ephemeral typing channel
    failure.ts              typed write failures as text
src/session.ts              the Session Durable Object: the agent object + presence
src/session-config.ts       models from the bound secret, plus the test provider branch
src/worker.ts               the router: POST /api/sessions and /api/sessions/:id/*
src/chat.ts                 the platform-free agent composition: tools, tasks, defaults
```

The Worker is the app's router. It admits a session, names the object that owns
it, and rewrites the public path to the route the object serves:
`/api/sessions/<id>/api/agent` becomes `/api/agent`, the live read becomes
`/api/agent/live`, and `/api/sessions/<id>/presence` becomes `/presence`. The
object never parses a session id, and the one place the public URL shape exists
is [`src/routes.ts`](./src/routes.ts).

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

## Tests

```sh
pnpm test
```

The Workerd suite starts an [`emulate.dev`](https://emulate.dev/docs/ai) AI
server on loopback, binds `PI_TEST_PROVIDER_BASE_URL` to it, and sends a real
prompt through the agent. The binding is named for the test because the
emulator answers the Responses wire format but not pi-ai's transcript-anchored
tool additions; `src/session-config.ts` reduces the catalog only for that
branch, so a production base URL can never select it. No OpenAI account is
needed, and the emulator's echo is deterministic. The live-route suite also
proves that the hibernating socket upgrades for a display-name cookie and
refuses an anonymous upgrade.

The Foldkit Story tests drive `update` directly: prompt allocation and
attribution, conversation creation and selection, presence targeting, and the
Activity toggle.

`pnpm check` runs formatting, both TypeScript projects (Worker and browser),
and the suite.

`wrangler.test.jsonc` is the Workerd suite's harness, not a deployment:
`@cloudflare/vitest-plugin` can only read a Wrangler file, so that file declares
the class and its SQLite migration for the local runtime, while `alchemy.run.ts`
declares the class and the namespace binding for the deploy. The suite is the
parity guard: `env.SESSIONS` must name the binding and the class must answer to
`Session` with the SQLite migration applied, or every test fails.

The real-browser suite drives the actual page:

```sh
pnpm test:e2e
```

It starts `alchemy dev` and the emulator, opens the app in Chrome through
`@vitest/browser-playwright`, creates a session, sends a prompt, waits for the
emulated assistant reply, creates a second conversation, and opens the Activity
panel. It is opt-in and not part of `pnpm check`; the Playwright provider uses
the installed Google Chrome (`channel: "chrome"`), so no browser download is
needed on a machine or CI image that already has Chrome.

## Where to look

- [`src/session.ts`](./src/session.ts) — the `Session` Durable Object. It is
  `CloudflareAgentObject` plus the presence socket: the factory opens the host,
  serves `ChatApi` at `/api/agent` and its live reads at `/api/agent/live`, and
  the class overrides `fetch` and the socket handlers to dispatch presence's own
  frames. `ChatApi`'s `Session` middleware checks the demo display name before
  every handler: writes and page reads send `x-chat-user`, and the live
  handshake carries it in a cookie because a browser cannot set a header on a
  WebSocket.
- [`src/session-config.ts`](./src/session-config.ts) — the agent's platform
  half: `Models.fromConfig` reads the secret alchemy bound through the factory's
  `ConfigProvider`, and the test-only base URL selects the reduced emulator
  catalog.
- [`src/chat.ts`](./src/chat.ts) — the app-owned, platform-free agent
  composition: the `get_weather`/`schedule`/`search_history` tools, the
  scheduled delivery task, and the default conversation settings.
- [`src/client/page/session/update.ts`](./src/client/page/session/update.ts) — the
  Foldkit update: allocates command ids, maps each `Chat.*` result to its own
  page message, folds live views through `ConversationTranscript`, and requests
  history pages.
- [`src/client/page/session/view.ts`](./src/client/page/session/view.ts) — the
  transcript, tool progress, queued inputs, conversation details, and Activity
  panel as Foldkit HTML.
- [`src/client/domain/transcript.ts`](./src/client/domain/transcript.ts) — the
  per-conversation `ConversationTranscript` store; history pages use the
  published `AgentApi` over HTTP while the live view rides the socket.
- [`src/client/domain/presence.ts`](./src/client/domain/presence.ts) — the
  ephemeral presence socket as an Effect service, so a keystroke is a Command
  and a typing frame is a Subscription.

## Deploy

Alchemy deploys with the Cloudflare credentials it already uses. `OPENAI_API_KEY`
is read from the environment and bound as a Worker secret:

```sh
pnpm deploy
```

Before exposing a deployment, add authentication, authorization, and rate
limiting. Anyone who can reach this sample can create sessions that use your
model credentials.

## License

MIT. The example is derived from `earendil-works/pi-durable-cloudflare`; see the
repository [`NOTICE`](../../NOTICE).
