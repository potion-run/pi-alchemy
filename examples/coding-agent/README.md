# Coding agent in a durable sandbox

A coding agent whose conversation owns an E2B sandbox, hosted by a Cloudflare
Durable Object and driven by a Foldkit client.

Ask for a change and the agent reads, writes, and runs commands in a Linux
workspace through pi-durable's own `read`, `write`, `edit`, and `bash` tools.
The page shows the transcript, the file tree, and the latest terminal output.
Reload the page, or let the Durable Object go idle: the sandbox pauses and the
next message resumes the same files.

The seam is small:

- **pi-alchemy** hosts the agent. `CloudflareAgentPlatform` declares the Durable
  Object class and its namespace binding inside the Worker. `AgentApi.serve`
  runs the published Api and its middleware in the Worker, forwards the live
  route, and forwards the object's workspace route. `Workspace.env` turns one
  conversation into one sandbox, and `src/sandbox.ts` is the only module that
  names the provider.
- **alchemy** declares and deploys the Worker, the Foldkit site, the E2B
  template, and the model secret. There is no `wrangler.jsonc` in the deploy
  path, and no `env` type.
- **Foldkit** is the client. `agentFoldkit(AgentApi)` turns the published calls
  into Commands and the live read into a Subscription; `agentHybridClient`
  keeps one-shot calls on HTTP and live reads on the socket. Every command id
  comes from the page's session, and every render is a pure function of one
  Model.

> [!WARNING]
> This demo has no authentication. A session id is the only capability: anyone
> who has one can prompt the agent and read its workspace. Put the Worker behind
> Cloudflare Access, or add an `AgentApi` middleware and an equivalent check on
> the workspace route, before exposing it publicly.

```text
src/
  worker.ts             CloudflareAgentPlatform + Workspace.env
  worker-fetch.ts       the public router: sessions, workspace route, Api, live socket
  agent.ts              the platform-free definition: CodingTools + list_files + prompt section
  sandbox.ts            the only provider-specific module: template, policy, provider layer
  models.ts             the models and thinking levels the page offers
  workspace.ts          the typed workspace read over the conversation's environment
  workspace-listing.ts  listFiles / read over an ExecutionEnv, with the bounded walk fallback
  workspace-wire.ts     the shared workspace schemas and limits
  routes.ts             one public URL shape: /api/sessions/<id>/* -> object routes
  client/
    entry.ts            landing or session, from the URL
    api.ts              agentFoldkit(AgentApi)
    domain/
      conversation.ts   view -> renderable transcript, tool progress, terminal
      transcript.ts     the transcript store: live window + earlier pages
      workspace.ts      flat listing -> tree rows
      failure.ts        typed write failures as text
    page/
      landing/          create a session
      session/          model, message, command, update, subscription, view
```

The object is one conversation and one sandbox. The Worker names it and hands
every session request to `AgentApi.serve` with one `agentRoutes` value, which
serves the Api and its middleware and forwards the live and workspace routes;
the object never parses a session id. Workspace files are an HTTP read, because they are
host state, not conversation state. The transcript and the live run ride the
session's hibernating WebSocket, while commands stay on HTTP.

## Run it locally

### Without credentials

The page and the real Worker handler run over `/MemorySandbox` and Vite, with no
Cloudflare account, E2B token, or OpenAI key:

```sh
pnpm dev:local
```

Open <http://127.0.0.1:5173>, create a workspace, and ask for anything. The local
model turns each prompt into a `write` tool call, so the transcript, the tools,
the file tree, and the preview all run. Each session you create gets its own
directory under `.local-workspace/<id>/`; a URL that was never created through
the page shares the default one.

Live reads ride the same HTTP Api because the Node server does not expose the
hibernating socket; `pnpm dev` below remains the deployed shape. The server binds
loopback only: set `HOST` with `LOCAL_AGENT_ALLOW_REMOTE=1` if you really mean to
expose it, `PORT` to move it, and `LOCAL_WORKSPACE` to move the workspace root.

Set `OPENAI_API_KEY` before the command to use a real model instead of the
scripted one. A real model runs `bash` on this machine through the in-process
provider: use a disposable checkout or a container, not your main working tree.

### On E2B

You need Node.js 24.18 or newer, pnpm 11, an OpenAI API key, and an E2B access
token. The token is what mints the Worker's own E2B key at deploy; the deployer's
key never reaches the Worker.

```sh
pnpm install
cp .env.example .env
```

Put both values in `.env`:

```dotenv
OPENAI_API_KEY=your-key
E2B_ACCESS_TOKEN=your-token
```

Then:

```sh
pnpm dev
```

Open the URL alchemy prints, create a workspace, and ask for something small —
`create a package.json and a hello script, then run it`. The file tree and the
Terminal tab update as the agent works. Reload the page: the conversation and
its files are still there.

`pnpm dev` (and `pnpm dev:local`) first builds this repository's `lib/`, because
`alchemy.run.ts` imports the workspace package through its published export
map.

## Tests

```sh
pnpm check
```

The gate is credential-free. `test/agent.test.ts` runs the real coding tools
against a local `MemorySandbox` and drives the workspace route over the
in-memory object; `test/router.test.ts` drives `workerFetch` over
`MemoryAgentPlatform` and pins session creation, the method and missing-session
answers, the forwarded workspace query, the reset route, and an Api call;
`test/workspace.test.ts`
covers the listing, path safety, and preview limits; `test/foldkit.test.ts`
exercises the update, including loading the transcript's earlier page.

The deployed sandbox path is the provider's own suite: the package root's
`pnpm test:e2e` runs the `ExecutionEnv` conformance contract and the
one-sandbox-per-conversation guarantee against real E2B and Daytona sandboxes
(`E2B_API_KEY` / `DAYTONA_API_KEY`). This example's deploy is the same
`workspace` factory with a template and a model.

## What to look at

- [`src/worker.ts`](./src/worker.ts) — the Worker layer form. `CodingWorker.make`
  builds the model catalog and yields `Workspace.env` in one init, so the
  environment captures alchemy's runtime context; `CloudflareAgentPlatform`
  declares the object; and `workerFetch` is the public handler.
- [`src/sandbox.ts`](./src/sandbox.ts) — the provider module, and the only file
  that names E2B: `workspace(...)` from `/E2B` with a portable image and the
  idle policy that suspends the sandbox after fifteen minutes. The provider
  creates the workspace root (`cwd`) for the sandbox user, and the definition
  uses `Workspace.cwd`.
- [`src/worker-fetch.ts`](./src/worker-fetch.ts) — the router. It answers the
  collection path with a new session, then hands every other request to
  `AgentApi.serve(conversations, { routes })`, which serves the Api, forwards the
  live socket, and forwards the workspace read.
- [`src/workspace.ts`](./src/workspace.ts) — `workspaceResponse`, the typed read
  the sidebar calls over the conversation's environment, and the reset route
  that kills it. It names no provider.
- [`src/agent.ts`](./src/agent.ts) — `CodingTools` plus a `list_files` tool on the
  call's own environment. The prompt section explains that the workspace is
  persistent.
- [`src/client/page/session/update.ts`](./src/client/page/session/update.ts) —
  the Foldkit update: command-id allocation, the submit Command, the workspace
  refresh when the conversation's tool state changes, and file selection.
- [`src/client/page/session/view.ts`](./src/client/page/session/view.ts) — the
  transcript, the Files panel with its preview and Reset control, and the
  Terminal panel, as pure HTML.

## Swapping the provider

E2B and Daytona are peers in pi-alchemy, and `src/sandbox.ts` is the only
provider-specific module, so the swap replaces its import and nothing else:

```ts
import { workspace } from "@potion.run/pi-alchemy/Daytona";

export const Workspace = workspace(
  { image: "node:22-bookworm" },
  { idle: { after: "15 minutes", action: "suspend" }, cwd: "workspace" },
);
```

The image and policy are portable: each provider lowers the image to its own
template/snapshot and creates `cwd` for the sandbox user. The stack already
merges `Workspace.providers`, so it does not change either; put a Daytona token
in `.env` in place of `E2B_ACCESS_TOKEN`. The Worker still yields
`Workspace.env` and passes `Workspace.cwd`, and the definition, the tools, the
workspace route, and the client never change: they see an `ExecutionEnv`.

## Notes

- **A fork gets a new sandbox.** The provider keys the sandbox on the
  conversation id, so a forked conversation starts from the template, not from
  the parent's files. This example has no forks for that reason; copy files into
  the fork first if that is what you want.
- **The workspace is the conversation's, not the object's.** Closing the object
  does not delete the sandbox; the `suspend` idle policy keeps the disk and the
  adapter reconnects on the next use.
- **The sidebar is a read.** Files are listed and previewed through the object's
  own `fetch`, not through the model and not through a second wire protocol.
  The route asks `env.existing(conversationId)` first, so browsing never boots
  a sandbox: before the agent's first command the panel says there is no
  workspace yet, and a sandbox that expired reports that instead of being
  silently replaced by an empty one. The tree refreshes when the conversation's
  tool state changes, and the Refresh button is always available.
- **Reset starts over.** The Files panel's Reset control posts to the object's
  `/api/workspace/reset` route, which kills the conversation's sandbox through
  the provider's own `kill` and reloads the tree. The panel then reports no
  workspace until the agent (or a later open) starts one from the image. The
  in-process `MemorySandbox` the tests use forgets the environment but shares
  its directory, so a local reset keeps the files.
- **Settings are the conversation's.** `agentFoldkit` publishes `Agent.get` and
  `Conversation.configure`; the header renders the two as a model and thinking
  level picker, and each change carries the page's next command id. The list in
  `src/models.ts` is what the page offers, while the Worker's catalog is what
  the deployment can actually resolve.
- **A failed tool says whether anything ran.** `list_files` returns a
  `workspace-not-started` diagnostic with its failure, and the prompt section
  tells the model that a retry is safe only for that code; any other workspace
  failure may have changed files, so the model inspects before retrying.
- **The transcript is paged.** The live socket sends a window; the page keeps
  every entry it has seen and loads the pages before it on demand, so a long
  session does not lose its first prompt on reload.
