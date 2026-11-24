import type { Conversation, Harness, HarnessOptions } from "@earendil-works/pi-durable";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { AgentRequestError, AgentStartError } from "./Errors.ts";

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
  readonly acquire: (config: AgentConfig) => Effect.Effect<RunningAgent, AgentStartError>;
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
