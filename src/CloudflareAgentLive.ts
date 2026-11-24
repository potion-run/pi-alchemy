/**
 * The Cloudflare half of the agent's live-read transport: accept hibernatable
 * sockets with `ctx.acceptWebSocket`, keep them at the edge, and answer pings
 * with the runtime's auto-response pair. The transport itself is shared with
 * every host in `AgentLive.ts`.
 */
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import {
  hibernatingAgentLive as agentLive,
  type AgentLiveSockets,
  type HibernatingAgentLiveOptions,
} from "./AgentLive.ts";
import type { AgentHandle } from "./PiDurable.ts";

export type { HibernatingAgentLive, HibernatingAgentLiveOptions } from "./AgentLive.ts";

/** The native socket surface this adapter uses; a workerd `WebSocket` satisfies it. */
export interface RawWebSocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: Schema.Json): void;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- the native attachment API returns null for "no attachment"; Option cannot cross the platform call.
  deserializeAttachment(): Schema.Json | null;
}

/** The Durable Object state members hibernating WebSockets require. */
export interface CloudflareAgentLiveState {
  acceptWebSocket(socket: RawWebSocket, tags?: ReadonlyArray<string>): void;
  getWebSockets(tag?: string): ReadonlyArray<RawWebSocket>;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- the native auto-response API returns null for "unset".
  getWebSocketAutoResponse?(): { readonly request: string; readonly response: string } | null;
  setWebSocketAutoResponse?(
    // oxlint-disable-next-line enfect/prefer-option-over-null -- the native auto-response API uses null to clear.
    pair: { readonly request: string; readonly response: string } | null,
  ): void;
  waitUntil(promise: Promise<unknown>): void;
  abort?(reason?: string): void;
}

// SAFETY: a workerd Durable Object exposes `WebSocketPair` and its auto-response pair; this adapter only runs on that host.
const workerd = globalThis as typeof globalThis & {
  readonly WebSocketPair: new () => [RawWebSocket, RawWebSocket];
  readonly WebSocketRequestResponsePair?: new (
    request: string,
    response: string,
  ) => { readonly request: string; readonly response: string };
};

/**
 * The Durable Object state as the transport's socket seam. The response keeps
 * the client half of the pair, which workerd's `fetch` returns as-is; the
 * socket identity is the server half the runtime passes to `webSocketMessage`.
 */
export const cloudflareAgentSockets = (state: CloudflareAgentLiveState): AgentLiveSockets => {
  const Pair = workerd.WebSocketRequestResponsePair;

  const sockets: AgentLiveSockets = {
    accept: (tags) =>
      Effect.sync(() => {
        const pair = new workerd.WebSocketPair();
        const socket = pair[1];

        state.acceptWebSocket(socket, tags);

        // SAFETY: a workerd `Response` accepts the `webSocket` upgrade field; the DOM type does not declare it.
        const response = new Response(null, {
          status: 101,
          webSocket: pair[0],
        } as ResponseInit & { readonly webSocket: RawWebSocket });

        return [response, socket] as const;
      }),
    all: (tag) => Effect.sync(() => state.getWebSockets(tag)),
    waitUntil: (effect) =>
      Effect.gen(function* () {
        const context = yield* Effect.context<never>();

        state.waitUntil(Effect.runPromiseWith(context)(effect).catch(() => undefined));
      }),
    abort: (reason) => state.abort?.(reason),
  };

  if (Pair === undefined) return sockets;

  return {
    ...sockets,
    heartbeat: {
      get: () => state.getWebSocketAutoResponse?.() ?? null,
      set: (pair) =>
        state.setWebSocketAutoResponse?.(
          pair === null ? null : new Pair(pair.request, pair.response),
        ),
    },
  };
};

/**
 * Build the live-read transport and start its RPC server for the caller's
 * scope. The caller keeps that scope for the Durable Object's lifetime; the
 * socket handlers remain callable after hibernation by rebuilding this in the
 * next activation.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the agent and state are the resources this starts; a pipeable form would pick one arbitrarily.
export const hibernatingAgentLive = (
  agent: AgentHandle,
  state: CloudflareAgentLiveState,
  options: HibernatingAgentLiveOptions = {},
) => agentLive(agent, cloudflareAgentSockets(state), options);
