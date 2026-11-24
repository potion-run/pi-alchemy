import type { Conversation, Harness, HarnessOptions } from "@earendil-works/pi-durable";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AgentHostConflict, type AgentRequestError, type AgentStartError } from "./Errors.ts";

/** The identity of one `Agent.define` call, carried by the config its callers ask a host to serve. */
export interface AgentDefinitionRef {
  readonly agentName: string;
  /** Unique per definition; hosts compare this, never the config object. */
  readonly definitionId: symbol;
}

/**
 * What a platform needs to open one agent's Harness.
 *
 * A host instance serves exactly one conversation: a Durable Object, a Rivet
 * actor, or a test's layer is scoped to it. Storage is the platform's, so it
 * is not a field here; two agents in one process need two hosts.
 */
export interface AgentConfig {
  readonly models: HarnessOptions["models"];
  readonly registry: HarnessOptions["registry"];
  /** Run settings, read at each use by the Harness. */
  readonly settings?: HarnessOptions["settings"];
  /** Builds the conversation's environment (files, processes) at each use. */
  readonly env?: HarnessOptions["env"];
  /** Runs in every commit that creates or forks a conversation. */
  readonly conversationCreated?: HarnessOptions["conversationCreated"];
  /** Receives failures that do not fail the calling operation. */
  readonly onReport?: HarnessOptions["onReport"];
  /** Host-owned admission, phase, and tool telemetry; its propagation context joins the caller's trace. */
  readonly telemetry?: HarnessOptions["telemetry"];
  /** Present when the caller passed an `AgentDefinition`; hosts reject a second, different definition. */
  readonly definition?: AgentDefinitionRef;
}

/** One open Harness and the conversation it drives. */
export interface RunningAgent {
  readonly harness: Harness;
  readonly conversation: Conversation;
}

/** Which kind of process carries the agent. */
export type AgentHostKind = "memory" | "cloudflare" | "rivet";

/**
 * How agents are hosted: opened in this process, or by the platform object
 * that owns the conversation.
 *
 * `PiDurable(options)` consumes this service; `MemoryHost` provides it for
 * tests and local work, and the Cloudflare/Rivet layers provide it once their
 * alarms are wired. Implementations MUST cache one Harness per host: two
 * `PiDurable` calls on the same host share one conversation and its state.
 */
export interface AgentHostService {
  readonly kind: AgentHostKind;
  /** Open the conversation's Harness, or return the one this host already opened. */
  readonly acquire: (
    config: AgentConfig,
  ) => Effect.Effect<RunningAgent, AgentStartError | AgentHostConflict>;
  /**
   * Hand the current wake to the platform before a call that can start work.
   * A host with no running agent does nothing: arming never opens one.
   */
  readonly arm: Effect.Effect<void, AgentRequestError>;
}

/** The agent platform `PiDurable` requires. */
export class AgentHost extends Context.Service<AgentHost, AgentHostService>()(
  "@potion.run/pi-alchemy/AgentHost",
) {}

const servedLabel = (definition: Option.Option<AgentDefinitionRef>): string =>
  Option.match(definition, {
    onNone: () => "anonymous options",
    onSome: (ref) => `the agent "${ref.agentName}"`,
  });

const fixFor = (asked: Option.Option<AgentDefinitionRef>): string =>
  Option.match(asked, {
    onNone: () => "keep every caller on the host's first configuration",
    onSome: (ref) =>
      `provide a second host layer for "${ref.agentName}" (\`Layer.provide(Agent.layer(${ref.agentName}), MemoryHost())\`) or use a separate Durable Object/actor`,
  });

const conflictError = (
  hosted: Option.Option<AgentDefinitionRef>,
  asked: Option.Option<AgentDefinitionRef>,
): AgentHostConflict =>
  AgentHostConflict.make({
    message: `The host already serves ${servedLabel(hosted)}. It was asked to serve ${servedLabel(asked)}. One host opens one Harness, and its registry and settings are Harness-wide. Fix: ${fixFor(asked)}.`,
    cause: new Error(`Agent definition conflict: ${servedLabel(hosted)} vs ${servedLabel(asked)}`),
  });

/**
 * Whether a host may return the Harness it already opened for `asked`.
 *
 * Only the definition symbol is compared: models, registries, and callbacks
 * have no meaningful structural identity here. Anonymous callers keep the
 * legacy first-wins behavior when no definition was ever recorded.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- both arguments are the comparison; a pipeable form would make the hosted definition the `this`, not a value.
export const definitionConflict = (
  hosted: Option.Option<AgentDefinitionRef>,
  asked: Option.Option<AgentDefinitionRef>,
): Option.Option<AgentHostConflict> => {
  if (Option.isNone(hosted) && Option.isNone(asked)) return Option.none();

  if (
    Option.isSome(hosted) &&
    Option.isSome(asked) &&
    hosted.value.definitionId === asked.value.definitionId
  ) {
    return Option.none();
  }

  return Option.some(conflictError(hosted, asked));
};
