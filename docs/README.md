# Documentation

The package's contract lives in [`../README.md`](../README.md) and the vocabulary
in [`../GLOSSARY.md`](../GLOSSARY.md). This directory holds the consumer testing
guide and the snippets it references.

Every file under `snippets/` is a real TypeScript module, and every TypeScript
fence in `../README.md` and `*.md` names the module it renders — the whole file,
or one `// #region`. `pnpm check:snippets` typechecks the modules against the
package source, and `pnpm check:docs` compares each fence with its module, so a
signature change fails the gate instead of leaving a stale example in the docs.
After an intentional edit, `pnpm docs:sync` rewrites the fences from their
modules. A fence that cannot compile carries `no-check <reason>`; a `src/`
comment carries no code at all, only the module that shows it.

- [`testing.md`](./testing.md) — how to test an agent: real Harness, scripted
  models, stories, host conformance, and failpoints.
- [`cloudflare.md`](./cloudflare.md) — deploying one: the inline `CloudflareAgent`
  declaration, the tagged class for cross-worker binding, an app-owned class,
  secrets and the model lock, and the transports a caller uses.
- [`snippets/quick-start.ts`](./snippets/quick-start.ts) — a definition over a
  real provider, a host, and one `ask`.
- [`snippets/hello-agent.ts`](./snippets/hello-agent.ts) — the same, credential-free:
  a scripted model, a host, and an `ask`.
- [`snippets/agent-api.ts`](./snippets/agent-api.ts) — authentication as
  middleware, the typed handler, and a subset browser surface.
- [`snippets/agent-client.ts`](./snippets/agent-client.ts) — the typed client:
  submit with a `commandId`, watch, wait, ask, create, fork, configure.
- [`snippets/agent-tools.ts`](./snippets/agent-tools.ts) — the in-process client
  and another agent's Api as tools through `Registry.fromRpcGroup`.
- [`snippets/agent-atoms.ts`](./snippets/agent-atoms.ts) — `makeAgentAtoms` and
  the `mutation`/`query` atoms a React app mounts.
- [`snippets/agent-chat.ts`](./snippets/agent-chat.ts) — `makeAgentChat` and the
  live/write atoms an app mounts, including a separate `liveClient` for a
  hibernating live-read socket.
- [`snippets/agent-frames.ts`](./snippets/agent-frames.ts) — folding a
  conversation's snapshot and Chord `ops` into a view on the client stream, and
  `makeTranscriptStore` for the whole transcript behind that view.
- [`snippets/agent-cli-mcp.ts`](./snippets/agent-cli-mcp.ts) — the same one-shot
  calls as a generated CLI and as MCP tools.
- [`snippets/cloudflare-deploy.ts`](./snippets/cloudflare-deploy.ts) — the Worker
  declaration, a fetcher-backed client, an in-process `HttpEffect`, and the
  shared definition.
- [`snippets/alchemy-run.ts`](./snippets/alchemy-run.ts) — the composition root
  that deploys that Worker.
- [`snippets/cloudflare-agent-tag.ts`](./snippets/cloudflare-agent-tag.ts) — the
  tagged Durable Object, `agentDurableObject`, and `ChatAgent.from(Host)` for a
  second Worker.
- [`snippets/cloudflare-object.ts`](./snippets/cloudflare-object.ts) — an
  app-owned class through `CloudflareAgentObject`, with authorized live reads.
- [`snippets/cloudflare-owned-class.ts`](./snippets/cloudflare-owned-class.ts) —
  the alchemy site that binds that class and types its `env`.
- [`snippets/rivet-agent-tag.ts`](./snippets/rivet-agent-tag.ts) — the Rivet
  tag + `.make` form and its `RivetAgentObject` impl.
- [`snippets/testing.ts`](./snippets/testing.ts) — an `AgentStory` with history.
- [`snippets/scripted-model.ts`](./snippets/scripted-model.ts) — inspecting a
  scripted catalog.
- [`snippets/host-conformance.ts`](./snippets/host-conformance.ts) — registering
  the host contract with a test runner.
- [`snippets/failpoint.ts`](./snippets/failpoint.ts) — crashing a host at a named
  seam step.

Contributor policy: [`upstream.md`](./upstream.md) — how every file adapted from
alchemy is linked to its pinned upstream source and refreshed.
