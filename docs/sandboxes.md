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
of deriving a second one.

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
import * as E2B from "@alchemy.run/e2b";
import { Agent, Models } from "@potion.run/pi-alchemy";
import { workspace } from "@potion.run/pi-alchemy/E2B";
import * as Effect from "effect/Effect";

/** The workspace root inside the sandbox: the `user` account's own directory. */
const WORKSPACE = "/home/user/workspace";

/** The image every conversation boots from. */
export const WorkspaceTemplate = E2B.Template("CodingWorkspace", {
  image: "node:22-bookworm",
  // The build runs as root and hands the sandbox to `user`, so the workspace
  // has to be created for that account.
  run: [`install -d -o user -g user ${WORKSPACE}`],
});

/**
 * The provider module: the image, the idle policy, and the stack layers behind
 * one value. Swapping providers replaces this value; the definition, the
 * Worker, the tools, and the client do not change.
 */
export const Workspace = workspace(WorkspaceTemplate, {
  idle: { after: "15 minutes", action: "suspend" },
  cwd: WORKSPACE,
});

/** The Worker init: the model catalog and the conversation's environment. */
export const codingAgent = Effect.gen(function* () {
  const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
  const env = yield* Workspace.env;

  const model = { provider: "openai", modelId: "gpt-6-luna" } as const;
  const agent = Workspace.cwd === undefined ? { model } : { model, cwd: Workspace.cwd };

  return Agent.define("Coder", { models, env, agent });
});
```

`Workspace.env` is the definition's `env`: it resolves the provider binding in
the Worker init, captures the alchemy runtime, and provides the provider's HTTP
layer, so the Worker names neither. `Workspace.providers` is the stack layer;
the composition root merges it beside `Cloudflare.providers()` or
`Rivet.providers()`. `Workspace.cwd` is the definition's `agent.cwd`, so no app
file repeats the provider's home path. A construction failure is a defect; a
sandbox that cannot answer a call fails through the environment's own
`FileError`/`ExecutionError`.

The coding-agent example is the complete composition: an E2B template, an
`idle` policy, a platform declaration, and a workspace read served by the
object. See [`examples/coding-agent`](../examples/coding-agent).

## Swap the provider

Replace the module that calls `workspace`; the definition, the Worker, the
tools, the workspace route, and the client do not change. On Daytona the same
policy lowers to a snapshot and Daytona's create options:

```typescript docs/snippets/sandbox-daytona.ts
import * as Daytona from "@alchemy.run/daytona";
import * as Dockerfile from "@alchemy.run/docker/Dockerfile";
import { workspace } from "@potion.run/pi-alchemy/Daytona";

/** The same image, lowered to a Daytona snapshot. */
export const WorkspaceSnapshot = Daytona.Snapshot("CodingWorkspace", {
  dockerfile: Dockerfile.inline`
    FROM node:22-bookworm
    RUN install -d -o daytona -g daytona /home/daytona/workspace
  `,
  sandboxClass: "container",
});

/**
 * The Daytona provider module. Replacing the E2B value with this one is the
 * whole swap; the stack merges `Workspace.providers` in either case.
 */
export const Workspace = workspace(WorkspaceSnapshot, {
  idle: { after: "15 minutes", action: "suspend" },
  cwd: "/home/daytona/workspace",
});
```

Merge that module's `providers` instead of E2B's in the composition root. Both
providers honor `suspend` and `delete`; a platform-specific knob goes through
`options.create`, and the provider's own options (`home` on E2B, `name` on
Daytona) stay on the provider module. An app that already owns the provider
client can pass `options.client` instead of the binding; that is also how the
adapter tests exercise the policy mapping without credentials.

The lower-level `envOf(sandboxes, options)` stays available for a host that
builds the client itself. It returns the same `SandboxEnv` the provider module
does, so `sandboxOf`/`kill` work either way.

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
- **The workspace is host state, not conversation state.** Serve a file read
  from the object's own route, and keep the agent's transcript on `AgentApi`.
  Do not add a second model-facing wire for files.

## Testing

The credential-free gate drives the same `ExecutionEnv` over a local
`NodeExecutionEnv`; the real provider path is `pnpm test:e2e` with
`E2B_API_KEY` and `DAYTONA_API_KEY`. The e2e suite runs the environment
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
