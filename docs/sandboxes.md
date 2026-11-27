# Sandboxes

A sandbox is the conversation's files and shell, not the object's. The agent's
`read`, `write`, `edit`, and `bash` tools run in it, and a workspace panel can
read the same files without waking the model.

## One environment per definition

The definition's `env` builds a pi-durable `ExecutionEnv`:

```text
conversation -> env(target, context) -> ExecutionEnv -> the agent's tools
```

`Agent.define({ env })` owns that function; the host calls it with the
conversation id, the configured `cwd`, and the session's Harness as `read`.
`AgentSession.environment` opens that `env` for the same conversation (an
`Option<ExecutionEnv>`; `None` when the definition has no `env`), so an
app-owned route reads the files through the environment the agent uses instead
of deriving a second one. A read that must not create anything asks
`SandboxEnv.existing(conversationId)` first; it answers from the same lookup
`env` uses and opens nothing.

`E2B` and `Daytona` are peers. Both build the environment through one provider
module, `workspace(base, policy)`, which returns `{ env, providers, cwd }`. The
adapter keeps one sandbox per conversation: it stamps the conversation id,
resumes the sandbox it finds, and only creates one when the conversation has
none. The sandbox outlives the process; a paused, stopped, or archived sandbox
is resumed on the next use, and the lease is revalidated on every use (`envOf`
reconnects on E2B and runs Daytona's ensure-started check), so a sandbox that
changed state between calls is recovered.

## Compose a provider

The definition owns the environment; one provider module builds it:

```typescript docs/snippets/sandbox-env.ts
import { Agent, Models } from "@potion.run/pi-alchemy";
import { workspace } from "@potion.run/pi-alchemy/E2B";
import * as Effect from "effect/Effect";

/**
 * The provider module: the image and the idle policy behind one value. The E2B
 * provider lowers the image to a template and creates `cwd` for the sandbox
 * user, so no file names the provider's home path. A provider swap replaces
 * this value; the definition, the Worker, the tools, and the client do not
 * change.
 */
export const Workspace = workspace(
  { image: "node:22-bookworm" },
  { idle: { after: "15 minutes", action: "suspend" }, cwd: "workspace" },
);

/** The Worker init: the model catalog and the conversation's environment. */
export const codingAgent = Effect.gen(function* () {
  const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
  const env = yield* Workspace.env;

  const model = { provider: "openai", modelId: "gpt-6-luna" } as const;
  const agent = Workspace.cwd === undefined ? { model } : { model, cwd: Workspace.cwd };

  return Agent.define("Coder", { models, env, agent });
});
```

The base is a portable `SandboxImage`: exactly one of `image` or `dockerfile`,
optional `run` build steps, and an optional logical `name`. The provider lowers
it (an E2B template, a Daytona snapshot) and appends the step that creates the
policy `cwd` for the sandbox user, so neither the app nor the module repeats the
provider's home path. A provider resource (`E2B.Template`, `Daytona.Snapshot`)
is still accepted when the app needs platform-specific build options; it owns
its own filesystem, so it must create `cwd` itself.

`Workspace.env` is the definition's `env`: it resolves the provider binding in
the Worker init, captures the alchemy runtime, and provides the provider's HTTP
layer, so the Worker names neither. `Workspace.providers` is the stack layer;
the composition root merges it beside `Cloudflare.providers()` or
`Rivet.providers()`. `Workspace.cwd` is the definition's `agent.cwd`. A
construction failure is a defect; a sandbox that cannot answer a call fails
through the environment's own `FileError`/`ExecutionError`.

The coding-agent example is the complete composition: a portable image, an
`idle` policy, a platform declaration, and a workspace read served by the
object. See [`examples/coding-agent`](../examples/coding-agent).

## Swap the provider

Replace the module that calls `workspace`; the definition, the Worker, the
tools, the workspace route, and the client do not change. On Daytona the same
image and policy sit behind a different import:

```typescript docs/snippets/sandbox-daytona.ts
import { workspace } from "@potion.run/pi-alchemy/Daytona";

/**
 * The Daytona provider module. The image and the policy are identical to the
 * E2B snippet; only the import changes. Daytona lowers the image to a snapshot
 * (an inline Dockerfile once the policy adds build steps) and creates `cwd`
 * for the sandbox user.
 */
export const Workspace = workspace(
  { image: "node:22-bookworm" },
  { idle: { after: "15 minutes", action: "suspend" }, cwd: "workspace" },
);
```

The provider lowers the image: an `image` with build steps becomes an E2B
template or a Daytona inline Dockerfile, and an `image` with none is pulled
directly. A Dockerfile _path_ cannot take appended steps on Daytona, so that
combination fails with `SandboxCapabilityError` instead of building something
different. A platform-specific knob goes through `options.create`, and the
provider's own options (`home` on E2B, `name` on Daytona) stay on the provider
module. An app that already owns the provider client can pass `options.client`
instead of the binding; that is also how the adapter tests exercise the policy
mapping without credentials.

Merge the module's `providers` in the composition root. The lower-level
`envOf(sandboxes, options)` stays available for a host that builds the client
itself; it returns the same `SandboxEnv` the provider module does, so
`sandboxOf`/`kill` work either way.

## In process

`/MemorySandbox` is the credential-free peer: one real `NodeExecutionEnv` per
conversation, no isolation, no persistence beyond the process. Its `kill`
forgets the environment and leaves the directory it was given. Tests use it
through the same `Workspace.env`/`cwd` shape as a hosted provider, so the
definition, the tools, and an app-owned workspace route run without a key.

```typescript docs/snippets/sandbox-memory.ts
import { workspace } from "@potion.run/pi-alchemy/MemorySandbox";

/**
 * The in-process provider: one real `NodeExecutionEnv` per conversation, no
 * credentials and no isolation. The same definition, tools, and workspace route
 * run against it in a test or a local experiment; `kill` forgets the
 * environment but leaves the directory it was given.
 */
export const Workspace = workspace({ cwd: "/tmp/pi-workspace" });
```

It is for tests and in-process experiments, not a deployment target. The
coding-agent example's `pnpm dev:local` runs the real Worker handler and the
Foldkit page over it, with a local model that writes each prompt through the
`write` tool.

## Policy

| Field            | What it does                                                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `idle.after`     | How long the sandbox may sit idle before the provider acts. E2B receives seconds, Daytona minutes.                                  |
| `idle.action`    | `suspend` stops the compute and keeps the disk; `delete` removes the sandbox. Omit `idle` to leave the provider's default in place. |
| `cwd`            | The definition's working directory. A relative value resolves against the provider's sandbox home, so it survives a swap.           |
| `options.create` | The provider's own create options; an explicit field wins over the policy-derived ones.                                             |
| `options.client` | An existing provider client, for a host that owns one (and for tests); the binding and its HTTP layer are not read.                 |

The mapping the providers apply:

| Policy                   | E2B                                          | Daytona                                      |
| ------------------------ | -------------------------------------------- | -------------------------------------------- |
| `idle.action: "suspend"` | `timeout` + `autoPause`, disk-only snapshot  | `autoStopInterval`                           |
| `idle.action: "delete"`  | `timeout`, no `autoPause` (killed at expiry) | `autoStopInterval` + `autoDeleteInterval: 0` |

## Lifecycle

- **The conversation owns the sandbox.** A restart or a Durable Object wake
  joins the same files; it does not boot a second sandbox. E2B finds it by
  `metadata[CONVERSATION_METADATA_KEY]` (the exported `pi.conversation` key);
  Daytona finds it by name, `<prefix>-<conversationId>`.
- **Closing the environment kills nothing.** `ExecutionEnv.cleanup` removes the
  temporary files the environment created; it never deletes the sandbox. An
  idle sandbox follows `idle.action`: `suspend` keeps the disk and the next use
  resumes it, and `delete` removes it, so the next use starts from the base
  again.
- **A fork gets a new sandbox.** The conversation id is the key, so a forked
  conversation starts from the template, not from the parent's files. Copy
  files into a fork first if it needs the parent's workspace.
- **The environment can kill the sandbox.** `env.sandboxOf(conversationId)`
  returns `{ sandboxId, kill }`, opening or resuming the conversation's sandbox
  when it has none. `env.kill(conversationId)` kills it and forgets the memo, so
  the next `env` call creates a new sandbox; killing one that is already gone
  succeeds. E2B lists the running or paused sandboxes by
  `metadata[CONVERSATION_METADATA_KEY]` and kills every match; Daytona deletes
  the deterministic name, `<prefix>-<conversationId>`. A fork still gets its own
  sandbox, because the conversation id is the key.
- **A read can ask without creating.** `env.existing(conversationId)` uses the
  same lookup `env` uses and never creates one: `Some` when the next use would
  join the conversation's sandbox, `None` when it would start from the image. A
  file-tree route calls it first, so browsing does not boot compute, and a
  workspace that expired reports itself instead of being silently replaced by
  an empty one. Only `env` and `sandboxOf` open a sandbox.
- **The workspace is host state, not conversation state.** Serve a file read
  from the object's own route, and keep the agent's transcript on `AgentApi`.
  Do not add a second model-facing wire for files.

## Testing

The credential-free gate drives the same `ExecutionEnv` through
`/MemorySandbox` over a real local `NodeExecutionEnv`; the real provider path is
`pnpm test:e2e` with `E2B_API_KEY` and `DAYTONA_API_KEY`. The e2e suite runs the environment
conformance contract and the one-sandbox-per-conversation guarantee against
both providers; neither has an emulator. The provider module's policy mapping
is unit-tested over a fake client passed as `options.client`, so a policy change
fails without a credential.

## Read next

- [`examples/coding-agent`](../examples/coding-agent) — the complete E2B path,
  one `src/sandbox.ts` module, and the Daytona swap.
- [`docs/reference.md`](./reference.md#sandboxes) — the sandbox exports and
  their optional peers.
- [`docs/testing.md`](./testing.md) — the local and provider test ladders.
