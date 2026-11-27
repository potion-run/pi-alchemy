import type { Context as PiContext } from "@earendil-works/chord/context";
import type { ConversationId, EnvTarget } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type { SandboxEnvError } from "./Errors.ts";

/**
 * What a provider does with an idle sandbox.
 *
 * `suspend` stops the compute and keeps the disk, so the next use resumes the
 * same files; `delete` removes the sandbox, and the next use creates a new one
 * from the base. The providers spell these differently (E2B pauses with a
 * disk-only snapshot; Daytona stops, then deletes), but the promise is the
 * same, so an app states it once.
 */
export interface SandboxIdlePolicy {
  /** How long the sandbox may sit idle before the provider acts. */
  readonly after: Duration.Input;
  /** What the provider does with it. */
  readonly action: "suspend" | "delete";
}

/** What an app can ask of any sandbox provider, without naming one. */
export interface SandboxPolicy {
  /**
   * The idle rule. Omit it to leave the provider's own default in place; set
   * it to make an idle conversation keep its disk (`suspend`) or lose it
   * (`delete`).
   */
  readonly idle?: SandboxIdlePolicy;
  /**
   * The definition's working directory. A relative value resolves against the
   * provider's sandbox home, so it survives a provider swap; leave it out to
   * use the provider's own working directory.
   */
  readonly cwd?: string;
}

/** One conversation's sandbox: its identity, and a kill that drops the memo. */
export interface ConversationSandbox {
  readonly sandboxId: string;
  /** Kill it; a later `env` call creates a new one. Succeeds when it is already gone. */
  readonly kill: Effect.Effect<void, SandboxEnvError>;
}

/**
 * What the Harness tells an environment about the conversation it serves.
 * `read` is optional because an adapter is also called directly by tests; the
 * Harness always passes it, and a sandbox reads files from the sandbox.
 */
export type SandboxEnvTarget = Omit<EnvTarget, "read"> & {
  readonly read?: EnvTarget["read"];
};

/**
 * The conversation's environment, as `PiDurable({ env })` accepts it, plus the
 * sandbox lifecycle every provider implements: `sandboxOf` for identity and
 * `kill` for a reset. Both adapters return this shape, so an app route reads
 * and resets a workspace without naming the provider.
 */
export type SandboxEnv = ((
  target: SandboxEnvTarget,
  context: PiContext,
) => Promise<ExecutionEnv>) & {
  /** The conversation's sandbox, opened (or resumed) when it has none yet. */
  readonly sandboxOf: (
    conversationId: ConversationId,
  ) => Effect.Effect<ConversationSandbox, SandboxEnvError>;
  /** Kill the conversation's sandbox and forget it, so the next `env` call creates a new one. */
  readonly kill: (conversationId: ConversationId) => Effect.Effect<void, SandboxEnvError>;
};

/**
 * One provider's answer to "where do this conversation's files and shell live?".
 *
 * The provider module builds it once from a policy and its own base resource;
 * the Worker yields `env` and uses `cwd`, and the stack merges `providers`.
 * Swapping providers is replacing the module that produced this value.
 *
 * `Providers` is the provider's stack layer, typed exactly as it returns it,
 * and `R` is the ambient runtime the provider binds its client from
 * (`alchemy`'s `RuntimeContext`). Both are inferred from the factory, so the
 * app never names either.
 */
export interface SandboxWorkspace<Providers = Layer.Layer<never>, R = never> {
  /**
   * The environment the definition runs tools in. Construction cannot fail: a
   * misconfigured base or an unusable provider client is a defect, while a
   * sandbox that cannot answer a file or command call fails through the
   * environment's own `FileError`/`ExecutionError`.
   */
  readonly env: Effect.Effect<SandboxEnv, never, R>;
  /**
   * The provider's stack layer, typed exactly as the provider returns it. The
   * composition root merges it beside the platform's providers; nothing else
   * reads it, so the app never names its output or requirements.
   */
  readonly providers: Providers;
  /** The definition's `agent.cwd`; the provider's own working directory when absent. */
  // oxlint-disable-next-line enfect/prefer-option-over-null -- `agent.cwd` is an optional string in pi-durable; wrapping it in `Option` would make every definition unwrap a value it takes directly.
  readonly cwd: string | undefined;
}
