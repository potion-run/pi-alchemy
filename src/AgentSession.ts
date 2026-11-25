import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { agentAlarm, agentHostLayer, type AgentHostPlatform } from "./AgentHost.ts";
import type { AgentHostConflict, AgentRequestError, AgentStartError } from "./Errors.ts";
import { PiDurable, toAgentConfig, type AgentHandle, type PiDurableInput } from "./PiDurable.ts";

/** One open agent on a platform instance, and the instance's alarm handler. */
export interface AgentSession {
  /** The typed agent handle; one per host, shared by every call. */
  readonly agent: AgentHandle;
  /** Re-arm from the committed wake and resume work a lost instance left. */
  readonly alarm: Effect.Effect<void, AgentStartError | AgentHostConflict | AgentRequestError>;
  /** Close the Harness; the layer's scope also closes it. */
  readonly close: Effect.Effect<void, AgentRequestError>;
}

/** What opening a session may add to the platform's own wiring. */
export interface AgentSessionOptions {
  /**
   * Built once, inside the session's scope, before the Harness opens. Compose
   * the graph yourself: `bridge.layer.pipe(Layer.provide(Handlers))`. A
   * toolkit bridge captures its services at build time, so it must be built in
   * the scope that owns the Harness rather than the caller's.
   */
  readonly provide?: Layer.Layer<never>;
}

/**
 * The whole platform-instance ceremony in one scoped effect: build
 * `agentHostLayer(key, platform)`, acquire the agent, arm the instance's alarm
 * from the committed wake, and keep the scope that owns the Harness for the
 * instance's lifetime.
 *
 * `key` is the platform's instance state (a Durable Object's `ctx`, an actor's
 * `DurableObjectState`), so `agentSession` and `agentAlarm` share one Harness
 * and one alarm register.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the instance key, its platform, and the config are the whole input; a pipeable form would pick one arbitrarily.
export const agentSession = <Key extends object>(
  key: Key,
  platform: AgentHostPlatform,
  input: PiDurableInput,
  options: AgentSessionOptions = {},
): Effect.Effect<
  AgentSession,
  AgentStartError | AgentHostConflict | AgentRequestError,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const config = toAgentConfig(input);
    const provided = options.provide;

    if (provided !== undefined) yield* Layer.buildWithScope(provided, scope);

    const context = yield* Layer.buildWithScope(agentHostLayer(key, platform), scope);
    const agent = yield* PiDurable(config).pipe(Effect.provideContext(context));
    const alarm = agentAlarm(key, platform, config);

    // Arm before returning: a call can start work as soon as the agent is
    // reachable, and the host's `onWake` runs after that commit.
    yield* alarm;

    return { agent, alarm, close: agent.close };
  }).pipe(Effect.withSpan("AgentSession.open"));
