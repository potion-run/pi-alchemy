# Documentation

[`../README.md`](../README.md) is the landing page: the pitch, the quick start,
the install, and the index. These pages are the guides behind it, and
[`../GLOSSARY.md`](../GLOSSARY.md) is the one vocabulary.

- [`reference.md`](./reference.md) — every export the package publishes, grouped
  by what it does, plus the agent convention and the peers each subpath needs.
- [`agent-api.md`](./agent-api.md) — the published language: the server, the
  typed client, the atoms, frame folding, Foldkit, and the CLI and MCP surfaces.
- [`cloudflare.md`](./cloudflare.md) — deploying an agent: the inline
  `CloudflareAgent` declaration, the tagged class for a second Worker, an
  app-owned class, and the secrets and model lock.
- [`testing.md`](./testing.md) — testing an agent: the real Harness, scripted
  models, stories, host conformance, crash recovery, and the deploy loop.
- [`upstream.md`](./upstream.md) — contributor policy: how a file adapted from
  alchemy is linked to its pinned upstream source and refreshed.

Every file under `snippets/` is a real TypeScript module, and every TypeScript
fence in `../README.md` and `*.md` names the module it renders — the whole file,
or one `// #region`. `pnpm check:snippets` typechecks the modules against the
package source, and `pnpm check:docs` compares each fence with its module, so a
signature change fails the gate instead of leaving a stale example in the docs.
After an intentional edit, `pnpm docs:sync` rewrites the fences from their
modules. A fence that cannot compile carries `no-check <reason>`; a `src/`
comment carries no code at all, only the module that shows it.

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
- [`snippets/agent-platform.ts`](./snippets/agent-platform.ts) — the platform
  module: `CloudflareAgentPlatform` and `RivetAgentPlatform` behind one
  `ChatPlatformOf` type, plus `MemoryAgentPlatform` for the test.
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
- [`snippets/sandbox-env.ts`](./snippets/sandbox-env.ts) — the conversation's
  `ExecutionEnv` through one provider module: a portable image, the `idle`
  policy, `Workspace.env`, and the definition that runs tools in it.
- [`snippets/sandbox-daytona.ts`](./snippets/sandbox-daytona.ts) — the same
  image and policy on Daytona, the only module the provider swap replaces.
- [`snippets/sandbox-memory.ts`](./snippets/sandbox-memory.ts) — the in-process
  provider, so the same workspace runs without credentials.
