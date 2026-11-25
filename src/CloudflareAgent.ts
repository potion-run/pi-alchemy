import * as Cloudflare from "@alchemy.run/cloudflare";
import type {
  DurableObjectGetDurableObjectOptions,
  DurableObjectId,
  DurableObjectJurisdiction,
  DurableObjectLocationHint,
  DurableObjectStub,
} from "@alchemy.run/cloudflare";
import { toHttpClient } from "@alchemy.run/cloudflare/Fetcher";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as S from "effect/String";
import { define as defineAgent, type AgentDefinition } from "./Agent.ts";
import {
  AgentApi,
  AgentApiError,
  type AgentClient,
  type AgentClientFailure,
  type AgentConversation,
  type FetcherLike,
  type HttpEffect,
} from "./AgentApi.ts";
import type { AgentLiveSocket } from "./AgentLive.ts";
import {
  agentObject,
  type AgentObjectCore,
  type AgentObjectOptions,
  type AgentObjectSocketHandlers,
} from "./AgentObject.ts";
import { CloudflareAgentSession, type AgentObjectState } from "./Cloudflare.ts";
import { cloudflareAgentSockets, type CloudflareAgentLiveState } from "./CloudflareAgentLive.ts";
import { AgentDeclarationError } from "./Errors.ts";
import { Models } from "./ModelLock.ts";
import type { PiDurableOptions } from "./PiDurable.ts";

/** What an app may add to a declared agent class: the whole shared object surface. */
export type CloudflareAgentOptions = AgentObjectOptions;

/**
 * What `CloudflareAgent` accepts: a platform-free definition, or the options
 * that name one when the app has no reason to share it with a test. The second
 * form mirrors `PiDurable(input)`, so a definition and a bare config reach the
 * host the same way.
 */
export type CloudflareAgentInput<Name extends string = string> =
  | AgentDefinition<Name>
  | (PiDurableOptions & { readonly name: Name });

const isDefinition = <Name extends string>(
  input: CloudflareAgentInput<Name>,
): input is AgentDefinition<Name> => "kind" in input && input.kind === "AgentDefinition";

const definitionOf = <Name extends string>(
  input: CloudflareAgentInput<Name>,
): AgentDefinition<Name> => {
  if (isDefinition(input)) return input;

  const { name, ...options } = input;

  return defineAgent(name, options);
};

/** The platform's socket wrapper, as these handlers read it: the native socket. */
export interface CloudflareAgentSocket {
  readonly ws: AgentLiveSocket;
}

/**
 * The handlers a declared agent class exports in the generated entry.
 *
 * Typed structurally, not with alchemy's own handler types: this module and the
 * app each import `@alchemy.run/cloudflare`, and a workspace that installs two
 * peer variations would otherwise make the declaration's namespace
 * unassignable to the app's Worker. The runtime keys are the same strings, so
 * the bridge accepts this shape without a cast.
 */
export interface CloudflareAgentHandlers {
  /**
   * An `HttpEffect`, not a function: the Durable Object bridge runs it with the
   * event's `HttpServerRequest` and `Scope` in context, and calls `.pipe` on the
   * value it returns.
   */
  readonly fetch: HttpEffect;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the platform hands the alarm invocation over unparsed; this handler ignores it, so a schema would parse a value nothing reads.
  readonly alarm: (alarmInfo?: unknown) => Effect.Effect<void>;
  readonly webSocketMessage: (
    socket: CloudflareAgentSocket,
    message: string | ArrayBuffer,
  ) => Effect.Effect<void>;
  readonly webSocketClose: (
    socket: CloudflareAgentSocket,
    code: number,
    reason: string,
  ) => Effect.Effect<void>;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the platform hands a socket failure over unparsed; the handler reports or ignores it and never reads the value.
  readonly webSocketError: (socket: CloudflareAgentSocket, error: unknown) => Effect.Effect<void>;
}

/** One object's surface, as the Worker routes to it. */
export interface CloudflareAgentRoute {
  readonly fetch: DurableObjectStub<{}>["fetch"];
}

/** The regions a new conversation object may be placed near. */
export type CloudflareAgentLocationHint = DurableObjectLocationHint;

/** A jurisdiction a conversation object may be kept in. */
export type CloudflareAgentJurisdiction = DurableObjectJurisdiction;

/** What `getByName` and `get` accept, matching alchemy's Durable Object options. */
export type CloudflareAgentGetOptions = DurableObjectGetDurableObjectOptions;

/** A Durable Object id, structurally; the object id is the conversation id. */
export type CloudflareAgentId = DurableObjectId;

/**
 * One conversation object as the typed client sees it: the Worker's fetch
 * route, plus the published `AgentApi` client over the same object.
 *
 * `client` is the default `AgentApi` client. An app that publishes a narrower
 * or middleware-guarded Api builds its own over `fetcher` and `path`, exactly
 * as it would over a Worker service binding:
 * `ChatApi.clientFetcher(stub.fetcher, { path: stub.path })`.
 */
// oxlint-disable-next-line anti-slop-effect/no-test-code-in-src -- "Stub" is alchemy's name for a Durable Object handle, not a test double.
export interface CloudflareAgentStub extends DurableObjectStub<{}> {
  /** The route the object serves `AgentApi` at. */
  readonly path: string;
  /** This object as an `AgentApi` `FetcherLike`, for any `AgentApiClass`. */
  readonly fetcher: FetcherLike;
  /**
   * The default `AgentApi` client for this object; bind a conversation id with
   * `client.conversation(id)`. The declaration must serve `AgentApi`
   * (`api: {}` or a path), and the client lives in the caller's `Scope`.
   */
  readonly client: Effect.Effect<AgentClient, never, Scope.Scope>;
  /**
   * The object's root conversation, resolved through `Conversations.list`.
   *
   * The host opens `root` when it starts, and the list is oldest first, so this
   * is the conversation the host created. The declaration must serve `AgentApi`
   * (`api: {}` or a path). It performs one list request, and the client lives in
   * the caller's `Scope`; resolve it in the effect that uses it.
   */
  readonly root: Effect.Effect<AgentConversation, AgentClientFailure, Scope.Scope>;
}

/** One declared class' namespace: the object id is the conversation id. */
export interface CloudflareAgentNamespace {
  readonly getByName: (name: string, options?: CloudflareAgentGetOptions) => CloudflareAgentStub;
  readonly get: (id: CloudflareAgentId, options?: CloudflareAgentGetOptions) => CloudflareAgentStub;
  readonly idFromName: (name: string) => CloudflareAgentId;
  readonly idFromString: (id: string) => CloudflareAgentId;
  readonly newUniqueId: () => CloudflareAgentId;
  readonly jurisdiction: (jurisdiction: CloudflareAgentJurisdiction) => CloudflareAgentBinding;
}

/**
 * A declared agent as alchemy's Durable Object resource: the namespace a Worker
 * routes through, plus the marker `Cloudflare.DurableObject` carries.
 *
 * The marker makes the inline declaration a real resource value, so it can be
 * passed where a `DurableObjectLike` is expected. A cross-script consumer still
 * needs the class tag and `.from(Host)`, because an inline declaration is hosted
 * by the Worker that yields it.
 */
export interface CloudflareAgentBinding extends CloudflareAgentNamespace {
  readonly kind: Cloudflare.DurableObjectLike["kind"];
  readonly name: string;
}

/**
 * The two phases `Cloudflare.DurableObject` runs for an inline class: the outer
 * Effect yields the object's infrastructure (and is the only phase a plan
 * evaluates), and the inner Effect builds one instance's handlers.
 */
type CloudflareAgentDeclaration = Effect.Effect<
  Effect.Effect<CloudflareAgentHandlers, never, Scope.Scope | Cloudflare.DurableObjectState>,
  never,
  Cloudflare.DurableObjectState
>;

/**
 * `Cloudflare.DurableObject`'s inline overload is typed for a single-stage
 * implementation; this is the two-stage form its runtime actually runs (see
 * `packages/cloudflare/src/Workers/DurableObject.ts`), the same retyping
 * Domain's Cloudflare host does.
 */
// SAFETY: `Cloudflare.DurableObject` accepts this two-stage implementation at runtime; its inline overload infers the implementation's shape instead of the two-phase constructor, so this retype is what gives the declaration its binding-shaped return. The `Worker` requirement is deliberately erased: the app and this package can resolve two peer variations of `@alchemy.run/cloudflare`, and naming `Cloudflare.Worker` here makes the declaration unassignable to the app's Worker. A caller outside a Worker init still fails at runtime with a missing service.
const declare = Cloudflare.DurableObject as unknown as (
  name: string,
  props: { readonly className?: string },
  impl: CloudflareAgentDeclaration,
) => Effect.Effect<CloudflareAgentBinding, never>;

const classNamed = (agentName: string): string => {
  const sanitized = S.replace(/[^A-Za-z0-9_$]/g, "_")(S.trim(agentName));

  if (sanitized.length === 0) {
    return "Agent";
  }

  return /^[A-Za-z_$]/.test(sanitized) ? sanitized : `Agent${sanitized}`;
};

const declarationError = (message: string) => AgentDeclarationError.make({ message });

/**
 * The native state behind alchemy's Effect view. A workerd Durable Object state
 * carries the SQLite storage, the single alarm, and the hibernatable WebSocket
 * API the Cloudflare host calls, and `raw` is that same object.
 */
// SAFETY: `raw` is workerd's own Durable Object state, which carries the SQLite storage and the single alarm this host opens; the adapter narrows it to the members it calls.
const nativeState = (state: Cloudflare.DurableObjectState["Service"]): AgentObjectState =>
  state.raw as unknown as AgentObjectState;

// SAFETY: the same native state carries the hibernatable WebSocket API (`acceptWebSocket`, `getWebSockets`, auto-response); the live transport only calls those members.
const nativeLive = (state: Cloudflare.DurableObjectState["Service"]): CloudflareAgentLiveState =>
  state.raw as unknown as CloudflareAgentLiveState;

/**
 * Alchemy's socket wrapper, as the live transport reads it. The transport only
 * uses the native calls the wrapper exposes as `ws`; keying on the native socket
 * keeps the identity the runtime hands back in `webSocketMessage`.
 */
// SAFETY: the platform wrapper exposes the accepted native socket as `ws`, and that is the identity the transport keys on; it calls only the native `send`/`close`/attachment methods.
const liveSocket = (socket: CloudflareAgentSocket): AgentLiveSocket =>
  socket.ws as unknown as AgentLiveSocket;

/**
 * A web `Response` as alchemy's handler returns it. An upgrade is re-wrapped
 * around its `webSocket` field, because `HttpServerResponse.fromWeb` keeps the
 * status and headers but not the socket a runtime needs to switch protocols.
 */
const responseOf = (response: Response): HttpServerResponse.HttpServerResponse => {
  // SAFETY: workerd's `ResponseInit` and `Response` carry the `webSocket` field an upgrade needs; the DOM declarations this package compiles against do not.
  const webSocket = (response as Response & { readonly webSocket: unknown }).webSocket;

  if (webSocket === undefined || webSocket === null) {
    return HttpServerResponse.fromWeb(response);
  }

  // SAFETY: a 101 response has no body, and `webSocket` is the accepted socket the runtime switches protocols on.
  const upgrade = new Response(null, { status: 101, webSocket } as ResponseInit);

  return HttpServerResponse.raw(upgrade, { status: 101 });
};

/** Await a hook the app may implement synchronously or as an Effect. */
const settle = (call: () => void | Effect.Effect<void>): Effect.Effect<void> =>
  Effect.suspend(() => {
    const result = call();

    return Effect.isEffect(result) ? result : Effect.void;
  });

const socketHook = <A extends ReadonlyArray<unknown>>(
  hook: Option.Option<(...args: A) => void | Effect.Effect<void>>,
  ...args: A
): Effect.Effect<void> =>
  Option.match(hook, {
    onNone: () => Effect.void,
    onSome: (run) => settle(() => run(...args)),
  });

const handlersOf = (
  core: AgentObjectCore,
  socketHandlers: Option.Option<AgentObjectSocketHandlers>,
): CloudflareAgentHandlers => ({
  fetch: Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie);
    const response = yield* core.fetch(web);

    return responseOf(response);
  }),
  alarm: () => core.alarm.pipe(Effect.orDie),
  webSocketMessage: (socket, message) =>
    Effect.gen(function* () {
      const peer = liveSocket(socket);

      yield* core.webSocketMessage(peer, message);
      yield* socketHook(
        Option.flatMap(socketHandlers, (handlers) => Option.fromNullishOr(handlers.message)),
        peer,
        message,
      );
    }),
  webSocketClose: (socket, code, reason) =>
    Effect.gen(function* () {
      const peer = liveSocket(socket);

      yield* core.webSocketClose(peer, code, reason);
      yield* socketHook(
        Option.flatMap(socketHandlers, (handlers) => Option.fromNullishOr(handlers.close)),
        peer,
        code,
        reason,
      );
    }),
  webSocketError: (socket, error) =>
    Effect.gen(function* () {
      const peer = liveSocket(socket);

      yield* core.webSocketError(peer, error);
      yield* socketHook(
        Option.flatMap(socketHandlers, (handlers) => Option.fromNullishOr(handlers.error)),
        peer,
        error,
      );
    }),
});

const agentDurableObjectHandlers = <Name extends string>(
  state: Cloudflare.DurableObjectState["Service"],
  definition: AgentDefinition<Name>,
  options: CloudflareAgentOptions,
): Effect.Effect<CloudflareAgentHandlers, never, Scope.Scope> =>
  Effect.gen(function* () {
    const core = yield* agentObject<never>(definition.config, options, {
      // The object's scope owns the Harness: alchemy provides it for the
      // instance's lifetime, and the bridge closes it when the instance ends.
      open: (config) => CloudflareAgentSession(nativeState(state), config),
      sockets: cloudflareAgentSockets(nativeLive(state)),
      abort: (reason) => state.raw.abort?.(reason),
    }).pipe(Effect.orDie);

    return handlersOf(core, Option.fromNullishOr(options.socketHandlers));
  });

/**
 * The construction phase of a tagged agent Durable Object: run the deploy-time
 * model lock, resolve the object's state, and return the per-instance handlers
 * alchemy's class form expects.
 *
 * Use it from a tagged class when another Worker must bind the agent by
 * identity instead of re-declaring a namespace binding:
 *
 * The host Worker provides the class Layer and declares the tag in its `Deps`
 * (`Cloudflare.Worker<Host, {}, ChatAgent>`); a consumer Worker binds it with
 * `ChatAgent.from(Host)`. No `env` key, `InferEnv`, or second
 * `Cloudflare.DurableObject` declaration is needed.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the definition and options are the resource this helper closes over, like `CloudflareAgent(definition, options)`; a pipeable form would invent a self to pipe into a construction phase.
export const agentDurableObject = <Name extends string>(
  definition: AgentDefinition<Name>,
  options: CloudflareAgentOptions = {},
): Effect.Effect<
  Effect.Effect<CloudflareAgentHandlers, never, Scope.Scope>,
  never,
  Cloudflare.DurableObjectState
> =>
  Effect.gen(function* () {
    // The same deploy-time lock the inline declaration runs. A deployed isolate
    // folds the guard out, so a hibernation wake does not walk the catalog.
    if (globalThis.__ALCHEMY_RUNTIME__ !== true) {
      yield* Models.validate({
        models: definition.config.models,
        settings: definition.config.settings,
      }).pipe(Effect.orDie);
    }

    const state = yield* Cloudflare.DurableObjectState;

    // oxlint-disable-next-line effecttsgo/return-effect-in-gen -- this helper returns the per-instance Effect the Durable Object class form runs for each activation.
    return agentDurableObjectHandlers(state, definition, options);
  });

const implOf = <Name extends string>(
  definition: AgentDefinition<Name>,
  options: CloudflareAgentOptions,
): CloudflareAgentDeclaration =>
  Effect.gen(function* () {
    // The model lock is deploy work. A plan or a local run evaluates this branch
    // (`undefined` in source); a deployed isolate folds it to `false`, so no
    // conversation pays for the catalog walk.
    if (globalThis.__ALCHEMY_RUNTIME__ !== true) {
      yield* Models.validate({
        models: definition.config.models,
        settings: definition.config.settings,
      }).pipe(Effect.orDie);
    }

    const state = yield* Cloudflare.DurableObjectState;

    // oxlint-disable-next-line effecttsgo/return-effect-in-gen -- the inline declaration has the same two-stage contract: this generator returns the per-instance Effect, which the Durable Object bridge runs for each activation.
    return agentDurableObjectHandlers(state, definition, options);
  });

/**
 * A Durable Object's fetch as an `AgentApi` fetcher. The stub keeps the Effect
 * HTTP types; `agentProtocolFetcher` wants an `HttpClient`-shaped fetcher.
 */
export const cloudflareAgentFetcher = (fetch: CloudflareAgentRoute["fetch"]): FetcherLike => {
  const http = toHttpClient({ fetch });

  return { fetch: (request) => http.execute(request) };
};

/** Options for the typed stub `getByName` returns. */
export interface CloudflareAgentStubOptions {
  /** The route the object serves `AgentApi` at. Default: `/api/agent`. */
  readonly path?: string;
}

/** Wrap one object's fetch route as the typed stub `getByName` returns. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature anti-slop-effect/no-test-code-in-src -- the route and its Api path are the whole input, and "Stub" is alchemy's name for a Durable Object handle, not a test double.
export const cloudflareAgentStub = (
  route: CloudflareAgentRoute,
  options: CloudflareAgentStubOptions = {},
): CloudflareAgentStub => {
  const path = options.path ?? "/api/agent";
  const fetcher = cloudflareAgentFetcher(route.fetch);
  const client = AgentApi.clientFetcher(fetcher, { path });

  const root = Effect.gen(function* () {
    const running = yield* client;
    const conversations = yield* running.Conversations.list();
    const conversation = conversations[0];

    if (conversation === undefined) {
      return yield* AgentApiError.make({
        reason: "AgentApiDefect",
        message:
          "The agent object listed no conversations. The host has not opened its root conversation yet. Fix: read `Conversations.list` after the host's first request, or call `Agent.get` with the id the host returned.",
      });
    }

    return running.conversation(conversation.id);
  });

  return { ...route, path, fetcher, client, root };
};

const namespaceOf = (namespace: CloudflareAgentBinding, path?: string): CloudflareAgentBinding => ({
  ...namespace,
  getByName: (name, options) =>
    cloudflareAgentStub(namespace.getByName(name, options), path === undefined ? {} : { path }),
  get: (id, options) =>
    cloudflareAgentStub(namespace.get(id, options), path === undefined ? {} : { path }),
  jurisdiction: (jurisdiction) => namespaceOf(namespace.jurisdiction(jurisdiction), path),
});

/**
 * Declare the pi-durable agent as an inline Cloudflare Durable Object class and
 * return its binding (the namespace plus alchemy's Durable Object marker).
 *
 * The class is hosted by the Worker that yields it, so the app writes no
 * `main`, `className`, `binding`, migration, or `env` type: alchemy derives the
 * class export, the namespace binding, and the SQLite migration from this one
 * declaration, and `Cloudflare.InferEnv` is never involved. Models and secrets
 * are read with `Config` in the same init, which alchemy binds as Worker
 * secrets while it plans and re-reads from the instance's environment at
 * runtime:
 *
 * The model lock runs here, while the stack plans, so a settings reference the
 * configured catalog cannot resolve fails the deploy rather than the first turn.
 * The object id is the conversation id, so the app names the conversation and
 * the host opens `root`: one host, one conversation.
 *
 * For a class another Worker must bind by identity, declare a
 * `Cloudflare.DurableObject` tag and build it with {@link agentDurableObject}.
 * The host Worker then declares the tag in its `Deps`
 * (`Cloudflare.Worker<Host, {}, ChatAgent>`) and a consumer binds it with
 * `ChatAgent.from(Host)`, so no `env` namespace or `InferEnv` is written either.
 * This inline form remains the one-file declaration when nothing else needs the
 * class identity.
 *
 * `CloudflareAgentObject` remains the escape hatch for an app that owns the
 * Durable Object class itself (a `wrangler` deployment, a class that must extend
 * the platform's `DurableObject` base); this declaration is the alchemy path.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the definition and options are the resource this declaration closes over, as `Cloudflare.DurableObject(name, props, impl)`; a pipeable form would invent a self.
export const CloudflareAgent = <Name extends string>(
  input: CloudflareAgentInput<Name>,
  options: CloudflareAgentOptions = {},
): Effect.Effect<CloudflareAgentBinding> => {
  const definition = definitionOf(input);

  if (classNamed(definition.agentName) !== definition.agentName) {
    return Effect.die(
      declarationError(
        `CloudflareAgent cannot name its Durable Object class after the agent "${definition.agentName}", because a class is exported under a JavaScript identifier. Fix: name the agent with letters, digits, \`_\`, or \`$\` in \`Agent.define("${classNamed(definition.agentName)}", ...)\`.`,
      ),
    );
  }

  const apiPath = options.api?.path;
  const path = apiPath === undefined || apiPath === "*" ? undefined : apiPath;

  return Effect.map(declare(definition.agentName, {}, implOf(definition, options)), (namespace) =>
    namespaceOf(namespace, path),
  );
};
