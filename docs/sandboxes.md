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
conversation id, the configured `cwd`, and the session's Harness as `read`. The
open `AgentSession` exposes the same value as `session.environment` (an
`Option<ExecutionEnv>`; `None` when the definition has no `env`), so an
app-owned route reads the files through the environment the agent uses instead
of deriving a second one.

`E2B` and `Daytona` are peers. Both export `envOf(sandboxes, options)` and keep
one sandbox per conversation: the adapter stamps the conversation id, resumes
the sandbox it finds, and only creates one when the conversation has none. The
sandbox outlives the process; a paused or stopped sandbox is resumed on the
next use.

## Compose a provider

The Worker init supplies the provider client. The definition supplies the
environment; the platform supplies the conversation:

```text
E2B.CreateSandbox / Daytona.CreateSandbox
        -> envOf(...)                    // definition env
        -> Agent.define({ env, ... })
        -> CloudflareAgentPlatform / RivetAgentPlatform
```

The coding-agent example is the complete composition: an E2B template, an
`autoPause` environment, a platform declaration, and a workspace read served by
the object. See [`examples/coding-agent`](../examples/coding-agent).

## Lifecycle

- **The conversation owns the sandbox.** A restart or a Durable Object wake
  joins the same files; it does not boot a second sandbox.
- **Closing the environment kills nothing.** `E2B` uses `autoPause` (and not
  `autoPauseMemory`) so the disk survives an idle object.
- **A fork gets a new sandbox.** The adapter keys the sandbox on the
  conversation id; copy files into a fork first if it needs the parent's
  workspace.
- **The workspace is host state, not conversation state.** Serve a file read
  from the object's own route, and keep the agent's transcript on `AgentApi`.
  Do not add a second model-facing wire for files.

## Testing

The credential-free gate drives the same `ExecutionEnv` over a local
`NodeExecutionEnv`; the real provider path is `pnpm test:e2e` with
`E2B_API_KEY` and `DAYTONA_API_KEY`. The e2e suite runs the environment
conformance contract and the one-sandbox-per-conversation guarantee against
both providers; neither has an emulator.

## Read next

- [`examples/coding-agent`](../examples/coding-agent) — the complete E2B path,
  and the provider swap to Daytona.
- [`docs/reference.md`](./reference.md#sandboxes) — the sandbox exports and
  their optional peers.
- [`docs/testing.md`](./testing.md) — the local and provider test ladders.
