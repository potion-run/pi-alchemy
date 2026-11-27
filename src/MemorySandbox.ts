import type { ConversationId } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { SandboxEnvError } from "./Errors.ts";
import type { ConversationSandbox, SandboxEnvTarget, SandboxWorkspace } from "./Sandbox.ts";

/** What `MemorySandbox.workspace` accepts: the directory its conversations start in. */
export interface MemorySandboxOptions {
  /** The workspace directory every conversation starts in. Default: `process.cwd()`. */
  readonly cwd?: string;
}

/**
 * The in-process provider: one `NodeExecutionEnv` per conversation, no
 * isolation, no credentials. Use it in tests, and in an in-process run of an
 * agent whose provider is normally a hosted sandbox.
 *
 * It is the real local file system and process environment, so the same
 * `ExecutionEnv` contract the hosted providers implement applies. Nothing is
 * persisted beyond the process, and every conversation shares the directory
 * it was given: killing one forgets its environment, but not its files. Only a
 * conversation this process has opened reports itself from `existing`.
 */
export const workspace = (
  options: MemorySandboxOptions = {},
): SandboxWorkspace<Layer.Layer<never>, never> => {
  const defaultCwd = options.cwd ?? process.cwd();
  const environments = new Map<ConversationId, NodeExecutionEnv>();

  const open = (conversationId: ConversationId, cwd: string): NodeExecutionEnv => {
    const existing = environments.get(conversationId);

    if (existing !== undefined) return existing;

    const created = new NodeExecutionEnv({ cwd });

    environments.set(conversationId, created);

    return created;
  };

  const kill = (conversationId: ConversationId): Effect.Effect<void, SandboxEnvError> =>
    Effect.sync(() => {
      environments.delete(conversationId);
    });

  const sandboxOf = (conversationId: ConversationId): Effect.Effect<ConversationSandbox> =>
    Effect.succeed({
      sandboxId: `memory:${conversationId}`,
      kill: kill(conversationId),
    });

  const existing = (
    conversationId: ConversationId,
  ): Effect.Effect<Option.Option<ConversationSandbox>, SandboxEnvError> =>
    Effect.sync(() =>
      environments.has(conversationId)
        ? Option.some({ sandboxId: `memory:${conversationId}`, kill: kill(conversationId) })
        : Option.none(),
    );

  const env = (target: SandboxEnvTarget): Promise<NodeExecutionEnv> =>
    Promise.resolve(open(target.conversationId, target.cwd ?? defaultCwd));

  return {
    env: Effect.succeed(Object.assign(env, { existing, sandboxOf, kill })),
    providers: Layer.empty,
    cwd: options.cwd,
  };
};
