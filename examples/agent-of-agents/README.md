# agent-of-agents

A supervisor agent whose tools are another agent's published `AgentApi`. The
worker has its own host and conversation; the supervisor reaches it through
`Registry.fromRpcGroup` and `AgentApi.clientInProcess`, exactly as it would reach
a deployed agent over a network client.

```sh
pnpm install
pnpm start
```

The output is:

```text
supervisor: The worker's transcript now has the note.
worker: {"text":"The supervisor wrote this through the worker's AgentApi."}
worker conversation: 1 (The supervisor wrote this through the worker's AgentApi.)
```

The models are scripted, so this runs without an API key.

## What this proves

- Two definitions, two hosts. The worker and the supervisor each open their own
  `MemoryHost` and conversation; one host never serves two definitions.
- `AgentApi.clientInProcess(worker)` is the same flat `AgentApi` client a network
  bridge uses. `Registry.fromRpcGroup` turns only the exposed calls into tools,
  so the supervisor cannot reach a call the app did not publish.
- `Agent_Submit` and `Agent_Submission_wait` in the supervisor's transcript are
  an ordinary `pi.tool-result`; the model sees the worker's answer, not its
  entire transcript.
- The supervisor has no direct handle to the worker's Harness. It is another
  client of the worker's published language.

## Where to look

- [`src/agents.ts`](./src/agents.ts) — the worker definition, the bridge, and
  the supervisor's scripted model.
- [`src/main.ts`](./src/main.ts) — two hosts, the bridge, and the supervisor run.
- [`src/transcript.ts`](./src/transcript.ts) — reads a committed entry's text.
- [`test/agent.test.ts`](./test/agent.test.ts) — the same flow against two real
  Harnesses.

## The network form

The example uses `AgentApi.clientInProcess` so it needs no server. For a worker
in another process, replace it with `AgentApi.clientHttp(url)`; the `Registry.fromRpcGroup`
call and the supervisor definition stay the same. The client carries per-call
headers, so the remote worker's `authorize` sees the supervisor's caller.

## Next

[`../domain-tools`](../domain-tools) is the in-process toolkit form of the same
idea, and [`../cloudflare-chat`](../cloudflare-chat) has a history-search
subagent built with the durable task API.
