import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EnvTarget } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import {
  agentAlarm,
  agentHostLayer,
  type AgentConfig,
  type AgentHostPlatform,
} from "./AgentHost.ts";
import { AgentRequestError, type AgentHostConflict, type AgentStartError } from "./Errors.ts";
import { PiDurable, toAgentConfig, type AgentHandle, type PiDurableInput } from "./PiDurable.ts";

/** One open agent on a platform instance, and the instance's alarm handler. */
export interface AgentSession {
  /** The typed agent handle; one per host, shared by every call. */
  readonly agent: AgentHandle;
  /** Re-arm from the committed wake and resume work a lost instance left. */
  readonly alarm: Effect.Effect<void, AgentStartError | AgentHostConflict | AgentRequestError>;
  /** Close the Harness; the layer's scope also closes it. */
  readonly close: Effect.Effect<void, AgentRequestError>;
  /**
   * The conversation's environment, built from the definition's `env` with
   * this session's conversation id, cwd, and Harness as its reader. `None`
   * when the definition has no `env`.
   */
  readonly environment: Effect.Effect<Option.Option<ExecutionEnv>, AgentRequestError>;
}

/**
 * The conversation's environment, built from the definition's `env` with the
 * session's conversation id, cwd, and Harness as its reader.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the agent and its config are the whole input; a pipeable form would pick one arbitrarily.
export const agentEnvironment = (
  agent: AgentHandle,
  config: AgentConfig,
): Effect.Effect<Option.Option<ExecutionEnv>, AgentRequestError> =>
  Effect.gen(function* () {
    const open = config.env;

    if (open === undefined) return Option.none();

    const cwd = config.agent?.cwd;

    const target: EnvTarget =
      cwd === undefined || cwd === null
        ? { conversationId: agent.conversationId, read: agent.harness }
        : { conversationId: agent.conversationId, read: agent.harness, cwd };

    const opened = yield* Effect.tryPromise({
      try: () => Promise.resolve(open(target, BACKGROUND_CONTEXT)),
      catch: (cause) =>
        AgentRequestError.make({
          message: `The conversation's environment could not be opened. The definition's \`env\` rejected it. Fix: check the sandbox provider's configuration and credentials, then retry; the conversation remains readable.`,
          cause,
        }),
    });

    return opened === undefined ? Option.none() : Option.some(opened);
  });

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

    const environment = agentEnvironment(agent, config);

    return { agent, alarm, close: agent.close, environment };
  }).pipe(Effect.withSpan("AgentSession.open"));
