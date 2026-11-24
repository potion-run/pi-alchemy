# Documentation

The package's contract lives in [`../README.md`](../README.md) and the vocabulary
in [`../GLOSSARY.md`](../GLOSSARY.md). This directory holds the consumer testing
guide and the snippets it references.

Every file under `snippets/` is a real TypeScript module. `pnpm check:snippets`
typechecks them against the package source, so a function signature that changes
fails the gate instead of leaving a stale example in the docs.

- [`testing.md`](./testing.md) — how to test an agent: real Harness, scripted
  models, stories, host conformance, and failpoints.
- [`snippets/hello-agent.ts`](./snippets/hello-agent.ts) — a credential-free
  definition, host, and ask.
- [`snippets/testing.ts`](./snippets/testing.ts) — an `AgentStory` with history.
- [`snippets/scripted-model.ts`](./snippets/scripted-model.ts) — inspecting a
  scripted catalog.
- [`snippets/host-conformance.ts`](./snippets/host-conformance.ts) — registering
  the host contract with a test runner.
