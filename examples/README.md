# Examples

The examples are a ladder: start with the smallest contract, then add one axis
at a time.

| Example                                                | What it proves                                                                                                                                                                                                                                           | Needs                                            |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| [`hello-agent`](./hello-agent)                         | `Agent.define` with a scripted model and its conversation default, `MemoryHost`, `agent.ask`, and one `AgentStory` test. Runs offline.                                                                                                                   | Nothing                                          |
| [`domain-tools`](./domain-tools)                       | A domain `effect/ai` toolkit as the agent's tools through `Registry.fromToolkit`, with a typed tool result in the transcript.                                                                                                                            | Nothing                                          |
| [`agent-mcp`](./agent-mcp)                             | One agent published as MCP tools and as a generated CLI, both over the same one-shot `AgentApi` calls.                                                                                                                                                   | Nothing                                          |
| [`agent-of-agents`](./agent-of-agents)                 | A supervisor whose tools are another agent's published `AgentApi`, over `Registry.fromRpcGroup` and `AgentApi.clientInProcess`.                                                                                                                          | Nothing                                          |
| [`cloudflare-object`](./cloudflare-object)             | The alchemy-first platform: one `CloudflareAgentPlatform` yielded in a `Cloudflare.Worker`, the published `AgentApi`, live reads, and the same route exercised over `MemoryAgentPlatform` in its test. The Rivet swap is the documented platform module. | Cloudflare + an OpenAI key                       |
| [`cloudflare-chat`](./cloudflare-chat)                 | A real Durable Object host, the published `AgentApi` over NDJSON, a React client, alarms, scheduling, telemetry, and subagents.                                                                                                                          | Cloudflare + an OpenAI key                       |
| [`cloudflare-foldkit-chat`](./cloudflare-foldkit-chat) | `pi-durable-cloudflare` as a Foldkit client: sessions, forks, scheduling, history search, presence, and Activity. Workerd tests use an `emulate.dev` OpenAI stand-in; `test:e2e` drives real Chrome.                                                     | Cloudflare + an OpenAI key                       |
| [`coding-agent`](./coding-agent)                       | A coding agent whose conversation owns an E2B sandbox: `CodingTools`, a typed workspace read, and a Foldkit client for the transcript, file tree, and terminal.                                                                                          | Cloudflare + an OpenAI key + an E2B access token |
| [`rivet-object`](./rivet-object)                       | The same shared `agentObject` behind `RivetAgentObject`: the actor record, its methods, its live route, and the alarm, driven by a fake activation.                                                                                                      | Nothing                                          |

Each example has its own install, typecheck, and test suite:

```sh
pnpm --dir examples/hello-agent check
pnpm --dir examples/domain-tools check
pnpm --dir examples/agent-mcp check
pnpm --dir examples/agent-of-agents check
pnpm --dir examples/cloudflare-object check
pnpm --dir examples/cloudflare-chat check
pnpm --dir examples/cloudflare-foldkit-chat check
pnpm --dir examples/coding-agent check
pnpm --dir examples/rivet-object check
```

The root gate only formats them.

Two harnesses prove different things. `pnpm test:deploy` at the package root
boots `test/deploy/fixtures/Stack.ts` — the same `CloudflareAgentPlatform`
declaration the cloudflare-object example ships — in local workerd through
`@alchemy.run/test` in dev mode, so the deploy path needs no credentials. The chat examples keep
`@cloudflare/vitest-plugin` because their suites inspect Durable Objects
directly (`runInDurableObject`, `evictDurableObject`, alarm storage), which a
stack driven over HTTP cannot reach.
