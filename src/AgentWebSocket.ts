import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";
import * as S from "effect/String";
import {
  AgentApi,
  agentApiLayer,
  type AgentApiOptions,
  type AgentClient,
  type AgentRpcs,
} from "./AgentApi.ts";
/* oxlint-disable effecttsgo/unstable-api-usage -- effect/rpc's socket protocol and the Effect HTTP router's upgrade are the transport this module publishes; effect is pinned exactly, so the adapter moves with it. */
import type { AgentHandle } from "./PiDurable.ts";

/** Where the live-read socket is served unless the app names another route. */
const DEFAULT_PATH = "/api/agent/live";

/** The header a live read's upgrade must carry; a plain GET is not a socket. */
const UPGRADE_HEADER = "websocket";

export interface AgentWebSocketOptions extends AgentApiOptions {
  /**
   * The route that accepts the upgrade. `agentApiHandler` keeps its own `path`
   * for calls, so the two transports never share one.
   */
  readonly path?: HttpRouter.PathInput;
}

/**
 * A 426 for a request that is not a socket upgrade. AgentApi's live reads are
 * pushed over a socket; the same handler's calls live on `agentApiHandler`.
 */
const notUpgrade = (): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(
    "This route serves agent live reads over a WebSocket, not over HTTP. The request carried no `Upgrade: websocket`. Fix: call this route with a WebSocket client (`agentWebSocketClient(url)`), and send calls to `agentApiHandler`'s path with `AgentApi.clientHttp(url)`.",
    { status: 426, headers: { Upgrade: UPGRADE_HEADER } },
  );

/**
 * The upgrade this host cannot complete. A fetch-style host answers the request
 * with a `Response` and never hands over the connection, so there is no socket
 * to serve; saying so is better than a hanging or 500-ing handler.
 */
const notUpgradable = (): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(
    "This host cannot hand a WebSocket connection to the agent. The request reached a fetch-style handler, which answers with a body and has no socket to upgrade. Fix: serve `agentWebSocketRoute` from a platform HTTP server that upgrades, such as `NodeHttpServer` in Node, instead of `agentWebSocketHandler`.",
    { status: 501 },
  );

/**
 * One accepted connection as a `SocketServer`, so Effect's RPC socket protocol
 * reads and writes the platform's socket. The server accepts exactly this one
 * connection; the scope that built it owns the socket's lifetime.
 */
const socketServerOf = (socket: Socket.Socket) =>
  SocketServer.SocketServer.of({
    // One accepted connection has no listening address; the protocol never reads it.
    address: NetAddress.inetAddressUnsafe(NetAddress.ipv4Loopback, 0),
    run: (handler) =>
      Effect.scoped(handler(socket)).pipe(
        // The socket's close ends the handler, and the request's scope then ends
        // the connection; parking keeps the accept loop's contract (it never
        // returns) without outliving that scope.
        Effect.ignoreCause,
        Effect.andThen(Effect.never),
      ),
  });

/**
 * The RPC server for one socket, ending when the socket closes. Ending there
 * rather than parking keeps the connection's lifetime honest: the caller's
 * scope owns the server only while the peer is connected, and a closed socket
 * cannot leave a live read running into the next request.
 */
const serveConnection = (
  agent: AgentHandle,
  options: AgentApiOptions,
  group: RpcGroup.RpcGroup<AgentRpcs>,
  socket: Socket.Socket,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const serialization = yield* Layer.build(RpcSerialization.layerJson);

    const protocol = yield* RpcServer.makeProtocolSocketServer.pipe(
      Effect.provideService(SocketServer.SocketServer, socketServerOf(socket)),
      Effect.provide(serialization),
    );

    const server = RpcServer.make(group).pipe(
      Effect.provide(agentApiLayer(agent, options)),
      Effect.provideService(RpcServer.Protocol, protocol),
    );

    const tracing = options.tracing;

    if (tracing === undefined) {
      yield* Effect.forkScoped(server);
    } else {
      // The tracer lives in the context the handlers run under, which is the one
      // the server's own fiber is forked with.
      const context = yield* Layer.build(tracing);

      yield* Effect.forkScoped(Effect.provide(server, context));
    }

    // The protocol reports the client id on disconnect, which is the socket's
    // own close; waiting for it is what ends this connection.
    yield* Queue.take(protocol.disconnects);
  });

/**
 * Serve `AgentApi`'s live reads (`Conversation.watch`, `Activity.watch`,
 * `Conversations.watch`) on one accepted socket, until the caller's scope
 * closes. `agentWebSocketRoute` is this over an HTTP upgrade; a host that owns
 * its sockets (a Durable Object, a custom server) hands the accepted socket
 * here directly.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the agent and socket are the resources this serves, like `CloudflareAgentSession(state, config)`; a pipeable form would pick one arbitrarily.
export const serveAgentWebSocket = (
  agent: AgentHandle,
  socket: Socket.Socket,
  options: AgentApiOptions = {},
): Effect.Effect<void, never, Scope.Scope> => {
  const chosenGroup: unknown = options.group ?? AgentApi.group;

  // SAFETY: the fallback is the full group, and a caller's subset is built from the same RPC definitions; the server only dispatches the tags the chosen group holds.
  const group = chosenGroup as RpcGroup.RpcGroup<AgentRpcs>;

  return serveConnection(agent, options, group, socket);
};

/**
 * Serve the live reads over one WebSocket per read, on a platform whose HTTP
 * server can upgrade the request. Calls stay on `agentApiHandler` over HTTP:
 * see `agentWebSocketClient` for the intended client split.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the handler binds one open agent, which is not a pipe input; `agentApiHandler` and alchemy's resource calls take (name, options) the same way.
export const agentWebSocketRoute = (
  agent: AgentHandle,
  options: AgentWebSocketOptions = {},
): Layer.Layer<never, never, HttpRouter.HttpRouter> => {
  const upgrade = (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const upgradeHeader = request.headers.upgrade;

      if (upgradeHeader === undefined || S.toLowerCase(upgradeHeader) !== UPGRADE_HEADER) {
        return notUpgrade();
      }

      const upgraded = yield* Effect.option(request.upgrade);

      if (Option.isNone(upgraded)) return notUpgradable();

      // The platform writes the `101` when the socket is acquired, so this
      // request stays open for the socket's lifetime: its scope owns the RPC
      // server, and the adapter interrupts it when the connection closes.
      yield* serveAgentWebSocket(agent, upgraded.value, options);

      return HttpServerResponse.empty({ status: 101 });
    });

  return Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;

      yield* router.add("GET", options.path ?? DEFAULT_PATH, upgrade);
    }),
  );
};

/**
 * The live-read socket as one Web `Request` handler, for a Worker-shaped host
 * that has no HTTP router of its own. It rejects a plain request with `426`
 * instead of hanging, and answers `501` for an upgrade on a host that cannot
 * hand over the connection; serve `agentWebSocketRoute` there instead.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the handler binds one open agent, which is not a pipe input; `agentApiHandler` takes the same arguments.
export const agentWebSocketHandler = (agent: AgentHandle, options: AgentWebSocketOptions = {}) =>
  HttpRouter.toWebHandler(agentWebSocketRoute(agent, options), { disableLogger: true });

export interface AgentWebSocketClientOptions {
  /**
   * The WebSocket constructor the client dials with. Default: the platform's
   * global `WebSocket`. Pass `Socket.layerWebSocketConstructorGlobal` in a
   * Worker or browser; a Node caller that needs handshake headers supplies
   * `NodeWS.layerWebSocketConstructor`.
   */
  readonly webSocketConstructor?: Layer.Layer<Socket.WebSocketConstructor>;
  /**
   * Handshake headers, for a Node or Bun constructor. A browser cannot set
   * them, and a URL is logged, so an authenticated live read rides the
   * origin's cookies: serve the app and this route from one origin and keep
   * the session in an `HttpOnly`, `SameSite` cookie.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /** How often the client pings, and how long it waits for a frame. Default: 5 seconds. */
  readonly pingInterval?: Duration.Input;
  readonly pingTimeout?: Duration.Input;
  /**
   * Retry a transient socket open/read failure, so a hibernating live read
   * reconnects instead of leaving the client permanently failed. Default: false,
   * matching `RpcClient.layerProtocolSocket`.
   */
  readonly retryTransientErrors?: boolean;
}

/**
 * The browser-safe socket URL for a live route. An absolute `http(s)` URL keeps
 * its host and becomes `ws(s)`; a relative path resolves against the page's
 * origin, so a browser page never repeats the Worker's host.
 */
export const agentSocketUrl = (path: string): string => {
  const url = new URL(path, globalThis.location?.origin ?? "http://localhost");

  url.protocol = S.replace(/^http/, "ws")(url.protocol);

  return url.href;
};

/**
 * A typed `AgentClient` over one WebSocket to `agentWebSocketRoute`. Every call
 * in the group travels down that socket, so this is the live-read half of the
 * pair: watch a conversation here, and send its writes through `AgentApi.clientHttp`'s
 * HTTP transport (or pass this effect as `makeAgentChat`'s `liveClient`). It
 * needs a `Scope`, because the client holds the socket for its transport's
 * lifetime:
 *
 * A dropped socket fails the open read. Pass `retryTransientErrors: true` so
 * the protocol redials instead of leaving the client permanently failed;
 * `resumableConversation` re-subscribes with `from` set to the newest entry id
 * it has seen, so a reconnect resumes instead of losing the window.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the URL names the Api to connect to, as `agentApiHandler(agent)` binds the agent; a pipeable form would have no self to pipe.
export const agentWebSocketClient = (
  url: string,
  options: AgentWebSocketClientOptions = {},
): Effect.Effect<AgentClient, never, Scope.Scope> =>
  Effect.gen(function* () {
    const constructor = options.webSocketConstructor ?? Socket.layerWebSocketConstructorGlobal;

    const socket = yield* Socket.makeWebSocket(agentSocketUrl(url), {
      headers: options.headers,
    }).pipe(Effect.provide(constructor));

    // Built in the caller's scope, not a nested `Effect.provide` scope: the
    // protocol's read loop is forked scoped, and a scope that closes with
    // `RpcClient.make` would leave every call waiting for a reader that is gone.
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket({
        pingInterval: options.pingInterval,
        pingTimeout: options.pingTimeout,
        retryTransientErrors: options.retryTransientErrors,
      }).pipe(
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(Layer.succeed(Socket.Socket, socket)),
      ),
    );

    return yield* AgentApi.client.pipe(Effect.provide(protocol));
  });
