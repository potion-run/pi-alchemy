// upstream: alchemy src/Workers/Workerd/RpcWebSocket.ts — see docs/upstream.md; `pnpm check:upstream` tracks the pinned fingerprint.
/* oxlint-disable effecttsgo/unstable-api-usage -- this transport is built directly on effect/rpc's socket protocol and serialization, the same contract alchemy's Workerd/RpcWebSocket uses; effect is pinned exactly. */
/**
 * The agent's live-read transport, adapted from alchemy's
 * `Workers/Workerd/RpcWebSocket` (Apache-2.0). The shape stays deliberately
 * close to alchemy: an object accepts sockets, keeps a small schema-versioned
 * attachment on each, routes `webSocketMessage` into an Effect RPC server, and
 * restores the sockets from their attachments after a wake.
 *
 * Hibernation is a capability, not a platform branch: {@link AgentLiveSockets}
 * is what a host supplies, and a host without it serves no live reads. The
 * Cloudflare adapter accepts with `ctx.acceptWebSocket`; the Rivet adapter
 * accepts through the gateway. Both keep the attachment on the socket.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as S from "effect/String";
import {
  AgentApi,
  AgentApiError,
  agentApiLayer,
  type AgentApiOptions,
  type AgentRpcs,
} from "./AgentApi.ts";
import type { AgentHandle } from "./PiDurable.ts";

const socketTag = "pi-alchemy:agent-live";

const attachmentKey = "__piAlchemyAgentLive";

const restartReason = "Agent activation reset";

const Metadata = Schema.Struct({
  version: Schema.Literal(1),
  clientId: Schema.Finite,
  pending: Schema.Boolean,
  serialization: Schema.String,
});

const isAttachment = Schema.is(Schema.Struct({ [attachmentKey]: Metadata }));

/**
 * The socket surface this transport uses. A native `WebSocket` satisfies it
 * with synchronous `send`/`close`; a host whose socket is Effect-native (Rivet)
 * returns Effects instead, and the transport awaits either.
 */
export interface AgentLiveSocket {
  send(data: string | Uint8Array): void | Effect.Effect<void>;
  close(code?: number, reason?: string): void | Effect.Effect<void>;
  serializeAttachment(value: Schema.Json): void;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- the native attachment API returns null for "no attachment"; Option cannot cross the platform call.
  deserializeAttachment(): Schema.Json | null;
}

/**
 * The platform's WebSocket surface. `accept` returns the upgrade as an
 * `HttpServerResponse` (alchemy's shape, so the `101` and its socket stay one
 * value) and the server-side socket the runtime will pass to
 * `webSocketMessage`; the socket identity must be stable.
 */
export interface AgentLiveSockets {
  /** Accept the current request's upgrade with these hibernation tags. */
  accept(
    tags: ReadonlyArray<string>,
  ): Effect.Effect<readonly [HttpServerResponse.HttpServerResponse, AgentLiveSocket]>;
  /** Every socket this instance holds, with `tag` when given. */
  all(tag?: string): Effect.Effect<ReadonlyArray<AgentLiveSocket>>;
  /**
   * The runtime's ping/pong auto-response, for a platform that has one. A
   * host without it answers pings through the RPC server.
   */
  readonly heartbeat?: {
    // oxlint-disable-next-line enfect/prefer-option-over-null -- the native auto-response API returns null for "unset".
    get(): { readonly request: string; readonly response: string } | null;
    // oxlint-disable-next-line enfect/prefer-option-over-null -- the native auto-response API uses null to clear the pair.
    set(pair: { readonly request: string; readonly response: string } | null): void;
  };
  /** Run work in the background, keeping the instance alive until it ends. */
  waitUntil(effect: Effect.Effect<void>): Effect.Effect<void>;
  /** Reset the instance where the platform can; Cloudflare's `ctx.abort`. */
  abort?(reason?: string): void;
}

export interface HibernatingAgentLiveOptions extends Omit<AgentApiOptions, "path"> {
  /** The socket route. Default: `/api/agent/live`. */
  readonly path?: string;
  /**
   * Refuse the upgrade before a socket is accepted. A browser cannot set
   * custom handshake headers, so check the origin cookie or a signed query
   * token here; the Api's middleware still guards every RPC once connected.
   */
  readonly authorizeUpgrade?: (request: Request) => Effect.Effect<void, AgentApiError>;
}

export interface HibernatingAgentLive {
  readonly path: string;
  /** Accept a WebSocket upgrade; a non-upgrade request gets 426. */
  readonly accept: (request: Request) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
  readonly message: (
    socket: AgentLiveSocket,
    message: string | ArrayBuffer | Uint8Array,
  ) => Effect.Effect<void>;
  readonly close: (socket: AgentLiveSocket, code: number, reason: string) => Effect.Effect<void>;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the platform hands a socket failure over unparsed; this transport only closes the socket and never reads the value.
  readonly error: (socket: AgentLiveSocket, error: unknown) => Effect.Effect<void>;
}

interface Connection {
  readonly id: number;
  readonly socket: AgentLiveSocket;
  readonly parser: RpcSerialization.Parser;
  readonly pending: Set<string | number>;
  readonly idle: Latch.Latch;
}

interface Transport {
  readonly protocol: RpcServer.Protocol["Service"];
  readonly accept: (request: Request) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
  readonly message: (
    socket: AgentLiveSocket,
    message: string | ArrayBuffer | Uint8Array,
  ) => Effect.Effect<void>;
  readonly close: (socket: AgentLiveSocket, code: number, reason: string) => Effect.Effect<void>;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the platform hands a socket failure over unparsed; this transport only closes the socket and never reads the value.
  readonly error: (socket: AgentLiveSocket, error: unknown) => Effect.Effect<void>;
}

type RpcSerializationService =
  typeof RpcSerialization.RpcSerialization extends Context.Key<infer _I, infer Service>
    ? Service
    : never;

const abort = (sockets: AgentLiveSockets, reason: string) =>
  Effect.sync(() => sockets.abort?.(reason));

/**
 * Await a hook that a host or an app may implement synchronously or as an
 * Effect. Exported because the object core dispatches the same app hooks; a
 * second copy would drift from this one.
 */
export const settleHook = (call: () => void | Effect.Effect<void>): Effect.Effect<void> =>
  Effect.suspend(() => {
    const result = call();

    return Effect.isEffect(result) ? result : Effect.void;
  });

const makeTransport = (
  sockets: AgentLiveSockets,
  serialization: RpcSerializationService,
): Effect.Effect<Transport> =>
  Effect.gen(function* () {
    const disconnects = yield* Queue.unbounded<number>();
    const ready = yield* Latch.make();
    const bySocket = new Map<AgentLiveSocket, Connection>();
    const byId = new Map<number, Connection>();
    /** Sockets this transport accepted or found on restore; an app socket is never in it. */
    const owned = new WeakSet<AgentLiveSocket>();
    const closed = new WeakSet<AgentLiveSocket>();
    const nextId = { value: 0 };
    const restoring = { value: true };
    const stopped = { value: false };

    const receive = {
      value: Option.none<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>(),
    };

    const heartbeat = yield* Effect.sync(() => {
      if (sockets.heartbeat === undefined) return undefined;

      const parser = serialization.makeUnsafe();
      const ping = parser.encode(RpcMessage.constPing);
      const pong = parser.encode(RpcMessage.constPong);

      return Schema.is(Schema.String)(ping) && Schema.is(Schema.String)(pong)
        ? { request: ping, response: pong }
        : undefined;
    });

    const existing = yield* Effect.sync(() =>
      Option.fromNullishOr(sockets.heartbeat?.get() ?? undefined),
    );

    if (
      Option.isSome(existing) &&
      (heartbeat === undefined ||
        existing.value.request !== heartbeat.request ||
        existing.value.response !== heartbeat.response)
    ) {
      return yield* Effect.die(
        new Error("Agent live WebSockets require exclusive ownership of auto-response"),
      );
    }

    const heartbeatEnabled = { value: Option.isSome(existing) };

    const syncHeartbeat = Effect.suspend(() => {
      const enabled =
        !restoring.value &&
        !stopped.value &&
        heartbeat !== undefined &&
        byId.size > 0 &&
        !Arr.some(Arr.fromIterable(byId.values()), (connection) => connection.pending.size > 0);

      if (enabled === heartbeatEnabled.value) return Effect.void;

      if (!enabled) {
        // Keep the native pair installed. Clearing it while a socket closes is
        // rejected by some hosts, and the next activation accepts the same pair.
        heartbeatEnabled.value = false;

        return Effect.void;
      }

      return Effect.sync(() => {
        sockets.heartbeat?.set(heartbeat);
        heartbeatEnabled.value = true;
      }).pipe(
        // Miniflare can reject the auto-response pair; keep the socket usable
        // and let the RPC handler answer pings rather than resetting the object.
        Effect.ignoreCause,
      );
    });

    yield* syncHeartbeat;

    const persist = (connection: Connection) =>
      Effect.sync(() => {
        const previous = connection.socket.deserializeAttachment();

        if (previous !== null && previous !== undefined && !Predicate.isObject(previous)) {
          throw new Error("Invalid RPC WebSocket attachment");
        }

        const base = Schema.is(Schema.Record(Schema.String, Schema.Json))(previous) ? previous : {};

        connection.socket.serializeAttachment({
          ...base,
          [attachmentKey]: {
            version: 1,
            clientId: connection.id,
            pending: connection.pending.size > 0,
            serialization: serialization.contentType,
          } satisfies typeof Metadata.Type,
        });
      });

    const unregister = (socket: AgentLiveSocket) =>
      Effect.gen(function* () {
        yield* Effect.sync(() => {
          owned.delete(socket);
          closed.add(socket);
          const connection = bySocket.get(socket);

          if (connection === undefined) return;
          bySocket.delete(socket);
          byId.delete(connection.id);
          connection.pending.clear();
          connection.idle.openUnsafe();
          Queue.offerUnsafe(disconnects, connection.id);
        });
        yield* syncHeartbeat;
      });

    const close = (socket: AgentLiveSocket, code = 1012, reason = restartReason) => {
      if (closed.has(socket) || !owned.has(socket)) return Effect.void;

      // Mark before asking the platform to close: its close event can call
      // `webSocketClose` before `unregister` runs, and a second close would
      // abort an object that is already shutting the socket down.
      closed.add(socket);

      return settleHook(() => socket.close(code, reason)).pipe(
        Effect.ensuring(unregister(socket)),
        Effect.catchCause(() => abort(sockets, "Unable to close RPC WebSocket")),
        Effect.uninterruptible,
      );
    };

    const register = (socket: AgentLiveSocket, id: number): Connection => {
      const connection: Connection = {
        id,
        socket,
        parser: serialization.makeUnsafe(),
        pending: new Set(),
        idle: Latch.makeUnsafe(true),
      };

      bySocket.set(socket, connection);
      byId.set(id, connection);
      nextId.value = Math.max(nextId.value, id + 1);

      return connection;
    };

    for (const socket of yield* sockets.all(socketTag)) {
      yield* Effect.sync(() => owned.add(socket));

      yield* Effect.gen(function* () {
        const attachment = yield* Effect.sync(() => socket.deserializeAttachment());

        if (!isAttachment(attachment)) return yield* close(socket);

        const metadata = attachment[attachmentKey];

        if (
          metadata.pending ||
          metadata.serialization !== serialization.contentType ||
          !Number.isSafeInteger(metadata.clientId) ||
          metadata.clientId < 0 ||
          byId.has(metadata.clientId)
        ) {
          return yield* close(socket);
        }

        const connection = yield* Effect.sync(() => register(socket, metadata.clientId));

        yield* persist(connection);
      }).pipe(Effect.catchCause(() => close(socket)));
    }

    restoring.value = false;
    yield* syncHeartbeat;

    const send = (connection: Connection, response: RpcMessage.FromServerEncoded) =>
      Effect.gen(function* () {
        if (!byId.has(connection.id)) return;

        const encoded = yield* Effect.sync(() => connection.parser.encode(response));

        // A buffered response cannot be recovered after hibernation.
        if (encoded === undefined) return yield* close(connection.socket);

        yield* settleHook(() => connection.socket.send(encoded));

        if (Predicate.isTagged(response, "Exit")) {
          connection.pending.delete(response.requestId);
          yield* persist(connection);

          if (connection.pending.size === 0) yield* connection.idle.open;

          yield* syncHeartbeat;
        }

        if (
          Predicate.isTagged(response, "Defect") ||
          Predicate.isTagged(response, "ClientProtocolError")
        ) {
          yield* close(connection.socket);
        }
      }).pipe(
        Effect.catchCause(() => close(connection.socket)),
        Effect.uninterruptible,
      );

    const protocol = RpcServer.Protocol.of({
      run: (write) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            if (Option.isSome(receive.value) || stopped.value) {
              throw new Error("RPC WebSocket protocol is already running or stopped");
            }

            receive.value = Option.some(write);
          }),
          () => ready.open.pipe(Effect.andThen(Effect.never)),
          () =>
            Effect.gen(function* () {
              stopped.value = true;
              receive.value = Option.none();
              yield* ready.open;

              for (const connection of Array.from(byId.values())) {
                yield* close(connection.socket);
              }

              yield* syncHeartbeat;
            }),
        ),
      disconnects,
      send: (id, response) =>
        Effect.suspend(() => {
          const connection = byId.get(id);

          return connection === undefined ? Effect.void : send(connection, response);
        }),
      end: (id) =>
        Effect.suspend(() => {
          const connection = byId.get(id);

          return connection === undefined ? Effect.void : close(connection.socket, 1000, "");
        }),
      clientIds: Effect.sync(() => new Set(byId.keys())),
      initialMessage: Effect.succeedNone,
      supportsAck: true,
      supportsTransferables: false,
      supportsSpanPropagation: true,
      supportsNotifications: true,
      codecFor: serialization.codecFor,
    });

    const accept = (request: Request): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
      Effect.gen(function* () {
        if (
          request.method !== "GET" ||
          S.toLowerCase(request.headers.get("Upgrade") ?? "") !== "websocket"
        ) {
          return HttpServerResponse.text(
            "This route serves agent live reads over a WebSocket. Fix: call it with `agentWebSocketClient(url)`.",
            { status: 426, headers: { Upgrade: "websocket" } },
          );
        }

        yield* ready.await;

        if (stopped.value) {
          return HttpServerResponse.text("The agent socket is closed.", { status: 503 });
        }

        let accepted: Option.Option<AgentLiveSocket> = Option.none();

        return yield* Effect.gen(function* () {
          const [response, socket] = yield* sockets.accept([socketTag]);
          accepted = Option.some(socket);

          yield* Effect.sync(() => owned.add(socket));

          const connection = yield* Effect.sync(() => register(socket, nextId.value));

          yield* persist(connection);
          yield* syncHeartbeat;

          return response;
        }).pipe(
          Effect.catchCause(() =>
            (Option.isSome(accepted) ? close(accepted.value) : Effect.void).pipe(
              Effect.as(
                HttpServerResponse.text("The agent socket could not be accepted.", {
                  status: 503,
                }),
              ),
            ),
          ),
          Effect.uninterruptible,
        );
      });

    const message = (socket: AgentLiveSocket, payload: string | ArrayBuffer | Uint8Array) =>
      Effect.gen(function* () {
        if (closed.has(socket)) return;

        yield* ready.await;

        const connection = bySocket.get(socket);

        if (connection === undefined) return;

        const receiver = Option.getOrUndefined(receive.value);

        if (receiver === undefined) return yield* close(socket);

        const messages = yield* Effect.sync(() =>
          connection.parser.decode(Predicate.isString(payload) ? payload : new Uint8Array(payload)),
        );

        // SAFETY: the JSON parser returns RPC protocol messages; `RpcServer` validates each request's schema.
        const requests = messages as ReadonlyArray<RpcMessage.FromClientEncoded>;
        let hasRequests = false;

        for (const request of requests) {
          if (!Predicate.isTagged(request, "Request")) continue;

          if (
            (!Predicate.isString(request.id) &&
              !(Predicate.isNumber(request.id) && Number.isFinite(request.id))) ||
            connection.pending.has(request.id)
          ) {
            return yield* close(socket);
          }

          connection.pending.add(request.id);
          hasRequests = true;
        }

        if (hasRequests) {
          yield* connection.idle.close;
          yield* persist(connection);
          yield* syncHeartbeat;
          yield* sockets.waitUntil(connection.idle.await.pipe(Effect.ignoreCause));
        }

        for (const request of requests) {
          if (!byId.has(connection.id)) return;

          yield* receiver(connection.id, request);
        }
      }).pipe(Effect.catchCause(() => close(socket)));

    return {
      protocol,
      accept,
      message,
      close: (socket, code, reason) => close(socket, code, reason),
      error: (socket) => close(socket),
    };
  });

/**
 * Build the live-read transport and start its RPC server for the caller's
 * scope. The caller keeps that scope for the instance's lifetime; the socket
 * handlers remain callable after a wake by rebuilding this in the next
 * activation.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the agent and sockets are the resources this starts; a pipeable form would pick one arbitrarily.
export const hibernatingAgentLive = (
  agent: AgentHandle,
  sockets: AgentLiveSockets,
  options: HibernatingAgentLiveOptions = {},
): Effect.Effect<HibernatingAgentLive, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { authorizeUpgrade, path, ...apiOptions } = options;
    const context = yield* Layer.build(RpcSerialization.layerJson);
    const serialization = yield* Effect.provideContext(RpcSerialization.RpcSerialization, context);
    const transport = yield* makeTransport(sockets, serialization);

    const group: RpcGroup.RpcGroup<AgentRpcs> = AgentApi.group;

    const server = RpcServer.make(group).pipe(
      Effect.provide(agentApiLayer(agent, apiOptions)),
      Effect.provideService(RpcServer.Protocol, transport.protocol),
    );

    if (options.tracing === undefined) {
      yield* Effect.forkScoped(server);
    } else {
      const context = yield* Layer.build(options.tracing);
      yield* Effect.forkScoped(Effect.provide(server, context));
    }

    const accept = (request: Request): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
      Effect.flatMap(
        authorizeUpgrade === undefined ? Effect.undefined : authorizeUpgrade(request),
        () => transport.accept(request),
      ).pipe(
        Effect.catch((error: AgentApiError) =>
          Effect.succeed(
            // oxlint-disable-next-line enfect/no-cause-in-http-response -- the failure is a typed AgentApiError, not a raw cause; only its fixed reason selects the status, and the body is generic.
            HttpServerResponse.text(
              error.reason === "Unauthorized" ? "Unauthorized" : "Forbidden",
              { status: error.reason === "Unauthorized" ? 401 : 403 },
            ),
          ),
        ),
      );

    return {
      path: path ?? "/api/agent/live",
      accept,
      message: transport.message,
      close: transport.close,
      error: transport.error,
    };
  });
