# Cloudflare Foldkit chat

The agent's published `AgentApi` as a Foldkit client: one `Command` per
one-shot call, a `Subscription` for the conversation view, and a
`CloudflareAgentObject` behind `/api/agent`. No React, no hand-written wire
protocol.

```text
src/client/api.ts    agentFoldkit(ChatApi)
src/client/main.ts   Model, Message, init, update, subscriptions
src/client/view.ts   Foldkit HTML
src/client/entry.ts  Runtime.makeApplication + layerClientHttp
src/session.ts       CloudflareAgentObject
src/worker.ts        /api/* -> the object
```

The UI writes `app.note` entries, so its writes never call a provider; a
dummy `OPENAI_API_KEY` is enough for local development. An `input` turn would
need a real key. The conversation subscription
folds the snapshot and every Chord `ops` frame into a full view, so `update`
assigns a view and `onFailed`/`onFailure` surface a bad watch. The command ids
come from the page's `session` in Flags.

```sh
pnpm --dir examples/cloudflare-foldkit-chat check
pnpm --dir examples/cloudflare-foldkit-chat dev
```

`check` runs the two TypeScript projects (Worker and browser), the Foldkit
update test, and a Workerd test that submits through the Worker, evicts the
object, and reads the note back.
