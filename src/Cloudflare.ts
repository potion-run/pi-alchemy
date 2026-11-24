import type { DurableObjectSqliteStorage } from "@earendil-works/chord/sqlite/cloudflare";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { AgentDefinition } from "./Agent.ts";
import {
  agentAlarm,
  agentHostLayer,
  type AgentConfig,
  type AgentHost,
  type AgentHostPlatform,
} from "./AgentHost.ts";
import { agentSession, type AgentSession, type AgentSessionOptions } from "./AgentSession.ts";
import { AgentHostConflict, AgentRequestError, AgentStartError } from "./Errors.ts";
import { toAgentConfig } from "./PiDurable.ts";

/** The parts of a SQLite-backed Durable Object this host uses, typed structurally. */
export interface AgentObjectState {
  readonly storage: DurableObjectSqliteStorage & {
    setAlarm(time: number): Promise<void>;
    // oxlint-disable-next-line enfect/prefer-option-over-null -- `getAlarm()` is the platform's native contract, where `null` means unset; wrapping it in `Option` here would not change what the object returns.
    getAlarm(): Promise<number | null>;
    deleteAlarm(): Promise<void>;
  };
  /** The platform's reset, called when an alarm write fails so the object can restart. */
  abort?(reason?: string): void;
}

/** Alchemy's Effect-native view of the same object: the native state under `raw`. */
export interface EffectNativeAgentObjectState {
  readonly raw: AgentObjectState;
}

/** The states `CloudflareHost` and `CloudflareAlarm` accept. */
export type CloudflareObjectState = AgentObjectState | EffectNativeAgentObjectState;

const nativeState = (state: CloudflareObjectState): AgentObjectState =>
  "raw" in state ? state.raw : state;

const alarmError = (cause: unknown) =>
  AgentRequestError.make({
    message:
      "The Cloudflare agent could not arm its alarm. The Durable Object's `setAlarm` or `deleteAlarm` rejected. Fix: let the object reset and restart, so `onWake` arms it again from the committed wake state.",
    cause,
  });

const wakeError = (cause: unknown) =>
  AgentRequestError.make({
    message:
      "The Cloudflare agent could not read its wake state. The Harness is closed or failed. Fix: reopen the agent with a host whose scope is still open, and do not arm or resume after the Harness closes.",
    cause,
  });

const resumeError = (cause: unknown) =>
  AgentRequestError.make({
    message:
      "The Cloudflare agent could not resume its Harness. The Harness is closed or failed. Fix: let the object reset and reopen it with `CloudflareHost`; do not call `resume()` after the host's scope closed.",
    cause,
  });

const startError = (what: string, cause: unknown) =>
  AgentStartError.make({
    message: `The Cloudflare agent ${what}. The Durable Object's SQLite storage rejected it. Fix: declare the object under a SQLite-backed class (\`new_sqlite_classes\` in its migration) and open it with a valid \`models\` from \`PiDurable({ models })\`.`,
    cause,
  });

const missingHostError = () =>
  AgentStartError.make({
    message:
      "The Cloudflare alarm found no host for this Durable Object. `CloudflareHost(ctx)` was never built or its scope closed, so the alarm has no Harness to resume. Fix: build `CloudflareHost(ctx)` once in the Durable Object constructor and keep its scope for the object's lifetime.",
    cause: new Error("No CloudflareHost memo for this Durable Object state"),
  });

const closedHostError = () =>
  AgentStartError.make({
    message:
      "The Cloudflare host is closed for this Durable Object. Its scope owns the Harness, so no new Harness can open after the scope closes. Fix: build `CloudflareHost(ctx)` once in the Durable Object constructor and keep its scope for the object's lifetime; do not acquire after the layer's scope closes.",
    cause: new Error("The CloudflareHost memo is closed for this Durable Object state"),
  });

const closedRequestError = () =>
  AgentRequestError.make({
    message:
      "The Cloudflare host is closed for this Durable Object. Its scope owns the Harness, so arming a wake after the scope closes would write an alarm for work that cannot run. Fix: build `CloudflareHost(ctx)` once in the Durable Object constructor and keep its scope for the object's lifetime.",
    cause: new Error("The CloudflareHost memo is closed for this Durable Object state"),
  });

/**
 * The Cloudflare half of a hosted agent: the object's SQLite storage, its
 * single alarm, and the reset that recovers a failed Harness. The shared host
 * kernel (`agentHostLayer`) owns everything else.
 */
const cloudflarePlatform = (input: CloudflareObjectState): AgentHostPlatform => {
  const state = nativeState(input);

  return {
    kind: "cloudflare",
    openStorage: () => openDurableObjectSqliteStorage(state.storage),
    alarm: {
      set: (at) => state.storage.setAlarm(at),
      get: () => state.storage.getAlarm(),
      delete: () => state.storage.deleteAlarm(),
      abort: (reason) => state.abort?.(reason),
    },
    errors: {
      start: startError,
      alarm: alarmError,
      wake: wakeError,
      resume: resumeError,
      missing: missingHostError,
      closedHost: closedHostError,
      closedRequest: closedRequestError,
    },
  };
};

/**
 * `AgentHost` over one Durable Object's SQLite storage.
 *
 * The object id is the conversation id, so the host opens `root`. The host
 * memoizes one Harness for the layer's lifetime, arms the object's single alarm
 * from `onWake`, and closes the Harness when the layer's scope closes.
 *
 * ```typescript
 * const layer = CloudflareHost(ctx);
 * ```
 */
export const CloudflareHost = (
  state: CloudflareObjectState,
): Layer.Layer<AgentHost, AgentStartError> =>
  agentHostLayer(nativeState(state), cloudflarePlatform(state));

/** One open agent on a Durable Object, and the object's alarm handler. */
export type CloudflareAgentSession = AgentSession;

/**
 * The whole Cloudflare host ceremony in one scoped effect: build
 * `CloudflareHost(ctx)` once, acquire the agent, arm the object's alarm from
 * the committed wake, and keep the scope that owns the Harness for the
 * object's lifetime.
 *
 * A Durable Object opens it in `blockConcurrencyWhile`, with a scope it keeps:
 *
 * ```typescript
 * export class Session extends DurableObject<Env> {
 *   readonly #scope = Scope.makeUnsafe();
 *   readonly #session = this.ctx.blockConcurrencyWhile(() =>
 *     Effect.runPromise(
 *       CloudflareAgentSession(this.ctx, config).pipe(Scope.provide(this.#scope)),
 *     ),
 *   );
 *
 *   async alarm(): Promise<void> {
 *     await Effect.runPromise(Effect.flatMap(Effect.promise(() => this.#session), (s) => s.alarm));
 *   }
 * }
 * ```
 *
 * The app still owns the Durable Object class, its `main` module, and any
 * WebSocket or HTTP surface; this helper owns only the storage, the Harness,
 * and the single alarm.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the state and config are the resource this helper opens, as `CloudflareHost(state)`; a pipeable form would have no self to pipe.
export const CloudflareAgentSession = (
  state: CloudflareObjectState,
  config: AgentDefinition | AgentConfig,
  options: AgentSessionOptions = {},
) => agentSession(nativeState(state), cloudflarePlatform(state), config, options);

/**
 * What a Durable Object's `alarm()` handler delegates to: re-arm from the
 * memoized host's current wake, then resume work a lost instance left behind.
 *
 * ```typescript
 * // Build `CloudflareHost(ctx)` once in the constructor, so its scope owns the
 * // Harness for the whole object lifetime.
 * async alarm(): Promise<void> {
 *   await Effect.runPromise(CloudflareAlarm(ctx, config));
 * }
 * ```
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- `CloudflareAlarm` takes the platform state and the agent config together from a Durable Object's `alarm()`; a pipeable curried form would invent a calling convention the platform does not use.
export const CloudflareAlarm = (
  input: CloudflareObjectState,
  config: AgentDefinition | AgentConfig,
): Effect.Effect<void, AgentStartError | AgentHostConflict | AgentRequestError> =>
  agentAlarm(nativeState(input), cloudflarePlatform(input), toAgentConfig(config));
