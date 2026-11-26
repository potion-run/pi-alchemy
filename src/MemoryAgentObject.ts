/* oxlint-disable effecttsgo/unstable-api-usage -- the client end of an in-memory pair is a `Socket.WebSocketLike`, the exact structural socket `agentWebSocketClient` dials; effect is pinned exactly, so the adapter moves with it. */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";
import type { AgentDefinition } from "./Agent.ts";
import {
  AgentApi,
  agentRemoteOf,
  agentRootConversation,
  type AgentConversationNamespace,
  type AgentConversationStub,
  type FetcherLike,
} from "./AgentApi.ts";
import type { AgentConfig } from "./AgentHost.ts";
import type { AgentLiveSocket, AgentLiveSockets } from "./AgentLive.ts";
import {
  agentObject,
  type AgentObjectCore,
  type AgentObjectError,
  type AgentObjectOptions,
  type AgentObjectRuntime,
} from "./AgentObject.ts";
import type { AgentSession } from "./AgentSession.ts";
import { agentEnvironment } from "./AgentSession.ts";
import { MemoryHost } from "./MemoryHost.ts";
import { PiDurable } from "./PiDurable.ts";

/** One frame a client end sent the object: a message, or the close that ends its socket. */
type MemoryAgentFrame =
  | {
      readonly kind: "message";
      readonly socket: AgentLiveSocket;
      readonly message: string | Uint8Array;
    }
  | {
      readonly kind: "close";
      readonly socket: AgentLiveSocket;
      readonly code: number;
      readonly reason: string;
    };

/** What the object does with the frames its client ends send. */
export interface MemoryAgentSocketHandlers {
  readonly message: (socket: AgentLiveSocket, message: string | Uint8Array) => Effect.Effect<void>;
  readonly close: (socket: AgentLiveSocket, code: number, reason: string) => Effect.Effect<void>;
}

/**
 * An in-memory sockets host. `accept` creates a linked pair, `all` lists the
 * server ends, and an attachment crosses a JSON boundary the way the edge
 * serializes one. `serve` is the platform half workerd supplies for free:
 * `MemoryAgentObject` hands it the object's socket handlers once the core
 * exists, and every later frame reaches them in order.
 */
export interface MemoryAgentSockets extends AgentLiveSockets {
  readonly serve: (handlers: MemoryAgentSocketHandlers) => Effect.Effect<void, never, Scope.Scope>;
  /** The pairs this host accepted so far, in accept order: a test dials `client`. */
  readonly accepted: () => ReadonlyArray<MemoryAgentSocketPair>;
}

/** One accepted in-memory socket: the client end to dial, and the object's server end. */
export interface MemoryAgentSocketPair {
  readonly client: Socket.WebSocketLike;
  readonly server: AgentLiveSocket;
  readonly tags: ReadonlyArray<string>;
}

type EventName = "open" | "message" | "error" | "close";

type Listener = (event: Socket.WebSocketEvent) => void;

/** The client end's listeners, its unread frames, and its ready state. */
interface ClientState {
  readonly listeners: Map<EventName, Set<Listener>>;
  /** Frames sent before the client attached a message listener. */
  readonly pending: Array<Socket.WebSocketEvent>;
  readonly status: { value: number };
}

const clientState = (): ClientState => ({
  listeners: new Map(),
  pending: [],
  status: { value: 1 },
});

const notify = (state: ClientState, type: EventName, event: Socket.WebSocketEvent): void => {
  for (const listener of state.listeners.get(type) ?? []) listener(event);
};

const deliver = (state: ClientState, event: Socket.WebSocketEvent): void => {
  const listeners = state.listeners.get("message");

  if (listeners === undefined || listeners.size === 0) {
    state.pending.push(event);

    return;
  }

  for (const listener of listeners) listener(event);
};

const closeClient = (state: ClientState, code: number, reason: string): void => {
  if (state.status.value === 3) return;

  state.status.value = 3;
  state.pending.splice(0);
  notify(state, "close", { type: "close", code, reason });
};

/** The client end, shaped as the `Socket.WebSocketLike` a constructor hands back. */
const clientSocket = (
  state: ClientState,
  onSend: (data: string | Uint8Array) => void,
  onClose: (code: number, reason: string) => void,
): Socket.WebSocketLike => ({
  get readyState() {
    return state.status.value;
  },
  addEventListener: (type, listener) => {
    const held = state.listeners.get(type) ?? new Set<Listener>();

    held.add(listener);
    state.listeners.set(type, held);

    if (type !== "message") return;

    for (const event of state.pending.splice(0)) listener(event);
  },
  removeEventListener: (type, listener) => {
    state.listeners.get(type)?.delete(listener);
  },
  send: (data) => {
    if (state.status.value !== 1) return;

    onSend(data);
  },
  close: (code = 1000, reason = "") => {
    if (state.status.value === 3) return;

    onClose(code, reason);
  },
});

const JsonString = Schema.fromJsonString(Schema.Json);

/** An attachment is stored as the JSON it serializes to, so a later read gets a copy. */
const copyJson = (value: Schema.Json): Schema.Json => {
  // oxlint-disable-next-line effecttsgo/schema-sync -- the platform serializes an attachment synchronously; this codec only copies a value that is JSON by contract.
  const encoded = Schema.encodeSync(JsonString)(value);

  // oxlint-disable-next-line effecttsgo/schema-sync -- decoding the string back is what makes the stored attachment a copy, not a live reference.
  return Schema.decodeSync(JsonString)(encoded);
};

/** The attachment a socket wrote last, as the JSON copy a later read returns. */
interface AttachmentCell {
  value: Option.Option<Schema.Json>;
}

/** The frame queue `serve` publishes for `accept` to fill. */
interface Mailbox {
  value: Option.Option<Queue.Queue<MemoryAgentFrame>>;
}

/** One accepted pair: the response's client end, and the object's server end. */
interface MemoryAgentPair {
  readonly response: HttpServerResponse.HttpServerResponse;
  readonly client: Socket.WebSocketLike;
  readonly socket: AgentLiveSocket;
}

const makePair = (onFrame: (frame: MemoryAgentFrame) => void): MemoryAgentPair => {
  const state = clientState();
  const attachment: AttachmentCell = { value: Option.none() };

  const socket: AgentLiveSocket = {
    send: (data) => deliver(state, { type: "message", data }),
    close: (code = 1012, reason = "") => closeClient(state, code, reason),
    serializeAttachment: (value) => {
      attachment.value = Option.some(copyJson(value));
    },
    deserializeAttachment: () => Option.getOrNull(attachment.value),
  };

  const client = clientSocket(
    state,
    (data) => onFrame({ kind: "message", socket, message: data }),
    (code, reason) => {
      closeClient(state, code, reason);
      onFrame({ kind: "close", socket, code, reason });
    },
  );

  // Node cannot answer a `101` with a `webSocket`, so the pair carries the
  // client end where only a test reads it; the object's own fetch answers a
  // plain `200` so the route is reachable in-process.
  return { response: HttpServerResponse.empty({ status: 200 }), client, socket };
};

/**
 * The in-memory `AgentLiveSockets`: fake pairs instead of workerd's, so an
 * object's live route is testable in Node. The returned host is single-object
 * (one object calls `serve` once); a second object needs its own.
 */
export const memoryAgentSockets = (): MemoryAgentSockets => {
  const accepted = new Map<AgentLiveSocket, MemoryAgentSocketPair>();
  const mailbox: Mailbox = { value: Option.none() };
  // A socket can be accepted before `serve` runs; hold its frames until then.
  const pending: Array<MemoryAgentFrame> = [];

  const deliverFrame = (frame: MemoryAgentFrame): void => {
    const frames = Option.getOrUndefined(mailbox.value);

    if (frames === undefined) {
      pending.push(frame);

      return;
    }

    Queue.offerUnsafe(frames, frame);
  };

  return {
    accept: (tags) =>
      Effect.sync(() => {
        const pair = makePair(deliverFrame);

        accepted.set(pair.socket, { client: pair.client, server: pair.socket, tags });

        return [pair.response, pair.socket] as const;
      }),
    all: (tag) =>
      Effect.sync(() =>
        Arr.getSomes(
          Arr.map(Array.from(accepted.values()), (pair) =>
            tag === undefined || pair.tags.includes(tag) ? Option.some(pair.server) : Option.none(),
          ),
        ),
      ),
    accepted: () => Array.from(accepted.values()),
    waitUntil: (effect) => effect.pipe(Effect.ignoreCause, Effect.forkChild, Effect.asVoid),
    serve: (handlers) =>
      Effect.gen(function* () {
        const frames = yield* Queue.unbounded<MemoryAgentFrame>();

        yield* Queue.offerAll(frames, pending.splice(0));

        mailbox.value = Option.some(frames);

        yield* Effect.forkScoped(
          Queue.take(frames).pipe(
            Effect.flatMap((frame) =>
              frame.kind === "message"
                ? handlers.message(frame.socket, frame.message)
                : handlers.close(frame.socket, frame.code, frame.reason),
            ),
            Effect.forever,
          ),
        );
      }),
  };
};

/** The low-level check `MemoryAgentObject` uses to tell a memory host from a platform's. */
const isMemoryAgentSockets = (sockets: AgentLiveSockets): sockets is MemoryAgentSockets =>
  "serve" in sockets;

/** Open the object's session over `MemoryHost`: one in-process Harness, no alarm. */
const memorySession = (
  config: AgentConfig,
): Effect.Effect<AgentSession, AgentObjectError, Scope.Scope> =>
  Effect.gen(function* () {
    const context = yield* Layer.build(MemoryHost());
    const agent = yield* PiDurable(config).pipe(Effect.provideContext(context));

    return {
      agent,
      alarm: Effect.void,
      close: agent.close,
      environment: agentEnvironment(agent, config),
    };
  });

/** What `MemoryAgentObject` accepts: the shared object options plus the sockets to accept on. */
export interface MemoryAgentObjectOptions extends AgentObjectOptions {
  /**
   * The live sockets host. Default: `memoryAgentSockets()`. Frames reach the
   * object only through a memory host; pass another `AgentLiveSockets` when
   * something else drives `webSocketMessage`.
   */
  readonly sockets?: AgentLiveSockets;
}

/**
 * The same object ceremony over `MemoryHost`, for tests and local work: the
 * shared `agentObject` with an in-process session, the in-memory socket host,
 * and no instance reset. It owns no process, so the caller's scope closes the
 * Harness.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the definition and options are the resource this factory closes over, as `CloudflareAgentObject(definition, options)`; a pipeable form would invent a self.
export const MemoryAgentObject = (
  definition: AgentDefinition,
  options: MemoryAgentObjectOptions = {},
): Effect.Effect<AgentObjectCore, AgentObjectError, Scope.Scope> =>
  Effect.gen(function* () {
    const sockets = options.sockets ?? memoryAgentSockets();
    const { sockets: _sockets, ...objectOptions } = options;
    const runtime: AgentObjectRuntime = { open: memorySession, sockets };
    const core = yield* agentObject(definition.config, objectOptions, runtime);

    if (isMemoryAgentSockets(sockets)) {
      yield* sockets.serve({ message: core.webSocketMessage, close: core.webSocketClose });
    }

    return core;
  });

/** The route an in-memory object serves its Api at. */
const memoryPath = (options: MemoryAgentObjectOptions): string => {
  const path = options.api?.path;

  return path === undefined || path === "*" ? "/api/agent" : path;
};

/** The route an in-memory object serves live reads at, when it serves them. */
const memoryLivePath = (options: MemoryAgentObjectOptions): Option.Option<string> => {
  if (options.live === undefined) return Option.none();

  const path = options.live.path;

  return Option.some(path === undefined || path === "*" ? "/api/agent/live" : path);
};

/** A server request as a web request, honoring a forwarded route and its body. */
const memoryWebRequest = (request: HttpServerRequest.HttpServerRequest): Effect.Effect<Request> =>
  Effect.gen(function* () {
    const client = HttpServerRequest.toClientRequest(request);
    const absolute = new URL(client.url, "http://agent.local");

    return yield* HttpClientRequest.toWeb(HttpClientRequest.setUrl(client, absolute.href));
  }).pipe(Effect.orDie);

/** The object's `fetch` as the typed client's `FetcherLike`. */
const memoryFetcher = (core: AgentObjectCore): FetcherLike => ({
  fetch: (request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const response = yield* core.fetch(web);

      return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
    }),
});

const memoryConversation = (
  core: AgentObjectCore,
  options: MemoryAgentObjectOptions,
): AgentConversationStub => {
  const path = memoryPath(options);
  const livePath = memoryLivePath(options);
  const fetcher = memoryFetcher(core);
  const client = AgentApi.clientFetcher(fetcher, { path });

  const conversation: AgentConversationStub = {
    path,
    remote: agentRemoteOf(core.session.agent),
    fetch: (request) =>
      Effect.gen(function* () {
        const web = yield* memoryWebRequest(request);

        return yield* core.fetch(web);
      }),
    fetcher,
    client,
    root: agentRootConversation(client),
  };

  return Option.match(livePath, {
    onNone: () => conversation,
    onSome: (live) => ({ ...conversation, livePath: live }),
  });
};

/**
 * Host one agent conversation in the current process as a platform Layer, so
 * the same Worker code that forwards to a Cloudflare Durable Object or a Rivet
 * actor runs over `MemoryHost` in a test.
 *
 * The platform hosts exactly one conversation, like every host: `getByName`
 * answers the same object for any name. Build one platform per conversation.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the definition and options are the resource the Layer closes over, like `MemoryAgentObject(definition, options)`.
export const MemoryAgentPlatform = (
  definition: AgentDefinition,
  options: MemoryAgentObjectOptions = {},
): Effect.Effect<AgentConversationNamespace, AgentObjectError, Scope.Scope> =>
  Effect.map(MemoryAgentObject(definition, options), (core) => ({
    getByName: () => memoryConversation(core, options),
  }));
