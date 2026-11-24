/* oxlint-disable effecttsgo/unstable-api-usage -- the in-memory WebSocket pair implements effect/socket's own structural contract; effect is pinned exactly, so the adapter moves with it. */
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import {
  agentWebSocketClient,
  agentWebSocketHandler,
  serveAgentWebSocket,
} from "../src/AgentWebSocket.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable, type AgentHandle } from "../src/PiDurable.ts";

const models = createModels();

const PATH = "/api/agent/live";

type EventName = "open" | "message" | "error" | "close";

type Listener = (event: Socket.WebSocketEvent) => void;

interface LinkedEnd {
  readyState: number;
  readonly listeners: Map<EventName, Set<Listener>>;
  /** Frames sent before the peer read them, as a real transport's kernel buffer does. */
  readonly pending: Array<Socket.WebSocketEvent>;
  peer: Option.Option<LinkedEnd>;
}

const linkedEnd = (): LinkedEnd => ({
  readyState: 1,
  listeners: new Map(),
  pending: [],
  peer: Option.none(),
});

const deliver = (end: LinkedEnd, type: EventName, event: Socket.WebSocketEvent): void => {
  for (const listener of end.listeners.get(type) ?? []) listener(event);
};

/** A frame is buffered until the peer's socket is read, so no send is lost. */
const flushPending = (end: LinkedEnd): void => {
  const listeners = end.listeners.get("message");

  if (listeners === undefined || listeners.size === 0) return;

  Arr.forEach(end.pending.splice(0), (event) => deliver(end, "message", event));
};

const closeEnd = (end: LinkedEnd, code: number, reason: string): void => {
  if (end.readyState === 3) return;

  end.readyState = 3;
  deliver(end, "close", { type: "close", code, reason });

  const peer = Option.getOrUndefined(end.peer);

  if (peer !== undefined && peer.readyState !== 3) closeEnd(peer, code, reason);
};

/** One end of an in-memory socket pair, shaped as the WebSocket `Socket` reads. */
const linkedSocketOf = (end: LinkedEnd): Socket.WebSocketLike => ({
  get readyState() {
    return end.readyState;
  },
  addEventListener: (type, listener) => {
    const listeners = end.listeners.get(type) ?? new Set();

    listeners.add(listener);
    end.listeners.set(type, listeners);

    if (type === "message") flushPending(end);
  },
  removeEventListener: (type, listener) => {
    end.listeners.get(type)?.delete(listener);
  },
  send: (data) => {
    const peer = Option.getOrUndefined(end.peer);

    if (peer === undefined || peer.readyState === 3) return;

    peer.pending.push({ type: "message", data });
    flushPending(peer);
  },
  close: (code = 1000, reason = "") => closeEnd(end, code, reason),
});

/** Both ends of one socket, wired to each other: a full duplex with no transport. */
const linkedPair = () => {
  const client = linkedEnd();
  const server = linkedEnd();

  client.peer = Option.some(server);
  server.peer = Option.some(client);

  return { client, server };
};

/**
 * Serves one connection per pre-made pair and returns the client ends in dial
 * order. The RPC protocols dial again on every read attempt, so the resume test
 * needs more than one.
 */
const linkedConnections = (agent: AgentHandle, count: number) =>
  Effect.gen(function* () {
    const pairs = Arr.map(Arr.range(0, count - 1), () => linkedPair());

    yield* Effect.forEach(
      pairs,
      (pair) =>
        Effect.gen(function* () {
          const server = yield* Socket.fromWebSocket(Effect.succeed(linkedSocketOf(pair.server)));

          return yield* Effect.forkScoped(serveAgentWebSocket(agent, server));
        }),
      { concurrency: 1 },
    );

    return Arr.map(pairs, (pair) => linkedSocketOf(pair.client));
  });

/** A constructor that dials the next pre-made connection. */
const constructorOf = (clients: Array<Socket.WebSocketLike>) => {
  let dialed = 0;

  return Layer.succeed(Socket.WebSocketConstructor, () => {
    const socket = clients[dialed];
    dialed += 1;

    if (socket === undefined) throw new Error("the test pre-created no further connection");

    return socket;
  });
};

describe("agentWebSocket", () => {
  it.layer(MemoryHost(), { buildPerTest: true, excludeTestServices: true })((it) => {
    it.effect("rejects a plain request with 426, and an upgrade it cannot serve with 501", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler, dispose } = agentWebSocketHandler(agent, { path: PATH });

        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const plain = yield* Effect.promise(() => handler(new Request(`http://test${PATH}`)));

        expect(plain.status).toBe(426);
        expect(plain.headers.get("upgrade")).toBe("websocket");

        const upgrade = yield* Effect.promise(() =>
          handler(new Request(`http://test${PATH}`, { headers: { Upgrade: "websocket" } })),
        );

        expect(upgrade.status).toBe(501);
      }),
    );

    it.effect("streams a snapshot first over a socket, and calls ride the same socket", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const clients = yield* linkedConnections(agent, 1);

          const client = yield* agentWebSocketClient("http://test/api/agent/live", {
            webSocketConstructor: constructorOf(clients),
          });

          const accepted = yield* client.Submit({
            conversationId: agent.conversationId,
            commandId: "websocket-write",
            draft: {
              type: "write",
              entry: { kind: "app.note", data: { text: "pushed over a socket" } },
            },
          });

          expect(accepted.conversationId).toBe(agent.conversationId);

          const first = yield* client.Conversation.watch({
            conversationId: agent.conversationId,
          }).pipe(Stream.take(1), Stream.runHead);

          expect(Option.isSome(first)).toBe(true);
          expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");

          const entries = yield* client.Entries.list({ conversationId: agent.conversationId });

          expect(entries.items[0]?.kind).toBe("app.note");
          expect(entries.items[0]?.data).toStrictEqual({ text: "pushed over a socket" });
        }),
      ),
    );
  });
});
