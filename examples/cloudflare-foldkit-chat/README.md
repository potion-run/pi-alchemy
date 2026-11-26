# Cloudflare Foldkit chat

The [`pi-durable-cloudflare`](https://github.com/earendil-works/pi-durable-cloudflare)
chat app as a Foldkit client, hosted by alchemy and pi-alchemy.

What you get is the upstream demo: create a shared session, talk in several
conversations, fork from any message, reconnect without losing committed turns,
schedule one-time or recurring follow-ups, ask a history-search subagent, and
watch the live Activity graph.

The difference is the seam:

- **alchemy** declares and deploys the whole app in [`alchemy.run.ts`](./alchemy.run.ts).
  There is no `wrangler.jsonc` in the deploy path.
- **pi-alchemy** hosts the agent. A `Cloudflare.Website.Vite` site declares the
  SQLite-backed `Session` Durable Object class and binds it in `env`;
  `Cloudflare.InferEnv` types the Worker's `env`; the shared `agentObject` core
  opens the host through `CloudflareAgentSession`, serves the published
  `AgentApi` over HTTP and its live reads over a hibernating WebSocket.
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
src/session.ts              the Session Durable Object (Api, live reads, presence)
src/worker.ts               POST /api/sessions and /api/sessions/:id/*
src/chat.ts                 models, registry, tools, tasks, default conversation
```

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
server on loopback, binds `OPENAI_BASE_URL` to it, and sends a real prompt
through the agent. No OpenAI account is needed, and the emulator's echo is
deterministic. The live-route suite also proves that the hibernating socket
upgrades for a display-name cookie and refuses an anonymous upgrade.

The Foldkit Story tests drive `update` directly: prompt allocation and
attribution, conversation creation and selection, presence targeting, and the
Activity toggle.

`pnpm check` runs formatting, both TypeScript projects (Worker and browser),
and the suite.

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

- [`src/session.ts`](./src/session.ts) — the `Session` Durable Object. It serves
  `ChatApi` at `/api/agent`, its live reads at `/api/agent/live`, and presence
  at `/presence`. `ChatApi`'s `Session` middleware checks the demo display name
  before every handler: writes and page reads send `x-chat-user`, and the live
  handshake carries it in a cookie because a browser cannot set a header on a
  WebSocket.
- [`src/chat.ts`](./src/chat.ts) — the app-owned agent composition: OpenAI
  models, the `get_weather`/`schedule`/`search_history` tools, the scheduled
  delivery task, and the default conversation settings.
- [`src/client/page/session/update.ts`](./src/client/page/session/update.ts) — the
  Foldkit update: allocates command ids, maps `Chat.*` results, folds live
  views through `ConversationTranscript`, and requests history pages.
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
