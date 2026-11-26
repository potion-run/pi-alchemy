// upstream: @alchemy.run/cloudflare src/Workers/DurableObject.ts — see docs/upstream.md; `pnpm check:upstream` tracks the pinned fingerprint.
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
import type * as Scope from "effect/Scope";
import * as S from "effect/String";
import { define as defineAgent, isAgentDefinition, type AgentDefinition } from "./Agent.ts";
import {
  AgentApi,
  agentRemoteOfRpc,
  agentRootConversation,
  remoteHandlersOf,
  type AgentClient,
  type AgentClientFailure,
  type AgentConversation,
  type AgentConversationNamespace,
  type AgentConversationStub,
  type AgentRemote,
  type AgentRemoteRpc,
  type FetcherLike,
  type HttpEffect,
} from "./AgentApi.ts";
import type { AgentLiveSocket } from "./AgentLive.ts";
import { agentObject, type AgentObjectCore, type AgentObjectOptions } from "./AgentObject.ts";
import { CloudflareAgentSession, type AgentObjectState } from "./Cloudflare.ts";
import { cloudflareAgentSockets, type CloudflareAgentLiveState } from "./CloudflareAgentLive.ts";
import { AgentDeclarationError, AgentPlatformError } from "./Errors.ts";
import { messageOf } from "./Message.ts";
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

const definitionOf = <Name extends string>(
  input: CloudflareAgentInput<Name>,
): AgentDefinition<Name> => {
  if (isAgentDefinition<Name>(input)) return input;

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
export interface CloudflareAgentHandlers extends AgentRemoteRpc {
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
export interface CloudflareAgentRoute extends Partial<AgentRemoteRpc> {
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
  /** The route the object serves live reads at, when it has one. */
  readonly livePath?: string;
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
  /** The object's flat RPC surface, for the Worker's Api server. */
  readonly remote: AgentRemote;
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
 * The platform's view of the core, one handler per Durable Object event. The
 * app's socket hooks are not re-applied here: {@link agentObject} is their
 * single owner, so each app hook runs once per event. The fetch handler is an
 * `HttpEffect`, and the core returns `HttpServerResponse`, so a live upgrade's
 * `101` reaches alchemy's bridge with its socket intact; the bridge converts it
 * to a web `Response` once at the platform edge.
 */
const handlersOf = (core: AgentObjectCore): CloudflareAgentHandlers => ({
  fetch: Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie);

    return yield* core.fetch(web);
  }),
  alarm: () => core.alarm.pipe(Effect.orDie),
  webSocketMessage: (socket, message) => core.webSocketMessage(liveSocket(socket), message),
  webSocketClose: (socket, code, reason) => core.webSocketClose(liveSocket(socket), code, reason),
  webSocketError: (socket, error) => core.webSocketError(liveSocket(socket), error),
  ...remoteHandlersOf(core.remote),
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

    return handlersOf(core);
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
        agent: definition.config.agent,
      }).pipe(Effect.orDie);
    }

    const state = yield* Cloudflare.DurableObjectState;

    // oxlint-disable-next-line effecttsgo/return-effect-in-gen -- this helper returns the per-instance Effect the Durable Object class form runs for each activation.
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
  /** The route the object serves live reads at, when it has one. */
  readonly livePath?: string;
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

  const root = agentRootConversation(client);

  const stub: CloudflareAgentStub = {
    ...route,
    path,
    fetcher,
    client,
    root,
    // SAFETY: the Durable Object bridge exposes every method in `AgentRemoteRpc`; the structural route type is partial only so a test can provide a bare fetch.
    remote: agentRemoteOfRpc(route as AgentRemoteRpc),
  };

  return options.livePath === undefined ? stub : { ...stub, livePath: options.livePath };
};

const namespaceOf = (
  namespace: CloudflareAgentBinding,
  path?: string,
  livePath?: string,
): CloudflareAgentBinding => {
  const withPath = path === undefined ? {} : { path };
  const withLivePath = livePath === undefined ? {} : { livePath };
  const stubOptions: CloudflareAgentStubOptions = { ...withPath, ...withLivePath };

  return {
    ...namespace,
    getByName: (name, options) =>
      cloudflareAgentStub(namespace.getByName(name, options), stubOptions),
    get: (id, options) => cloudflareAgentStub(namespace.get(id, options), stubOptions),
    jurisdiction: (jurisdiction) =>
      namespaceOf(namespace.jurisdiction(jurisdiction), path, livePath),
  };
};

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
  const live = options.live;

  const livePath =
    live === undefined
      ? undefined
      : live.path === undefined || live.path === "*"
        ? "/api/agent/live"
        : live.path;

  return Effect.map(
    declare(definition.agentName, {}, agentDurableObject(definition, options)),
    (namespace) => namespaceOf(namespace, path, livePath),
  );
};

/** The neutral stub a Worker forwards to, over the bound Durable Object. */
const cloudflareConversationStub = (stub: CloudflareAgentStub): AgentConversationStub => {
  const conversation: AgentConversationStub = {
    path: stub.path,
    remote: stub.remote,
    fetch: (request) =>
      stub.fetch(request).pipe(
        Effect.mapError((cause) =>
          AgentPlatformError.make({
            message: `The Cloudflare object for this conversation could not answer. Cause: ${messageOf(cause)}. Fix: retry the request; if it repeats, check the Durable Object's logs and that its route is still declared.`,
            cause,
          }),
        ),
      ),
    fetcher: stub.fetcher,
    client: stub.client,
    root: stub.root,
  };

  return stub.livePath === undefined ? conversation : { ...conversation, livePath: stub.livePath };
};

/** The part of an app-owned class a Worker's conversation namespace needs. */
// oxlint-disable-next-line anti-slop-effect/no-test-code-in-src -- "Stub" is alchemy's name for a Durable Object handle, not a test double.
export interface CloudflareAgentObjectStub {
  readonly getByName: (name: string, options?: CloudflareAgentGetOptions) => object;
}

/**
 * Adapt an app-owned class namespace (a `Cloudflare.DurableObject<Session>`
 * binding) to the neutral conversation namespace, so `AgentApi.serve` reaches
 * the object's flat remote methods. Alchemy's binding proxies each class method
 * through `makeRpcStub`, so the typed promise methods are Effects and Streams at
 * runtime; the class must expose the methods from `CloudflareAgentObject`.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the namespace and its routes are the whole input, like `cloudflareAgentConversations(namespace)`.
export const cloudflareAgentObjectConversations = (
  namespace: CloudflareAgentObjectStub,
  options: CloudflareAgentStubOptions = {},
): AgentConversationNamespace => ({
  getByName: (name, getOptions) => {
    // SAFETY: alchemy's typed binding keeps the class's promise signatures but proxies every method through `makeRpcStub`, which returns Effects/Streams; the alchemy binding's `fetch` is already `HttpEffect`-typed.
    const route = namespace.getByName(name, getOptions) as CloudflareAgentRoute;

    return cloudflareConversationStub(cloudflareAgentStub(route, options));
  },
});

/** Adapt one declared class' namespace to the neutral conversation namespace. */
export const cloudflareAgentConversations = (
  namespace: CloudflareAgentBinding,
): AgentConversationNamespace => ({
  getByName: (name, options) => cloudflareConversationStub(namespace.getByName(name, options)),
});

/**
 * The Cloudflare platform: declare the agent's Durable Object in the Worker
 * init and expose the conversation namespace the Worker forwards to.
 *
 * This is the platform half of the alchemy-style swap. The Worker yields the
 * namespace and never names the Durable Object class, binding, or migration;
 * yield `CloudflareAgentPlatform` on Cloudflare and `RivetAgentPlatform` on
 * Rivet, and the Worker code stays the same.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the definition and options are the platform's whole input, like `CloudflareAgent(definition, options)`.
export const CloudflareAgentPlatform = (
  input: CloudflareAgentInput,
  options: CloudflareAgentOptions = {},
): Effect.Effect<AgentConversationNamespace> =>
  Effect.map(CloudflareAgent(input, options), cloudflareAgentConversations);
