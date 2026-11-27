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

`E2B` and `Daytona` are peers. Both export `envOf(sandboxes, options)` and keep
one sandbox per conversation: the adapter stamps the conversation id, resumes
the sandbox it finds, and only creates one when the conversation has none. The
sandbox outlives the process; a paused, stopped, or archived sandbox is resumed
on the next use. `envOf` revalidates the conversation's lease on every use:
E2B `connect`s to the sandbox again, and Daytona runs its ensure-started check.

## Compose a provider

The Worker init supplies the provider client. The definition supplies the
environment; the platform supplies the conversation:

```typescript docs/snippets/sandbox-env.ts
import * as E2B from "@alchemy.run/e2b";
import { Agent, Models } from "@potion.run/pi-alchemy";
import {
  envOf as daytonaEnvOf,
  type SandboxClient as DaytonaSandboxClient,
} from "@potion.run/pi-alchemy/Daytona";
import {
  envOf as e2bEnvOf,
  type SandboxClient as E2BSandboxClient,
} from "@potion.run/pi-alchemy/E2B";
import * as Effect from "effect/Effect";

/** The workspace root inside the sandbox: the `user` account's own directory. */
const WORKSPACE = "/home/user/workspace";

/** The image every conversation boots from. */
export const WorkspaceTemplate = E2B.Template("CodingWorkspace", {
  image: "node:22-bookworm",
  // The build runs as root and hands the sandbox to `user`, so the workspace
  // has to be created for that account.
  run: ["install -d -o user -g user /home/user/workspace"],
});

/** One E2B sandbox per conversation, paused to disk when it idles. */
export const e2bEnv = (sandboxes: E2BSandboxClient) =>
  e2bEnvOf(sandboxes, {
    create: { timeout: 900, autoPause: true, autoPauseMemory: false },
  });

/** The same environment on Daytona; the definition never sees the provider. */
export const daytonaEnv = (sandboxes: DaytonaSandboxClient) =>
  daytonaEnvOf(sandboxes, { name: "coding" });

/** The Worker init: one sandbox client, one environment, one definition. */
export const codingAgent = Effect.gen(function* () {
  const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
  const sandboxes = yield* E2B.CreateSandbox(WorkspaceTemplate);
  const env = yield* e2bEnv(sandboxes).pipe(Effect.orDie);

  // `agent.cwd` is the one working directory: the host passes it to `env`.
  return Agent.define("Coder", {
    models,
    env,
    agent: { cwd: WORKSPACE },
  });
}).pipe(Effect.provide(E2B.CreateSandboxHttp));
```

`codingAgent` is the init: `E2B.CreateSandbox` builds the client, `envOf`
captures the alchemy runtime and returns the definition's `env`, and
`Agent.define` owns that value. The platform declaration then serves that
definition; `CloudflareAgentPlatform` or `RivetAgentPlatform` supplies the
conversation id the adapter keys on. `daytonaEnv` is the whole provider swap:
pass the `Daytona.CreateSandbox` client instead, and provide
`Daytona.CreateSandboxHttp` in the init instead of `E2B.CreateSandboxHttp`.
The definition, the tools, and the platform declaration do not change.

The coding-agent example is the complete composition: an E2B template, an
`autoPause` environment, a platform declaration, and a workspace read served by
the object. See [`examples/coding-agent`](../examples/coding-agent).

## Options

| Option                   | Provider | What it does                                                                                                                                                                             |
| ------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`                 | both     | Passed to the provider's create call. E2B merges `metadata["pi.conversation"]` and rejects that key in your metadata; Daytona owns the sandbox `name` and rejects it in `create`.        |
| `create.autoPause`       | E2B      | Pauses the sandbox when `timeout` expires instead of killing it. Without it, an idle conversation loses its files and the next use creates a fresh sandbox.                              |
| `create.autoPauseMemory` | E2B      | Defaults to `true` (memory and disk). `false` persists only the disk, so a resume cold-boots the sandbox.                                                                                |
| `cwd`                    | both     | Used when the definition names no `agent.cwd`, which the host passes as the target's `cwd`. A relative value resolves against `home` (E2B) or the sandbox's working directory (Daytona). |
| `home`                   | E2B      | What `~` expands to and the fallback for `cwd`; default `/home/user`. The adapter does not query the sandbox for it.                                                                     |
| `name`                   | Daytona  | Prefix for `<name>-<conversationId>`; default `pi`. Daytona sandbox names are unique per organization, so give each stack and stage its own prefix.                                      |

The definition's `agent.cwd` is passed to `env` as the target's `cwd`, and both
adapters prefer it; `options.cwd` only fills in when the definition names none.

## Lifecycle

- **The conversation owns the sandbox.** A restart or a Durable Object wake
  joins the same files; it does not boot a second sandbox. E2B finds it by
  `metadata[CONVERSATION_METADATA_KEY]` (the exported `pi.conversation` key);
  Daytona finds it by name, `<prefix>-<conversationId>`.
- **Closing the environment kills nothing.** `ExecutionEnv.cleanup` removes the
  temporary files the environment created; it never deletes the sandbox. E2B
  pauses instead of killing only when `create.autoPause` is set; with
  `autoPauseMemory: false` it keeps the disk and cold-boots on resume. Daytona
  leaves the lifetime to the `create` options, such as its autostop and
  auto-delete intervals.
- **A fork gets a new sandbox.** The conversation id is the key, so a forked
  conversation starts from the template, not from the parent's files. Copy
  files into a fork first if it needs the parent's workspace.
- **The environment can kill the sandbox.** `env.sandboxOf(conversationId)`
  returns `{ sandboxId, kill }`, opening or resuming the conversation's sandbox
  when it has none. `env.kill(conversationId)` kills it and forgets the memo, so
  the next `env` call creates a new sandbox; killing one that is already gone
  succeeds. E2B lists the running or paused sandboxes by
  `metadata[CONVERSATION_METADATA_KEY]` (the exported `pi.conversation` key) and
  kills every match; Daytona deletes the deterministic name,
  `<prefix>-<conversationId>`. A fork still gets its own sandbox, because the
  conversation id is the key.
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
