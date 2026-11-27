// upstream: @alchemy.run/domain packages/domain/src/Api.ts — see docs/upstream.md; `pnpm check:upstream` tracks the pinned fingerprint.
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop-effect/require-service-make-layer, anti-slop-effect/no-service-parameters -- this module is the erased RPC adapter: `RpcClient.make` returns a per-tag record, the group's own tag list is the only narrowing evidence, and `Client` is bound to the caller's protocol as alchemy's `Api.layerClient` binds it. Every value crossing the boundary is encoded by the RPC codec. */
/* oxlint-disable effecttsgo/unstable-api-usage -- effect/rpc and effect/reactivity are this module's contract: the agent's published surface is an RPC group, and the typed client/atoms are generated from it. effect is pinned exactly, so the adapter moves with it. */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
  Agent as ResolvedAgent,
  AgentChange,
  CommitChange,
  ConversationId,
  ConversationRecord,
  Cursor,
  EntryId,
  EntryRecord,
  ModelRef,
  Page,
  SubmissionDraft,
  SubmissionId,
  SubmissionRecord,
  TaskGraph,
  Tx,
} from "@earendil-works/pi-durable";
import { defineDocFamily } from "@earendil-works/pi-durable";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import type * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRpc from "effect/reactivity/AtomRpc";
import * as Rec from "effect/Record";
import * as Ref from "effect/Ref";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientTypes from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import type { AgentRoutes } from "./AgentRoutes.ts";
import {
  AgentApiConfigError,
  AgentPlatformError,
  AgentRequestError,
  AgentStartError,
} from "./Errors.ts";
import { messageOf } from "./Message.ts";
import * as Middleware from "./Middleware.ts";
import { agentRequestOf, type AgentHandle } from "./PiDurable.ts";
import {
  AcceptedSchema,
  AgentInfoSchema,
  CommandId,
  ConversationFrameSchema,
  ConversationListFrameSchema,
  ConversationRecordSchema,
  CursorSchema,
  EntryPageSchema,
  IdSchema,
  ModelRefSchema,
  SubmissionDraftBody,
  SubmissionSnapshotSchema,
  TaskGraphSchema,
  ThinkingLevelSchema,
  type Accepted,
  type AgentInfo,
  type ConversationFrame,
  type ConversationListFrame,
  type SubmissionSnapshot,
} from "./Protocol.ts";

export type { Accepted };

// ------------------------------------------------------------------ errors

/**
 * What an `AgentApi` call can fail with: the tag of the failure the agent
 * reported, and its message, which names the fix. The field is `reason` so the
 * error's own `_tag` stays `AgentApiError` on the wire.
 */
export class AgentApiError extends Schema.TaggedError<
  AgentApiError,
  { readonly brand: unique symbol }
>()("AgentApiError", {
  reason: Schema.String,
  message: Schema.String,
}) {}

/** The reason a transport or gateway failure gets when it crosses the Worker boundary. */
export const AgentApiUnavailableReason = "AgentApiUnavailable";

const apiError = (error: AgentRequestError | AgentStartError): AgentApiError =>
  AgentApiError.make({ reason: error._tag, message: error.message });

/** Map the seam's typed failures onto the one error the RPC surface declares. */
const mapErrors = <A>(
  effect: Effect.Effect<A, AgentRequestError | AgentStartError>,
): Effect.Effect<A, AgentApiError> => effect.pipe(Effect.mapError(apiError));

/**
 * A handler or a middleware threw instead of failing. The RPC client must see a
 * typed error, so the defect becomes one; the message keeps the cause because
 * the client cannot read the server's logs.
 */
const apiDefect = (cause: Cause.Cause<unknown>): AgentApiError => {
  const defect = Cause.squash(cause);

  return AgentApiError.make({
    reason: "AgentApiDefect",
    message: `The agent API handler failed unexpectedly. Cause: ${messageOf(defect)}. Fix: retry the call, then check the host's \`onReport\` output if the defect repeats.`,
  });
};

/** Every handler's boundary: a defect never reaches the client as a raw defect. */
const guard = <A>(effect: Effect.Effect<A, AgentApiError>): Effect.Effect<A, AgentApiError> =>
  effect.pipe(Effect.catchDefect((defect) => Effect.fail(Cause.die(defect).pipe(apiDefect))));

/** The stream form of `guard`: preserve typed causes, map a cause with a defect. */
const guardStream = <A>(stream: Stream.Stream<A, AgentApiError>): Stream.Stream<A, AgentApiError> =>
  stream.pipe(
    Stream.catchCause((cause) =>
      Cause.hasDies(cause) ? Stream.fail(cause.pipe(apiDefect)) : Stream.failCause(cause),
    ),
  );

const requestOf = <A>(
  what: string,
  fix: string,
  call: () => Promise<A>,
): Effect.Effect<A, AgentApiError> => mapErrors(agentRequestOf(what, fix, call));

const commit = <A>(
  agent: AgentHandle,
  what: string,
  fix: string,
  change: (tx: Tx) => Promise<A>,
): Effect.Effect<A, AgentApiError> =>
  requestOf(what, fix, () => agent.harness.commit(change, BACKGROUND_CONTEXT));

// ------------------------------------------------------------------ surface

/** The entries-page query, shared by `Entries.list` and every client surface. */
export const EntriesQueryFields = {
  minEntryId: Schema.optionalKey(IdSchema),
  maxEntryId: Schema.optionalKey(IdSchema),
  order: Schema.optionalKey(Schema.Literals(["ascending", "descending"])),
  take: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)))),
  after: Schema.optionalKey(CursorSchema),
} satisfies Schema.Struct.Fields;

/**
 * The model/thinking change, shared by `Conversation.configure` and every client
 * surface. `null` clears a field; an absent key leaves it as it is.
 */
export const ConfigureConversationFields = {
  model: Schema.optionalKey(ModelRefSchema.pipe(Schema.NullOr)),
  thinkingLevel: Schema.optionalKey(ThinkingLevelSchema.pipe(Schema.NullOr)),
} satisfies Schema.Struct.Fields;

const SubmissionPayload = {
  conversationId: IdSchema,
  submissionId: IdSchema,
};

/** Admit one submission. `commandId` becomes the durable `requestId`, so a retry is idempotent. */
const Submit = Rpc.make("Submit", {
  payload: {
    conversationId: IdSchema,
    draft: SubmissionDraftBody,
    commandId: Schema.optionalKey(CommandId),
  },
  success: AcceptedSchema,
  error: AgentApiError,
});

/**
 * Create an ownerless conversation. With `commandId`, the creation is retry
 * safe: the same id returns the conversation the first call created. Without
 * one, each call creates a new conversation.
 */
const CreateConversation = Rpc.make("CreateConversation", {
  payload: { commandId: Schema.optionalKey(CommandId) },
  success: Schema.Struct({ conversationId: IdSchema }),
  error: AgentApiError,
});

/**
 * Fork a conversation at one visible entry. With `commandId`, the fork is
 * retry safe: the same id and target return the fork the first call created.
 * Without one, each call creates a new fork.
 */
const ForkConversation = Rpc.make("ForkConversation", {
  payload: {
    conversationId: IdSchema,
    entryId: IdSchema,
    commandId: Schema.optionalKey(CommandId),
  },
  success: Schema.Struct({ conversationId: IdSchema }),
  error: AgentApiError,
});

/** The durable record of one submission, as a client renders its acknowledgement. */
const SubmissionStatus = Rpc.make("Submission.status", {
  payload: SubmissionPayload,
  success: SubmissionSnapshotSchema,
  error: AgentApiError,
});

/** The settled (`done` | `unanswered`) record of one submission; waits across a reopen. */
const SubmissionWait = Rpc.make("Submission.wait", {
  payload: SubmissionPayload,
  success: SubmissionSnapshotSchema,
  error: AgentApiError,
});

/** One conversation's configured model, thinking level, and offered tools. */
const ReadAgent = Rpc.make("Agent.get", {
  payload: { conversationId: IdSchema },
  success: AgentInfoSchema,
  error: AgentApiError,
});

/** One conversation's snapshot, then the operations that advance it. */
const WatchConversation = Rpc.make("Conversation.watch", {
  payload: {
    conversationId: IdSchema,
    from: Schema.optionalKey(IdSchema),
    min: Schema.optionalKey(IdSchema),
    max: Schema.optionalKey(IdSchema),
  },
  success: ConversationFrameSchema,
  error: AgentApiError,
  stream: true,
});

/**
 * Change the conversation's stored model and thinking level. `null` clears a
 * field, an absent field leaves it as it is; the result is the new info.
 */
const ConfigureConversation = Rpc.make("Conversation.configure", {
  payload: {
    conversationId: IdSchema,
    ...ConfigureConversationFields,
  },
  success: AgentInfoSchema,
  error: AgentApiError,
});

/** The live task graph. */
const WatchActivity = Rpc.make("Activity.watch", {
  success: TaskGraphSchema,
  error: AgentApiError,
  stream: true,
});

/** One page of a conversation's fork-aware history. */
const ListEntries = Rpc.make("Entries.list", {
  payload: {
    conversationId: IdSchema,
    ...EntriesQueryFields,
  },
  success: EntryPageSchema,
  error: AgentApiError,
});

/** Every conversation this host owns, oldest first. */
const ListConversations = Rpc.make("Conversations.list", {
  success: Schema.Array(ConversationRecordSchema),
  error: AgentApiError,
});

/** The conversation list, then each committed conversation change. */
const WatchConversations = Rpc.make("Conversations.watch", {
  success: ConversationListFrameSchema,
  error: AgentApiError,
  stream: true,
});

/** Build a named agent Api, optionally publishing another Api's calls or a middleware list. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the name and its options are the whole input, as `Domain.Api(name, options)` has it; a pipeable form would make the name the `this`.
export const makeAgentApi = <
  const Name extends string,
  const Serve extends AgentApiGroup | ReadonlyArray<AgentApiGroup> = never,
  const Ms extends Middleware.List = readonly [],
>(
  name: Name,
  options: AgentApiMakeOptions<Serve, Ms> = {},
): AgentApiClass<Name, Middleware.ApplyAll<AgentRpcs | ServableRpcs<NonNullable<Serve>>, Ms>> => {
  const served = options.serve;

  const extra =
    served === undefined
      ? []
      : Arr.isArray(served)
        ? // SAFETY: `Arr.isArray` proved the option is the array form of `Serve`.
          Arr.flatMap(served as ReadonlyArray<AgentApiGroup>, (group) =>
            Array.from(group.requests.values()),
          )
        : // SAFETY: the option is neither absent nor an array, so it is the single-group form of `Serve`.
          Array.from((served as AgentApiGroup).requests.values());

  return buildAgentApi<Name, Middleware.ApplyAll<AgentRpcs | ServableRpcs<NonNullable<Serve>>, Ms>>(
    name,
    [...agentRequests, ...extra],
    options.middleware ?? [],
  );
};

/**
 * The agent's published language: what a browser, an MCP client, a CLI, or an
 * in-process tool may do with one host's conversation.
 *
 * It mirrors `@alchemy.run/domain`'s `Api` conventions rather than inventing a
 * new transport: commands take a `commandId` for idempotent retries, live reads
 * are streams, entries are a paged read, and every failure is one typed error.
 * The Harness stays on the server; `AgentHandle.harness` is the in-process
 * escape hatch.
 */
const agentRequests = [
  Submit,
  CreateConversation,
  ForkConversation,
  SubmissionStatus,
  SubmissionWait,
  ReadAgent,
  WatchConversation,
  ConfigureConversation,
  WatchActivity,
  ListEntries,
  ListConversations,
  WatchConversations,
] as const;

const FullAgentApi = RpcGroup.make(...agentRequests);

/** Every call the full agent language publishes. */
export type AgentRpcs = RpcGroup.Rpcs<typeof FullAgentApi>;

/** Every tag the full agent language publishes. */
export type AgentApiTag = AgentRpcs["_tag"];

/**
 * What each call does, for the surfaces that publish only a name: `AgentCli`'s
 * subcommand help and `AgentMcp`'s tool descriptions. It lives beside the RPC
 * declarations so a new call's description is added with the call.
 */
export const AgentApiDescriptions: Readonly<Record<AgentApiTag, string>> = {
  Submit:
    "Admit one submission. A `commandId` becomes the durable `requestId`, so a retry is idempotent.",
  CreateConversation:
    "Create an ownerless conversation. With a `commandId`, a retry returns the conversation the first call created.",
  ForkConversation:
    "Fork a conversation at one visible entry. With a `commandId`, a retry returns the fork the first call created.",
  "Submission.status":
    "Read the durable record of one submission, as a client renders its acknowledgement.",
  "Submission.wait":
    "Wait for one submission to settle across a host reopen, then return its record.",
  "Agent.get": "Read a conversation's configured model, thinking level, and offered tools.",
  "Conversation.watch": "Watch one conversation: a snapshot, then each committed change.",
  "Conversation.configure":
    "Change a conversation's stored model and thinking level. `null` clears a field; an absent field leaves it as it is.",
  "Activity.watch": "Watch the live task graph of every conversation this host owns.",
  "Entries.list": "List one page of a conversation's fork-aware history.",
  "Conversations.list": "List every conversation this host owns, oldest first.",
  "Conversations.watch":
    "Watch the conversation list: a snapshot, then each committed conversation.",
};

export interface AgentApiSubsetOptions<Expose extends ReadonlyArray<string>> {
  /** The calls to publish. Nothing is exposed unless it is named. */
  readonly expose: Expose;
}

type AgentApiRpc<Expose extends ReadonlyArray<string>> = AgentRpcs extends infer R
  ? R extends Rpc.Any
    ? Rpc.Tag<R> extends Expose[number]
      ? R
      : never
    : never
  : never;

// ----------------------------------------------------------------- payloads

export interface SubmitPayload {
  readonly conversationId: number;
  readonly draft: SubmissionDraft;
  readonly commandId?: string;
}

export interface CreateConversationPayload {
  /**
   * Retry key: the same id returns the conversation the first call created.
   * Without one, each call creates a new conversation.
   */
  readonly commandId?: string;
}

export interface ForkConversationPayload {
  readonly conversationId: number;
  readonly entryId: number;
  /**
   * Retry key: the same id and target return the fork the first call created.
   * Without one, each call creates a new fork.
   */
  readonly commandId?: string;
}

export interface SubmissionPayload {
  readonly conversationId: number;
  readonly submissionId: number;
}

export interface ConversationWatchPayload {
  readonly conversationId: number;
  readonly from?: number;
  readonly min?: number;
  readonly max?: number;
}

export interface ConfigureConversationPayload {
  readonly conversationId: number;
  /** `null` clears the stored model; an absent field leaves it unchanged. */
  // oxlint-disable-next-line enfect/prefer-option-over-null -- the RPC payload carries `null` for "clear" and an absent key for "unchanged"; `Option` cannot encode both.
  readonly model?: ModelRef | null;
  /** `null` clears the stored level; an absent field leaves it unchanged. */
  // oxlint-disable-next-line enfect/prefer-option-over-null -- the RPC payload carries `null` for "clear" and an absent key for "unchanged"; `Option` cannot encode both.
  readonly thinkingLevel?: ModelThinkingLevel | null;
}

export interface GetAgentPayload {
  readonly conversationId: number;
}

export interface EntriesPayload {
  readonly conversationId: number;
  readonly minEntryId?: number;
  readonly maxEntryId?: number;
  readonly order?: "ascending" | "descending";
  readonly take?: number;
  readonly after?: Cursor;
}

/**
 * Per-call request headers, so the caller's identity (an `Authorization`
 * header, a session cookie) travels with every call, streams included.
 */
export interface AgentCallOptions {
  readonly headers?: Headers.Input;
}

// ------------------------------------------------------------------ the Api

// The Api class, its protocol clients, and the `Client`/`layerClient` pair are
// adapted from `@alchemy.run/domain`'s `src/Api.ts`
// (https://github.com/alchemy-run/alchemy, Apache-2.0); see NOTICE.

/** A published RPC group, read structurally: the calls it holds, by tag. */
export interface AgentApiGroup {
  readonly requests: ReadonlyMap<string, Rpc.Any>;
}

/** Type-level identity of an agent Api's client service, as `Domain.Api.ClientKey` is for a domain. */
export interface ClientKey<Name extends string> {
  readonly "~potion/pi-alchemy/AgentApi/Client": Name;
}

/**
 * The handler an alchemy host accepts as its `fetch`: one request in, the
 * server's response out. It is declared here rather than imported from
 * `alchemy/Http` so the root barrel never depends on alchemy at runtime.
 */
export type HttpEffect = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  HttpServerError.HttpServerError | HttpBody.HttpBodyError,
  HttpServerRequest.HttpServerRequest | Scope.Scope
>;

/**
 * The slice of a Cloudflare `Fetcher` binding an agent client calls. alchemy's
 * `Fetcher.fetch(HttpClientRequest)` has exactly this shape, so a frontend
 * Worker bound with `Cloudflare.InferEnv` reaches the agent with no URL and no
 * CORS.
 */
export interface FetcherLike {
  fetch(
    request: HttpClientRequest.HttpClientRequest,
  ): Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;
}

/**
 * One conversation object as a platform routes to it. This is the neutral
 * shape every platform Layer exposes, so a Worker names the conversation and
 * forwards the request without knowing whether the object is a Durable Object,
 * a Rivet actor, or an in-process host.
 */
// oxlint-disable-next-line anti-slop-effect/no-test-code-in-src -- "Stub" is alchemy's name for a platform handle, not a test double.
export interface AgentConversationStub {
  /** The route the object serves `AgentApi` at. */
  readonly path: string;
  /** The route the object serves live reads at, when it has one. */
  readonly livePath?: string;
  /** Forward one HTTP or WebSocket request to the object. */
  readonly fetch: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, AgentPlatformError>;
  /** The object as an `AgentApi` `FetcherLike`, for any `AgentApiClass`. */
  readonly fetcher: FetcherLike;
  /** The default `AgentApi` client for this object; it lives in the caller's `Scope`. */
  readonly client: Effect.Effect<AgentClient, never, Scope.Scope>;
  /** The object's root conversation, resolved through `Conversations.list`. */
  readonly root: Effect.Effect<AgentConversation, AgentClientFailure, Scope.Scope>;
  /** The object's operation surface, for a Worker that serves the Api itself. */
  readonly remote: AgentRemote;
}

/** A platform's placement hint for a new conversation object. */
export type AgentConversationLocationHint =
  | "wnam"
  | "enam"
  | "sam"
  | "weur"
  | "eeur"
  | "apac"
  | "oc"
  | "afr"
  | "me";

/** What `getByName` accepts from a platform that places new objects. */
export interface AgentConversationGetOptions {
  /** Create a new object near this region. Existing objects do not move. */
  readonly locationHint?: AgentConversationLocationHint;
}

/** Every conversation object a platform exposes, by name. */
export interface AgentConversationNamespace {
  readonly getByName: (
    name: string,
    options?: AgentConversationGetOptions,
  ) => AgentConversationStub;
}

/** How a Worker maps a public conversation request onto the object's route. */
export interface AgentForwardOptions {
  /** The conversation object a request belongs to. */
  readonly conversationOf: (request: HttpServerRequest.HttpServerRequest) => string;
  /**
   * The object-local route a public request maps to. Default: the stub's
   * `livePath` when the public path already equals it, otherwise its `path`.
   */
  readonly pathOf?: (
    request: HttpServerRequest.HttpServerRequest,
    stub: AgentConversationStub,
  ) => string;
}

/** A server request carries a path, not an absolute URL; this is the base for parsing it. */
const requestBase = "http://agent.local";

/**
 * The public request's URL on a rewritten route. A route that names no query
 * keeps the public one, so an app-owned route's `?path=...` still reaches the
 * object; a route that carries its own query wins.
 */
const routeUrl = (current: URL, path: string): URL => {
  const target = new URL(path, current);

  if (!Str.includes("?")(path)) target.search = current.search;

  return target;
};

/** The route an unrewritten public request maps to. */
const forwardPathOf = (
  request: HttpServerRequest.HttpServerRequest,
  stub: AgentConversationStub,
): string => {
  const pathname = new URL(request.url, requestBase).pathname;

  if (stub.livePath === undefined) return stub.path;

  return pathname === stub.livePath || Str.endsWith(stub.livePath)(pathname)
    ? stub.livePath
    : stub.path;
};

/**
 * Forward one public conversation request to the object the platform named.
 *
 * The Worker names the conversation; the platform supplies the namespace. The object keeps its own route, so a public session path is
 * rewritten to the route the object serves before forwarding. The same
 * function carries an HTTP call and a live WebSocket upgrade.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the namespace and its route mapping are the whole input; a pipeable form would pick one arbitrarily.
export const agentApiForward = (
  conversations: AgentConversationNamespace,
  options: AgentForwardOptions,
): HttpEffect =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const stub = conversations.getByName(options.conversationOf(request));
    const path = (options.pathOf ?? forwardPathOf)(request, stub);
    const current = new URL(request.url, requestBase);

    if (current.pathname === path) return yield* stub.fetch(request);

    // Rebuild the native request the transport will actually use. A
    // `modify({ url })` override is dropped by a fetch that forwards
    // `HttpServerRequest.toWeb`'s source request unchanged.
    const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie);
    const rewritten = new Request(routeUrl(current, path), web);

    return yield* stub.fetch(HttpServerRequest.fromWeb(rewritten));
  }).pipe(
    Effect.catchTag("AgentPlatformError", () =>
      Effect.logError("The agent host could not answer the forwarded request").pipe(
        Effect.as(
          HttpServerResponse.text("The agent host could not answer the request.", {
            status: 502,
          }),
        ),
      ),
    ),
  );

/**
 * Resolve the first conversation a host opened, the one its object serves.
 * A platform stub exposes this as `root`; every adapter shares the same
 * lookup so a reopen does not lose the conversation.
 */
export const agentRootConversation = (
  client: Effect.Effect<AgentClient, never, Scope.Scope>,
): Effect.Effect<AgentConversation, AgentClientFailure, Scope.Scope> =>
  Effect.gen(function* () {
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

/** Every middleware refusal the Api's calls can answer with; `never` when it declares none. */
type MiddlewareErrorsOf<Rpcs extends Rpc.Any> =
  Rpcs extends Rpc.Rpc<string, any, any, any, infer Middleware, any>
    ? Middleware extends { readonly error: infer Error extends Schema.Top }
      ? Error["Type"]
      : never
    : never;

/** One call's failure: the Api's error, a middleware refusal, or the transport. */
export type AgentClientFailure<Rpcs extends Rpc.Any = AgentRpcs> =
  | AgentApiError
  | RpcClientError.RpcClientError
  | MiddlewareErrorsOf<Rpcs>;

/**
 * Whether a live-read failure is worth retrying with the same credentials.
 *
 * A typed `AgentApiError` and a middleware denial are decided: the next
 * request asks the same question and gets the same answer. A transport failure
 * is retryable, except a protocol defect and a status rejection, which are not
 * transient. The default live-read schedule uses this predicate; a caller that
 * wants a different policy passes its own schedule to `resumableConversation`.
 */
const GATEWAY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/** The status a serialized `StatusCodeError` carries, when it is one. */
const statusOf = (failure: RpcClientError.RpcClientError): Option.Option<number> => {
  const reason = failure.reason;

  if (!Schema.is(HttpClientError.HttpClientErrorSchema)(reason)) return Option.none();

  if (reason.kind !== "StatusCodeError") return Option.none();

  const cause: unknown = reason.cause;

  if (!Predicate.isObject(cause)) return Option.none();

  const response = "response" in cause ? cause.response : undefined;

  if (!Predicate.isObject(response) || !("status" in response)) return Option.none();

  return Predicate.isNumber(response.status) ? Option.some(response.status) : Option.none();
};

export const isTransientAgentFailure = (failure: AgentClientFailure): boolean => {
  // A server-side adapter manufactures this when the transport to the object
  // or gateway is gone; it is not a decision about the request.
  if (Schema.is(AgentApiError)(failure)) return failure.reason === AgentApiUnavailableReason;

  if (!Schema.is(RpcClientError.RpcClientError)(failure)) return false;

  if (Schema.is(RpcClientError.RpcClientDefect)(failure.reason)) return false;

  // A 4xx is the server's decision; gateway 5xx and transport failures are not.
  if (Schema.is(HttpClientError.HttpClientErrorSchema)(failure.reason)) {
    return (
      failure.reason.kind !== "StatusCodeError" ||
      GATEWAY_STATUSES.has(Option.getOrElse(statusOf(failure), () => 0))
    );
  }

  return true;
};

/** Keep the schedule's backoff, but stop it on a failure the server decided. */
const transientRetry = (schedule: Schedule.Schedule<unknown>): Schedule.Schedule<unknown> =>
  Schedule.while(schedule, (metadata) =>
    isTransientAgentFailure(metadata.input as AgentClientFailure),
  );

type UnionToIntersection<U> = (U extends unknown ? (u: U) => void : never) extends (
  i: infer I,
) => void
  ? I
  : never;

/**
 * The calls that belong to one conversation. They live on
 * `client.conversation(id)`, never on the bare client, so there is exactly one
 * way to reach a conversation and no payload repeats its id.
 */
type ConversationScopedTag =
  | "Submit"
  | `Submission.${string}`
  | `Agent.${string}`
  | `Conversation.${string}`
  | `Entries.${string}`;

/** One branch of a nested client: `"Conversation.watch"` becomes `{ Conversation: { watch } }`. */
type NestTag<Tag extends string, Call> = Tag extends `${infer Head}.${infer Rest}`
  ? { readonly [K in Head]: NestTag<Rest, Call> }
  : { readonly [K in Tag]: Call };

type CallOf<R extends Rpc.Any> = RpcClientTypes.RpcClient.From<
  R,
  RpcClientError.RpcClientError
>[R["_tag"]];

/**
 * The calls grouped by the thing they read, as alchemy's `ApiClient` groups a
 * domain Api. A conversation's own calls are not here: they hang off
 * `conversation(id)`.
 */
type NestedClient<Rpcs extends Rpc.Any> = UnionToIntersection<
  Rpcs extends infer R extends Rpc.Any
    ? R["_tag"] extends ConversationScopedTag
      ? never
      : NestTag<R["_tag"], CallOf<R>>
    : never
>;

/** The flat, callable shape of an agent client: every call by tag, at the root. */
type FlatClient<Rpcs extends Rpc.Any> = RpcClientTypes.RpcClient.Flat<
  Rpcs,
  RpcClientError.RpcClientError
>;

/**
 * The typed client of an agent Api: the host-wide calls grouped by resource
 * (`client.Conversations.list`, `client.CreateConversation`), `conversation(id)`
 * for one conversation's calls, and every call by tag as the root signature
 * (`client("Submit", payload)`) — the flat form atoms and a tool bridge consume.
 */
export type AgentClient<Rpcs extends Rpc.Any = AgentRpcs> = FlatClient<Rpcs> &
  NestedClient<Rpcs> &
  VoidCallOverrides<Rpcs> & {
    /** Bind the conversation id every call of this client needs. */
    readonly conversation: (conversationId: number) => AgentConversation<Rpcs>;
  };

/**
 * The calls that take no payload at all: their generated signature still wants
 * `undefined` as the first argument, and an agent client lets them be called
 * bare, as `client.Conversations.list()`.
 */
interface VoidCallOverrides<Rpcs extends Rpc.Any = AgentRpcs> {
  readonly CreateConversation: (
    payload?: CreateConversationPayload,
    options?: AgentCallOptions,
  ) => Effect.Effect<{ readonly conversationId: number }, AgentClientFailure<Rpcs>>;
  readonly Activity: {
    readonly watch: (
      options?: AgentCallOptions,
    ) => Stream.Stream<TaskGraph, AgentClientFailure<Rpcs>>;
  };
  readonly Conversations: {
    readonly list: (
      options?: AgentCallOptions,
    ) => Effect.Effect<ReadonlyArray<ConversationRecord>, AgentClientFailure<Rpcs>>;
    readonly watch: (
      options?: AgentCallOptions,
    ) => Stream.Stream<ConversationListFrame, AgentClientFailure<Rpcs>>;
  };
}

/** What `submit` accepts: per-call headers plus the retry key. */
export interface AgentSubmitOptions extends AgentCallOptions {
  /** Becomes the submission's durable `requestId`, so a retry is idempotent. */
  readonly commandId?: string;
}

/** What one conversation needs: the same calls, without a `conversationId` in any payload. */
export interface AgentConversation<Rpcs extends Rpc.Any = AgentRpcs> {
  /** The conversation every call on this client targets. */
  readonly id: number;
  /** Admit one submission. `commandId` becomes the durable `requestId`, so a retry is idempotent. */
  readonly submit: (
    draft: SubmissionDraft,
    options?: AgentSubmitOptions,
  ) => Effect.Effect<Accepted, AgentClientFailure<Rpcs>>;
  /** Read the durable record of one submission. */
  readonly status: (
    submissionId: number,
    options?: AgentCallOptions,
  ) => Effect.Effect<SubmissionSnapshot, AgentClientFailure<Rpcs>>;
  /** Wait for one submission to settle, across a host reopen. */
  readonly wait: (
    submissionId: number,
    options?: AgentCallOptions,
  ) => Effect.Effect<SubmissionSnapshot, AgentClientFailure<Rpcs>>;
  /** Submit user input and wait for it: one call for the common turn. */
  readonly ask: (
    content: UserInput,
    options?: AgentCallOptions,
  ) => Effect.Effect<SubmissionSnapshot, AgentClientFailure<Rpcs>>;
  /** One page of this conversation's fork-aware history. */
  readonly entries: (
    query?: Omit<EntriesPayload, "conversationId">,
    options?: AgentCallOptions,
  ) => Effect.Effect<Page<EntryRecord, Cursor>, AgentClientFailure<Rpcs>>;
  /** This conversation's snapshot, then each committed change. */
  readonly watch: (
    window?: Omit<ConversationWatchPayload, "conversationId">,
    options?: AgentCallOptions,
  ) => Stream.Stream<ConversationFrame, AgentClientFailure<Rpcs>>;
  /** This conversation's configured model, thinking level, and offered tools. */
  readonly get: (options?: AgentCallOptions) => Effect.Effect<AgentInfo, AgentClientFailure<Rpcs>>;
  /** Change the stored model and thinking level. */
  readonly configure: (
    change: Omit<ConfigureConversationPayload, "conversationId">,
    options?: AgentCallOptions,
  ) => Effect.Effect<AgentInfo, AgentClientFailure<Rpcs>>;
  /** Fork at one visible entry. */
  readonly fork: (
    entryId: number,
    commandId?: string,
    options?: AgentCallOptions,
  ) => Effect.Effect<{ readonly conversationId: number }, AgentClientFailure<Rpcs>>;
}

/** The user input a turn carries: `SubmissionDraft`'s `input` content. */
export type UserInput = Extract<SubmissionDraft, { readonly type: "input" }>["content"];

/**
 * What an agent Api accepts on the server: an extra group to publish beside
 * the agent's own calls, and the handlers that serve it.
 */
export interface AgentApiServed {
  /** The group to publish, e.g. a domain's `BankApi.group`. */
  readonly group: AgentApiGroup;
  /** The group's client, usually its `clientInProcess`; each call is forwarded to it. */
  readonly client: FlatClient<Rpc.Any>;
}

/** Options for `AgentApi.make`: what to publish beside the agent's own calls. */
export interface AgentApiMakeOptions<
  Serve extends AgentApiGroup | ReadonlyArray<AgentApiGroup> = never,
  Ms extends Middleware.List = readonly [],
> {
  /** Another Api's group to publish on the same surface, so one client reaches both. */
  readonly serve?: Serve;
  /** Authentication, authorization, or attribution middleware, applied to every call in order. */
  readonly middleware?: Ms;
}

type ServableRpcs<S> =
  S extends RpcGroup.RpcGroup<infer R>
    ? R
    : S extends ReadonlyArray<RpcGroup.RpcGroup<infer R>>
      ? R
      : never;

/**
 * The agent's published language, as a domain-shaped `Api` class: one value that
 * gives a typed client over any protocol, and a handler layer over any host.
 * It follows `@alchemy.run/domain`'s `Api` conventions over `effect/rpc` rather
 * than importing them, so the root carries no domain peer.
 *
 * `AgentApi` itself is the default instance (every call, no middleware);
 * `AgentApi.make(name, { serve, middleware })` builds another.
 */
export interface AgentApiClass<Name extends string, Rpcs extends Rpc.Any = AgentRpcs> {
  readonly kind: "AgentApi";
  /** The Api's name, the prefix of every published tool name. */
  readonly apiName: Name;
  /** The Effect RPC group this Api publishes, middleware included. */
  readonly group: RpcGroup.RpcGroup<Rpcs>;
  /** The typed client; provide a protocol, as `Domain.Api.client` does. */
  readonly client: Effect.Effect<
    AgentClient<Rpcs>,
    never,
    Scope.Scope | RpcClient.Protocol | Rpc.MiddlewareClient<Rpcs>
  >;
  /** The client as a service, for code that uses it without owning the connection. */
  readonly Client: Context.Service<ClientKey<Name>, AgentClient<Rpcs>>;
  /** Build `Client` for the life of the layer, over the protocol provided to it. */
  readonly layerClient: Layer.Layer<
    ClientKey<Name>,
    never,
    RpcClient.Protocol | Rpc.MiddlewareClient<Rpcs>
  >;
  /** {@link client} over {@link agentProtocolHttp}. */
  readonly clientHttp: (
    url: string,
  ) => Effect.Effect<
    AgentClient<Rpcs>,
    never,
    Scope.Scope | HttpClient.HttpClient | Rpc.MiddlewareClient<Rpcs>
  >;
  /** {@link layerClient} over {@link agentProtocolHttp}. */
  readonly layerClientHttp: (
    url: string,
  ) => Layer.Layer<ClientKey<Name>, never, HttpClient.HttpClient | Rpc.MiddlewareClient<Rpcs>>;
  /** {@link client} over {@link agentProtocolFetcher}: typed calls through a service binding, with no URL. */
  readonly clientFetcher: (
    fetcher: FetcherLike,
    options?: AgentFetcherOptions,
  ) => Effect.Effect<AgentClient<Rpcs>, never, Scope.Scope | Rpc.MiddlewareClient<Rpcs>>;
  /** {@link layerClient} over {@link agentProtocolFetcher}. */
  readonly layerClientFetcher: (
    fetcher: FetcherLike,
    options?: AgentFetcherOptions,
  ) => Layer.Layer<ClientKey<Name>, never, Rpc.MiddlewareClient<Rpcs>>;
  /** {@link client} over {@link agentProtocolInProcess}: the same calls, no network. */
  readonly clientInProcess: (
    agent: AgentApiSubject,
    options?: AgentApiOptions,
  ) => Effect.Effect<AgentClient<Rpcs>, never, Scope.Scope | Rpc.MiddlewareClient<Rpcs>>;
  /** {@link layerClient} over {@link agentProtocolInProcess}. */
  readonly layerClientInProcess: (
    agent: AgentApiSubject,
    options?: AgentApiOptions,
  ) => Layer.Layer<ClientKey<Name>, never, Rpc.MiddlewareClient<Rpcs>>;
  /** The server side: the Api served for one open agent, at one path. */
  readonly handler: (
    agent: AgentApiSubject,
    options?: Omit<AgentApiOptions, "group">,
  ) => WebHandler;
  /** {@link handler}, as an `HttpEffect` an alchemy host returns as its `fetch`. */
  readonly fetch: (
    agent: AgentApiSubject,
    options?: Omit<AgentApiOptions, "group">,
  ) => Effect.Effect<HttpEffect, never, Scope.Scope>;
  /** {@link agentApiForward}: route a public conversation request to its object. */
  readonly forward: (
    conversations: AgentConversationNamespace,
    options: AgentForwardOptions,
  ) => HttpEffect;
  /** {@link agentApiServe}: serve this Api in the Worker, over the platform's remote client. */
  readonly serve: (
    conversations: AgentConversationNamespace,
    options: AgentServeOptions,
  ) => HttpEffect;
  /** Publish only the named calls; an unknown tag fails at construction. */
  readonly subset: <const Expose extends ReadonlyArray<string>>(
    options: AgentApiSubsetOptions<Expose>,
  ) => AgentApiClass<Name, AgentApiRpc<Expose>>;
}

/** What `agentApiHandler` returns: the platform's fetch handler and its scope. */
export interface WebHandler {
  readonly handler: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
}

const clientKey = <Name extends string>(name: Name) => `potion/pi-alchemy/AgentApi/${name}/Client`;

type FlatCall<Rpcs extends Rpc.Any> = RpcClientTypes.RpcClient.Flat<
  Rpcs,
  RpcClientError.RpcClientError
>;

type TaggedCalls<Rpcs extends Rpc.Any> = RpcClientTypes.RpcClient<
  Rpcs,
  RpcClientError.RpcClientError
>;

/** The conversation-scoped tags, read at runtime from the group's own keys. */
const SCOPED_TAG = /^(Submit$|Submission\.|Agent\.|Conversation\.|Entries\.)/;

/** The calls whose payload is optional or absent, and therefore never a value the caller passes. */
const VOID_CALLS = new Set(["Activity.watch", "Conversations.list", "Conversations.watch"]);

/**
 * Attach `conversation(id)` and the host-wide calls to the two clients
 * `RpcClient.make` gives: the callable flat client, and the record keyed by tag.
 */
const clientFromCalls = <Rpcs extends Rpc.Any>(
  flat: FlatCall<Rpcs>,
  calls: TaggedCalls<Rpcs>,
  tags: Iterable<string>,
): AgentClient<Rpcs> => {
  const tree: Record<string, unknown> = {};

  for (const tag of tags) {
    // A conversation's calls hang off `conversation(id)`; the root signature
    // still routes them by tag.
    if (SCOPED_TAG.test(tag)) continue;

    const segments = Str.split(tag, ".");

    let branch = tree;

    for (const segment of segments.slice(0, -1)) {
      const next = branch[segment];

      if (Predicate.isObject(next)) {
        branch = next as Record<string, unknown>;
      } else {
        const created: Record<string, unknown> = {};

        branch[segment] = created;
        branch = created;
      }
    }

    const leaf = segments[segments.length - 1] as string;
    const call = flat as unknown as (tag: string, payload: unknown, options?: unknown) => unknown;

    if (tag === "CreateConversation") {
      // The only payload every caller may omit: the RPC's schema is a struct, so `{}` is the empty call.
      branch[leaf] = (payload: unknown = {}, options?: unknown) => call(tag, payload, options);

      continue;
    }

    if (VOID_CALLS.has(tag)) {
      // A void payload: the caller's first argument is the call's options.
      branch[leaf] = (options?: unknown) => call(tag, undefined, options);

      continue;
    }

    branch[leaf] = calls[tag as Rpcs["_tag"]];
  }

  // SAFETY: `flat` is `FlatClient<Rpcs>`, and `tree` holds one branch per tag in `tags`, which is exactly `NestedClient<Rpcs>`.
  return Object.assign(flat, tree, {
    conversation: (conversationId: number) =>
      conversationOf(flat as unknown as AgentClient<AgentRpcs>, conversationId),
  }) as unknown as AgentClient<Rpcs>;
};

const conversationOf = <Rpcs extends Rpc.Any>(
  client: AgentClient<AgentRpcs>,
  id: number,
): AgentConversation<Rpcs> => ({
  id,
  submit: (draft, options) =>
    options?.commandId === undefined
      ? client("Submit", { conversationId: id, draft }, options)
      : client(
          "Submit",
          { conversationId: id, draft, commandId: options.commandId },
          { headers: options.headers },
        ),
  status: (submissionId, options) =>
    client("Submission.status", { conversationId: id, submissionId }, options),
  wait: (submissionId, options) =>
    client("Submission.wait", { conversationId: id, submissionId }, options),
  ask: (content, options) =>
    client("Submit", { conversationId: id, draft: { type: "input", content } }, options).pipe(
      Effect.flatMap((accepted) =>
        client(
          "Submission.wait",
          { conversationId: id, submissionId: accepted.submissionId },
          options,
        ),
      ),
    ),
  entries: (query = {}, options) =>
    client("Entries.list", { conversationId: id, ...query }, options),
  watch: (window = {}, options) =>
    client("Conversation.watch", { conversationId: id, ...window }, options),
  get: (options) => client("Agent.get", { conversationId: id }, options),
  configure: (change, options) =>
    client("Conversation.configure", { conversationId: id, ...change }, options),
  fork: (entryId, commandId, options) =>
    client(
      "ForkConversation",
      commandId === undefined
        ? { conversationId: id, entryId }
        : { conversationId: id, entryId, commandId },
      options,
    ),
});

const subgroup = <const Expose extends ReadonlyArray<string>>(
  group: RpcGroup.RpcGroup<Rpc.Any>,
  options: AgentApiSubsetOptions<Expose>,
): RpcGroup.RpcGroup<AgentApiRpc<Expose>> => {
  const unknown = Arr.filter(options.expose, (tag) => !group.requests.has(tag));

  if (unknown.length > 0) {
    throw AgentApiConfigError.make({
      message: `The agent API cannot expose ${Arr.join(
        Arr.map(unknown, (tag) => `"${tag}"`),
        ", ",
      )}. ${unknown.length === 1 ? "It is" : "They are"} not a call in ${group.requests.size === 0 ? "an empty group" : "this Api"}, and a subset publishes only calls the group holds. Fix: list tags from ${Arr.join(
        Arr.map(Array.from(group.requests.keys()), (tag) => `"${tag}"`),
        ", ",
      )}.`,
      cause: new Error(`Unknown AgentApi tags: ${Arr.join(unknown, ", ")}`),
    });
  }

  const selected = Arr.filter(Arr.fromIterable(group.requests.values()), (rpc) =>
    options.expose.includes(rpc._tag),
  );

  const built: unknown = RpcGroup.make(...selected);

  // SAFETY: every selected RPC was read from `group.requests`, and `Expose` is constrained to its tags; `RpcGroup.make` preserves the RPC types.
  return built as RpcGroup.RpcGroup<AgentApiRpc<Expose>>;
};

// SAFETY: a group's RPC union is invariant; every caller below reads only `requests` and hands the group to RPC APIs that accept any RPC.
const asAnyGroup = <Rpcs extends Rpc.Any>(
  group: RpcGroup.RpcGroup<Rpcs>,
): RpcGroup.RpcGroup<Rpc.Any> => group as unknown as RpcGroup.RpcGroup<Rpc.Any>;

const buildAgentApi = <Name extends string, Rpcs extends Rpc.Any>(
  name: Name,
  requests: ReadonlyArray<Rpc.Any>,
  middleware: Middleware.List,
): AgentApiClass<Name, Rpcs> => {
  const applied = Arr.map(requests, (rpc) => Middleware.applyToRpc(rpc, middleware));
  const built: unknown = RpcGroup.make(...applied);
  // SAFETY: `Middleware.apply` adds middleware to each RPC without changing its tag, payload, or success schema, so the group is `RpcGroup<Rpcs>` with middleware in the type.
  const group = built as RpcGroup.RpcGroup<Rpcs>;
  const tags = Array.from(group.requests.keys());

  const client = Effect.gen(function* () {
    const flat = yield* RpcClient.make(group, { flatten: true });
    const calls = yield* RpcClient.make(group);

    return clientFromCalls<Rpcs>(flat, calls, tags);
  });

  const Client = Context.Service<ClientKey<Name>, AgentClient<Rpcs>>()(clientKey(name));

  const layerClient = Layer.effect(Client, client);

  const clientOver = <R>(protocol: Layer.Layer<RpcClient.Protocol, never, R>) =>
    Effect.flatMap(Layer.build(protocol), (context) => Effect.provide(client, context));

  const layerOver = <R>(protocol: Layer.Layer<RpcClient.Protocol, never, R>) =>
    layerClient.pipe(Layer.provide(protocol));

  const api: AgentApiClass<Name, Rpcs> = {
    kind: "AgentApi",
    apiName: name,
    group,
    client,
    Client,
    layerClient,
    clientHttp: (url) => clientOver(agentProtocolHttp(url)),
    layerClientHttp: (url) => layerOver(agentProtocolHttp(url)),
    clientFetcher: (fetcher, options) => clientOver(agentProtocolFetcher(fetcher, options)),
    layerClientFetcher: (fetcher, options) => layerOver(agentProtocolFetcher(fetcher, options)),
    clientInProcess: (agent, options) =>
      clientOver(makeProtocolInProcess(asAnyGroup(group), agent, options ?? {})),
    layerClientInProcess: (agent, options) =>
      layerOver(makeProtocolInProcess(asAnyGroup(group), agent, options ?? {})),
    handler: (agent, options) =>
      agentApiHandler(agent, { ...options, group: group as unknown as RpcGroup.RpcGroup<Rpc.Any> }),
    fetch: (agent, options) =>
      agentApiFetch(agent, { ...options, group: group as unknown as RpcGroup.RpcGroup<Rpc.Any> }),
    forward: (conversations, options) => agentApiForward(conversations, options),
    serve: (conversations, options) => agentApiServe(conversations, options),
    subset: (options) =>
      buildAgentApi<Name, AgentApiRpc<typeof options.expose>>(
        name,
        Array.from(
          subgroup(group as unknown as RpcGroup.RpcGroup<Rpc.Any>, options).requests.values(),
        ),
        [],
      ),
  };

  return api;
};

/**
 * The agent's published language: what a browser, an MCP client, a CLI, or an
 * in-process tool may do with one host's conversation.
 *
 * It mirrors `@alchemy.run/domain`'s `Api`: one value gives a typed client over
 * any protocol (`client`, `clientInProcess(agent)`, `layerClient`, ...) and a
 * server (`agentApiHandler` / `AgentApi.handler(agent)`). Commands take a
 * `commandId` for idempotent retries, live reads are streams, entries are a
 * paged read, and every failure is one typed error.
 *
 * `AgentApi.make(name, { serve, middleware })` composes another Api's group or
 * an auth middleware into the same surface; `AgentApi.subset({ expose })`
 * publishes only the named calls.
 */
export const AgentApi: AgentApiClass<"AgentApi", AgentRpcs> & {
  readonly make: typeof makeAgentApi;
} = Object.assign(buildAgentApi<"AgentApi", AgentRpcs>("AgentApi", agentRequests, []), {
  make: makeAgentApi,
});

export type AgentApi = typeof AgentApi;

// ----------------------------------------------------------- one-shot surface

/** The live reads: every AgentApi call whose success is a stream. */
export const AgentApiStreamTags = [
  "Conversation.watch",
  "Activity.watch",
  "Conversations.watch",
] as const;

export type AgentApiStreamTag = (typeof AgentApiStreamTags)[number];

/** The calls that answer once. */
export type AgentOneShotTag = Exclude<AgentApiTag, AgentApiStreamTag>;

/**
 * One client for an Api whose calls go over HTTP and whose live reads go over
 * the hibernating socket, as alchemy's `protocolWebSocket` does.
 *
 * `http` should be built with `AgentApi.clientHttp` and `live` with
 * `agentWebSocketClient`. A custom Api with extra stream tags passes them as
 * `streamTags`; the default is {@link AgentApiStreamTags}.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the HTTP and live clients are the whole input; a pipeable form would pick one arbitrarily.
export const agentHybridClient = <Rpcs extends Rpc.Any = AgentRpcs>(
  http: AgentClient<Rpcs>,
  live: AgentClient<Rpcs>,
  streamTags: ReadonlyArray<string> = AgentApiStreamTags,
): AgentClient<Rpcs> => {
  const liveTags = new Set(streamTags);

  const call = (tag: string, payload?: unknown, options?: AgentCallOptions) =>
    (liveTags.has(tag) ? live : http)(tag as never, payload as never, options as never);

  const conversation = (conversationId: number) => ({
    ...http.conversation(conversationId),
    watch: live.conversation(conversationId).watch,
  });

  // SAFETY: the call is the erased tag dispatcher, and every property is copied from one of the two same-shaped clients.
  return Object.assign(call, {
    ...http,
    Activity: live.Activity,
    Conversations: { list: http.Conversations.list, watch: live.Conversations.watch },
    conversation,
  }) as unknown as AgentClient<Rpcs>;
};

/** Every RPC the published group holds, as the constructed RPCs their schemas live on. */
const agentRpcs = (): ReadonlyArray<Rpc.AnyWithProps> =>
  // SAFETY: the group stores constructed RPCs with their payload and success schemas; its map type only exposes `Rpc.Any`.
  Arr.fromIterable(AgentApi.group.requests.values()) as ReadonlyArray<Rpc.AnyWithProps>;

const isStreamRpc = (rpc: Rpc.AnyWithProps): boolean => RpcSchema.isStreamSchema(rpc.successSchema);

/** Every one-shot tag, in group order. Derived from `AgentApi.group`, never hand-listed. */
export const AgentOneShotTags: ReadonlyArray<AgentOneShotTag> = Arr.map(
  Arr.filter(agentRpcs(), (rpc) => !isStreamRpc(rpc)),
  // SAFETY: `AgentApiStreamTags` lists the group's streams (pinned by `test/AgentApi.surfaces.test.ts`), so a non-stream tag is an `AgentOneShotTag`.
  (rpc) => rpc._tag as AgentOneShotTag,
);

const AgentOneShotTagSet: ReadonlySet<string> = new Set(AgentOneShotTags);

/** Whether a runtime tag is one of the group's one-shot calls. */
export const isAgentOneShotTag = (tag: string): tag is AgentOneShotTag =>
  AgentOneShotTagSet.has(tag);

/** The RPC behind a tag, or `undefined` when the group does not hold it. */
// oxlint-disable-next-line enfect/prefer-option-over-null -- this mirrors `Map.get`: a miss and a held RPC are distinct, and every caller branches on the miss.
export const agentRpcOf = (tag: AgentApiTag): Rpc.AnyWithProps | undefined =>
  // SAFETY: every value in `AgentApi.group.requests` is a constructed RPC with its payload and success schemas; the group's map type erases that.
  // oxlint-disable-next-line enfect/prefer-option-over-null -- this mirrors `Map.get`: a miss and a held RPC are distinct, and every caller branches on the miss.
  AgentApi.group.requests.get(tag) as Rpc.AnyWithProps | undefined;

/**
 * The exposed calls of one surface (CLI, MCP, ...), or an `AgentApiConfigError`
 * naming what that surface can expose. `surface` is the noun in the message
 * (`"CLI"`, `"MCP server"`), and `why` is the sentence after the list, e.g.
 * "An MCP tool returns once, so a stream tag cannot become a tool".
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the surface's name, its explanation, and the caller's expose list are the whole input; a pipeable form would make one of them the `this`.
export const selectedAgentCalls = (
  surface: string,
  why: string,
  expose: ReadonlyArray<AgentApiTag>,
): ReadonlyArray<Rpc.AnyWithProps> => {
  const invalid = Arr.filter(expose, (tag) => {
    const rpc = agentRpcOf(tag);

    return rpc === undefined || isStreamRpc(rpc);
  });

  if (invalid.length > 0) {
    const listed = Arr.map(invalid, (tag) => {
      const rpc = agentRpcOf(tag);

      return rpc === undefined ? `"${tag}"` : `"${tag}" (a stream)`;
    });

    throw AgentApiConfigError.make({
      message: `The agent ${surface} cannot expose ${Arr.join(listed, ", ")}. ${why}, and ${Arr.join(
        Arr.map(AgentOneShotTags, (tag) => `"${tag}"`),
        ", ",
      )} are the one-shot calls of AgentApi. Fix: list those tags in \`expose\`, or use AgentApi's own client for streams.`,
      cause: new Error(`Not one-shot AgentApi calls: ${Arr.join(invalid, ", ")}`),
    });
  }

  return Arr.filter(
    Arr.map(expose, (tag) => agentRpcOf(tag)),
    (rpc): rpc is Rpc.AnyWithProps => rpc !== undefined,
  );
};

/** Call one one-shot tag through a flat client with per-tag types erased. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the client is the resource this call binds, as `agentApiHandler(agent)` binds the agent; a pipeable form would make the client the `this`.
export const agentCallOf = <Rpcs extends Rpc.Any = AgentRpcs>(
  client: AgentClient<Rpcs>,
  tag: AgentOneShotTag,
  payload: unknown,
  // oxlint-disable-next-line enfect/prefer-option-over-null -- the flat client's own `options` is absent as `undefined`; an `Option` here would be unwrapped back before the call.
  headers: Headers.Input | undefined,
): Effect.Effect<unknown, AgentClientFailure<Rpcs>> => {
  // SAFETY: every one-shot tag is a call on the concrete agent client; the cast only erases the per-tag payload and success types and widens the failure channel to the Api's middleware errors.
  const call = client as unknown as (
    tag: AgentOneShotTag,
    payload: unknown,
    options?: { readonly headers?: Headers.Input },
  ) => Effect.Effect<unknown, AgentClientFailure>;

  // SAFETY: `selectedAgentCalls` admitted only one-shot tags, and the flat client validates the payload against the tag's own schema; erasing the per-tag success type lets one handler print or return any of them.
  return call(
    tag,
    payload as never,
    headers === undefined ? undefined : { headers },
  ) as Effect.Effect<unknown, AgentClientFailure<Rpcs>>;
};

/** Resolve an optional header thunk (plain input or Effect) to the call's headers. */
/* oxlint-disable enfect/prefer-option-over-null -- the absent header thunk and absent resolved headers are the RPC client's own `undefined` options; an `Option` would only be unwrapped back at the call. */
export const agentHeadersOf = <E = never, R = never>(
  headers: Headers.Input | Effect.Effect<Headers.Input, E, R> | undefined,
): Effect.Effect<Headers.Input | undefined, E, R> =>
  headers === undefined
    ? Effect.as(Effect.void, undefined)
    : Effect.isEffect(headers)
      ? headers
      : Effect.succeed(headers);
/* oxlint-enable enfect/prefer-option-over-null */

// ------------------------------------------------------------------ handlers

const DEFAULT_TAKE = 50;

const MAX_TAKE = 500;

const CONVERSATION_WINDOW_MIN = 50;

const takeOf = (take: Option.Option<number>): number =>
  Math.min(
    Math.max(
      Option.getOrElse(take, () => DEFAULT_TAKE),
      1,
    ),
    MAX_TAKE,
  );

const conversationIdOf = (id: number): ConversationId =>
  // SAFETY: every RPC payload schema validates a positive integer, and ConversationId is a number branded by pi-durable.
  id as ConversationId;

const entryIdOf = (id: number): EntryId =>
  // SAFETY: every RPC payload schema validates a positive integer, and EntryId is a number branded by pi-durable.
  id as EntryId;

const submissionIdOf = (id: number): SubmissionId =>
  // SAFETY: every RPC payload schema validates a positive integer, and SubmissionId is a number branded by pi-durable.
  id as SubmissionId;

// oxlint-disable-next-line anti-slop/no-unknown-returns -- WatchHandle's result is a discriminated end union this shutdown path discards; the caller only needs completion.
const stopOf = (watch: { stop(): Promise<unknown> }): Effect.Effect<void> =>
  // oxlint-disable-next-line enfect/effect-promise-vs-trypromise -- `WatchHandle.stop` is idempotent and never rejects; a rejection would be a Harness defect, not something the client can act on.
  Effect.promise(() => watch.stop()).pipe(Effect.ignore);

const closedOf = (watch: { readonly closed: Promise<unknown> }): Effect.Effect<void> =>
  // oxlint-disable-next-line enfect/effect-promise-vs-trypromise -- `WatchHandle.closed` settles with the watch's terminal result and never rejects; a rejection would be a Harness defect.
  Effect.promise(() => watch.closed).pipe(Effect.ignore);

interface AgentConversationWindow {
  from?: EntryId;
  min: number;
  max: number;
}

interface ConversationWindowOf {
  readonly conversationId: ConversationId;
  readonly window: AgentConversationWindow;
}

const windowOf = (payload: ConversationWatchPayload): ConversationWindowOf => {
  const min = payload.min ?? CONVERSATION_WINDOW_MIN;

  const window: AgentConversationWindow = {
    min,
    max: payload.max ?? min * 2,
  };

  if (payload.from !== undefined) window.from = entryIdOf(payload.from);

  return { conversationId: conversationIdOf(payload.conversationId), window };
};

const frameStream = (
  agent: AgentHandle,
  payload: ConversationWatchPayload,
): Stream.Stream<ConversationFrame, AgentApiError> =>
  Stream.callback<ConversationFrame, AgentApiError>((queue) =>
    Effect.gen(function* () {
      const { conversationId, window } = windowOf(payload);
      const watch = yield* mapErrors(agent.watchConversation(conversationId, window));

      yield* Effect.addFinalizer(() => stopOf(watch));

      yield* Effect.sync(() => Queue.offerUnsafe(queue, { kind: "snapshot", view: watch.value }));

      watch.start((call) => {
        if (call.kind === "value") {
          Queue.offerUnsafe(queue, { kind: "ops", ops: call.ops });

          return Promise.resolve();
        }

        Queue.offerUnsafe(queue, {
          kind: "failed",
          message: `The conversation watch reported a failure it recovered from. Cause: ${String(call.error)}`,
        });

        return Promise.resolve();
      });

      yield* closedOf(watch);
      Queue.endUnsafe(queue);
    }),
  );

const activityStream = (agent: AgentHandle): Stream.Stream<TaskGraph, AgentApiError> =>
  Stream.callback((queue) =>
    Effect.gen(function* () {
      const watch = yield* mapErrors(agent.watchActivity);

      yield* Effect.addFinalizer(() => stopOf(watch));

      yield* Effect.sync(() => Queue.offerUnsafe(queue, watch.value));

      watch.start((call) => {
        if (call.kind === "value") Queue.offerUnsafe(queue, call.value);
        else Queue.endUnsafe(queue);

        return Promise.resolve();
      });

      yield* closedOf(watch);
      Queue.endUnsafe(queue);
    }),
  );

const isConversationChange = (
  change: CommitChange,
): change is Extract<CommitChange, { readonly type: "conversation" }> =>
  change.type === "conversation";

/**
 * The conversation list, then each committed conversation. The observer attaches
 * before the scan and buffers changes, so a conversation created while the scan
 * runs is never missed and the snapshot is still the first frame.
 */
const conversationListStream = (
  agent: AgentHandle,
): Stream.Stream<ConversationListFrame, AgentApiError> =>
  Stream.callback((queue) =>
    Effect.gen(function* () {
      const pending: ConversationRecord[] = [];
      const closed = yield* Deferred.make<void>();
      const state = { ready: false };

      const observation = agent.harness.observeCommits({
        advance: (publication) => {
          Arr.forEach(Arr.filter(publication.changes, isConversationChange), (change) => {
            if (state.ready) {
              Queue.offerUnsafe(queue, { kind: "changed", conversation: change.value });
            } else {
              pending.push(change.value);
            }
          });
        },
        end: () => {
          Deferred.doneUnsafe(closed, Effect.void);
        },
      });

      yield* Effect.addFinalizer(() => Effect.sync(() => observation.detach()));

      const conversations = yield* mapErrors(agent.conversations);

      yield* Effect.sync(() => {
        Queue.offerUnsafe(queue, { kind: "snapshot", conversations });
        state.ready = true;
        Queue.offerAllUnsafe(
          queue,
          Arr.map(pending, (conversation) => ({ kind: "changed" as const, conversation })),
        );
        pending.length = 0;
      });

      yield* Deferred.await(closed);
      Queue.endUnsafe(queue);
    }),
  );

interface EntryQueryFields {
  minEntryId?: EntryId;
  maxEntryId?: EntryId;
  order?: "ascending" | "descending";
}

const entryQueryOf = (payload: EntriesPayload): EntryQueryFields => {
  const query: EntryQueryFields = {};

  if (payload.minEntryId !== undefined) query.minEntryId = entryIdOf(payload.minEntryId);

  if (payload.maxEntryId !== undefined) query.maxEntryId = entryIdOf(payload.maxEntryId);

  if (payload.order !== undefined) query.order = payload.order;

  return query;
};

// ------------------------------------------------------- command receipts

type CommandReceipt =
  | { readonly command: "CreateConversation"; readonly conversationId: ConversationId }
  | {
      readonly command: "ForkConversation";
      readonly conversationId: ConversationId;
      readonly parentConversationId: ConversationId;
      readonly entryId: EntryId;
    };

/**
 * One receipt per `commandId`, in the Harness's session scope so a retry after
 * a reopen reads what the first call wrote. A command id names one command for
 * the life of the Harness; a conflicting reuse is an error, never a second
 * creation.
 */
const CommandReceiptDoc = defineDocFamily<{ receipt?: CommandReceipt }, null>({
  kind: "pi.alchemy.agent-api.command",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({}),
  // Written once per command id, so there is no delta history to bound.
  checkpointWhen: () => false,
});

/**
 * One receipt per admitted submission command id, in the conversation's
 * scope so a retry after a reopen reads the draft the first call admitted.
 * The Harness deduplicates a request id by type only; this receipt is what
 * makes a changed draft a conflict instead of a silent no-op.
 */
type SubmissionReceipt = {
  readonly type: SubmissionDraft["type"];
  readonly fingerprint: string;
  readonly submissionId: number;
};

const SubmissionReceiptDoc = defineDocFamily<{ receipt?: SubmissionReceipt }, null>({
  kind: "pi.alchemy.agent-api.submission",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  family: true,
  initial: () => ({}),
  // Written once per command id, so there is no delta history to bound.
  checkpointWhen: () => false,
});

/** Deterministic JSON for a draft fingerprint: object keys sort, so a retry with reordered fields still matches. */
/* oxlint-disable effecttsgo/global-json -- the fingerprint is a canonical encoding of an already-validated JSON value; a Schema codec cannot sort object keys. */
const canonicalJson = (value: JsonValue): string => {
  if (value === null) return "null";

  if (Predicate.isString(value)) return JSON.stringify(value);

  if (Predicate.isNumber(value)) return String(value);

  if (Predicate.isBoolean(value)) return value ? "true" : "false";

  if (Arr.isArray(value)) return `[${Arr.join(Arr.map(value, canonicalJson), ",")}]`;

  const keys = Arr.sort(
    Arr.filter(Rec.keys(value), (key) => value[key] !== undefined),
    Order.String,
  );

  return `{${Arr.join(
    Arr.map(keys, (key) => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`),
    ",",
  )}}`;
};
/* oxlint-enable effecttsgo/global-json */

/** SHA-256 of the canonical draft, so the receipt stores a fixed-size fingerprint. */
const fingerprintOf = (value: JsonValue): Effect.Effect<string, AgentApiError> =>
  Effect.gen(function* () {
    const bytes = yield* Effect.sync(() => new TextEncoder().encode(canonicalJson(value)));

    const digest = yield* Effect.tryPromise({
      try: () => globalThis.crypto.subtle.digest("SHA-256", bytes),
      catch: (cause) =>
        AgentApiError.make({
          reason: "AgentApiDefect",
          message: `The agent API could not fingerprint the submission draft. Cause: ${messageOf(cause)}. Fix: retry the call; if it repeats, check that the runtime exposes Web Crypto.`,
        }),
    });

    return Arr.join(
      Arr.map(Arr.fromIterable(new Uint8Array(digest)), (byte) =>
        Str.padStart(2, "0")(byte.toString(16)),
      ),
      "",
    );
  });

type CommandedOutcome =
  | { readonly kind: "created"; readonly conversationId: ConversationId }
  | {
      readonly kind: "conflict";
      readonly command: CommandReceipt["command"];
      readonly conversationId: ConversationId;
    };

const commandConflict = (
  commandId: string,
  outcome: Extract<CommandedOutcome, { readonly kind: "conflict" }>,
): AgentApiError =>
  AgentApiError.make({
    reason: "CommandConflict",
    message: `The commandId \`${commandId}\` already created conversation ${outcome.conversationId} with \`${outcome.command}\`. A commandId is one command's durable idempotency key, so it cannot be reused for another command or fork target. Fix: send a new \`commandId\` for this command, or retry the original with the same payload.`,
  });

const commandedCreate = (
  agent: AgentHandle,
  commandId: string,
): Effect.Effect<{ readonly conversationId: number }, AgentApiError> =>
  Effect.gen(function* () {
    const outcome = yield* commit(
      agent,
      "could not create the conversation",
      "check that the Harness is still open and writable, then retry with the same `commandId`",
      // oxlint-disable-next-line effecttsgo/async-function -- pi-durable's `Tx` is Promise-based, so one durable commit that reads the receipt and writes the conversation is an async callback; the Effect boundary is `commit`.
      async (tx) => {
        const doc = await tx.doc(CommandReceiptDoc, commandId, null);
        const existing = doc.receipt;

        if (existing !== undefined) {
          return existing.command === "CreateConversation"
            ? { kind: "created" as const, conversationId: existing.conversationId }
            : {
                kind: "conflict" as const,
                command: existing.command,
                conversationId: existing.conversationId,
              };
        }

        const created = await tx.createConversation({ ownership: { kind: "ownerless" } });

        doc.receipt = { command: "CreateConversation", conversationId: created.id };

        return { kind: "created" as const, conversationId: created.id };
      },
    );

    return outcome.kind === "conflict"
      ? yield* commandConflict(commandId, outcome)
      : { conversationId: outcome.conversationId };
  });

const createConversationOf = (
  agent: AgentHandle,
  input: CreateConversationPayload,
): Effect.Effect<{ readonly conversationId: number }, AgentApiError> => {
  const commandId = input.commandId;

  return commandId === undefined
    ? mapErrors(
        agent.createConversation.pipe(Effect.map((created) => ({ conversationId: created.id }))),
      )
    : commandedCreate(agent, commandId);
};

const commandedFork = (
  agent: AgentHandle,
  payload: ForkConversationPayload,
  commandId: string,
): Effect.Effect<{ readonly conversationId: number }, AgentApiError> =>
  Effect.gen(function* () {
    const conversationId = conversationIdOf(payload.conversationId);
    const entryId = entryIdOf(payload.entryId);

    const outcome = yield* commit(
      agent,
      "could not fork the conversation",
      "fork at an entry id the conversation can see (`Entries.list` lists them), then retry with the same `commandId`",
      // oxlint-disable-next-line effecttsgo/async-function -- pi-durable's `Tx` is Promise-based, so one durable commit that reads the receipt and writes the fork is an async callback; the Effect boundary is `commit`.
      async (tx) => {
        const doc = await tx.doc(CommandReceiptDoc, commandId, null);
        const existing = doc.receipt;

        if (existing !== undefined) {
          return existing.command === "ForkConversation" &&
            existing.parentConversationId === conversationId &&
            existing.entryId === entryId
            ? { kind: "created" as const, conversationId: existing.conversationId }
            : {
                kind: "conflict" as const,
                command: existing.command,
                conversationId: existing.conversationId,
              };
        }

        const fork = await tx.forkConversation(conversationId, entryId, {
          ownership: { kind: "ownerless" },
        });

        doc.receipt = {
          command: "ForkConversation",
          conversationId: fork.id,
          parentConversationId: conversationId,
          entryId,
        };

        return { kind: "created" as const, conversationId: fork.id };
      },
    );

    return outcome.kind === "conflict"
      ? yield* commandConflict(commandId, outcome)
      : { conversationId: outcome.conversationId };
  });

const forkConversationOf = (
  agent: AgentHandle,
  payload: ForkConversationPayload,
): Effect.Effect<{ readonly conversationId: number }, AgentApiError> => {
  const commandId = payload.commandId;

  return commandId === undefined
    ? mapErrors(
        agent
          .forkConversation(conversationIdOf(payload.conversationId), entryIdOf(payload.entryId))
          .pipe(Effect.map((created) => ({ conversationId: created.id }))),
      )
    : commandedFork(agent, payload, commandId);
};

// -------------------------------------------------------------- submissions

const unknownSubmission = (submissionId: number): AgentApiError =>
  AgentApiError.make({
    reason: "SubmissionNotFound",
    message: `The agent has no submission ${submissionId}. The id belongs to another Harness, or it was never admitted. Fix: use the \`submissionId\` that \`Submit\` returned, from the same host that admitted it.`,
  });

const foreignSubmission = (
  submissionId: number,
  owner: number,
  conversationId: number,
): AgentApiError =>
  AgentApiError.make({
    reason: "SubmissionConversationMismatch",
    message: `Submission ${submissionId} belongs to conversation ${owner}, not ${conversationId}. A submission is readable only through the conversation that owns it. Fix: call \`Submission.status\` with the \`conversationId\` that \`Submit\` returned.`,
  });

const isSettled = (record: SubmissionRecord): boolean =>
  record.status === "done" || record.status === "unanswered";

const submissionSnapshot = (record: SubmissionRecord): SubmissionSnapshot =>
  Object.assign(
    {
      id: record.id,
      conversationId: record.conversationId,
      type: record.type,
      status: record.status,
    },
    record.entry === undefined ? {} : { entry: record.entry },
    record.answer === undefined ? {} : { answer: record.answer },
    record.reason === undefined ? {} : { reason: record.reason },
    record.detail === undefined ? {} : { detail: record.detail },
  );

const submissionRecordOf = (
  agent: AgentHandle,
  input: SubmissionPayload,
): Effect.Effect<SubmissionRecord, AgentApiError> =>
  Effect.gen(function* () {
    const conversationId = conversationIdOf(input.conversationId);

    const record = yield* commit(
      agent,
      "could not read the submission",
      "check that the Harness is still open, then retry with the ids `Submit` returned",
      (tx) => tx.submission(submissionIdOf(input.submissionId)),
    );

    if (record === undefined) return yield* unknownSubmission(input.submissionId);

    if (record.conversationId !== conversationId) {
      return yield* foreignSubmission(
        input.submissionId,
        record.conversationId,
        input.conversationId,
      );
    }

    return record;
  });

const submissionStatus = (
  agent: AgentHandle,
  input: SubmissionPayload,
): Effect.Effect<SubmissionSnapshot, AgentApiError> =>
  Effect.map(submissionRecordOf(agent, input), submissionSnapshot);

/**
 * Resolve once the submission settles, even after a reopen. The durable record
 * is the source of truth: `wait` checks it first, then observes commits for the
 * settling write. The in-process `Submission` handle is not used because a
 * reacquired Harness cannot wait on a handle from the process that admitted it.
 */
const submissionWait = (
  agent: AgentHandle,
  input: SubmissionPayload,
): Effect.Effect<SubmissionSnapshot, AgentApiError> =>
  Effect.gen(function* () {
    const current = yield* submissionRecordOf(agent, input);

    if (isSettled(current)) return submissionSnapshot(current);

    const settled = yield* Deferred.make<SubmissionRecord, AgentApiError>();

    const closed = AgentApiError.make({
      reason: "SubmissionWaitClosed",
      message: `The agent's Harness closed before submission ${input.submissionId} settled. A settled submission stays readable after a reopen. Fix: reopen the host and call \`Submission.status\` with the same ids.`,
    });

    const observation = agent.harness.observeCommits({
      advance: (publication) => {
        for (const change of publication.changes) {
          if (change.type !== "submission") continue;

          if (change.value.id !== submissionIdOf(input.submissionId)) continue;

          if (!isSettled(change.value)) continue;

          Deferred.doneUnsafe(settled, Effect.succeed(change.value));
        }
      },
      end: () => {
        Deferred.doneUnsafe(settled, Effect.fail(closed));
      },
    });

    return yield* Effect.gen(function* () {
      // A settlement published between the read above and the attach has no
      // dispatch, so read once more now that the observer is listening.
      const latest = yield* submissionRecordOf(agent, input);

      if (isSettled(latest)) return submissionSnapshot(latest);

      const settledRecord = yield* Deferred.await(settled);

      return submissionSnapshot(settledRecord);
    }).pipe(Effect.ensuring(Effect.sync(() => observation.detach())));
  });

// -------------------------------------------------------- submission receipt

const submissionCommandConflict = (
  commandId: string,
  conversationId: number,
  submissionId: number,
): AgentApiError =>
  AgentApiError.make({
    reason: "CommandConflict",
    message: `The commandId \`${commandId}\` already admitted submission ${submissionId} for conversation ${conversationId} with a different draft. A commandId is one submission's durable idempotency key, so a retry must resend the same draft. Fix: send a new \`commandId\` for this input, or resend the original draft.`,
  });

/**
 * Admit a submission with a durable per-conversation receipt. The receipt and
 * the admission share one commit, so a crash cannot leave a submission without
 * its draft record (or a receipt without its submission).
 */
const commandedSubmit = (
  agent: AgentHandle,
  payload: SubmitPayload,
  commandId: string,
): Effect.Effect<Accepted, AgentApiError> =>
  Effect.gen(function* () {
    const conversationId = conversationIdOf(payload.conversationId);
    const target = yield* mapErrors(agent.conversation(conversationId));
    const draft: SubmissionDraft = { ...payload.draft, requestId: commandId };
    // SAFETY: `SubmissionDraftBody` is the wire's JSON draft; every field is a JSON value.
    const fingerprint = yield* fingerprintOf(draft as unknown as JsonValue);

    yield* mapErrors(agent.arm);

    const outcome = yield* commit(
      agent,
      "could not accept the submission",
      "check that the conversation exists, is idle (`waitForIdle`), and belongs to this Harness; a missing, busy, or read-only conversation rejects new input",
      // oxlint-disable-next-line effecttsgo/async-function -- pi-durable's `Tx` is Promise-based, so one durable commit that reads the receipt and admits the submission is an async callback; the Effect boundary is `commit`.
      async (tx) => {
        const doc = await tx.doc(SubmissionReceiptDoc, conversationId, commandId, null);
        const existing = doc.receipt;

        if (existing !== undefined) {
          return existing.type === draft.type && existing.fingerprint === fingerprint
            ? { kind: "accepted" as const, submissionId: existing.submissionId }
            : { kind: "conflict" as const, submissionId: existing.submissionId };
        }

        // A submission admitted before receipts were recorded cannot be
        // compared. It is a conflict rather than a silent acceptance.
        const prior = await tx.submissionByRequest(conversationId, commandId);

        if (prior !== undefined) {
          return { kind: "conflict" as const, submissionId: prior.id };
        }

        const submissionId = await target.submit(tx, draft);

        doc.receipt = { type: draft.type, fingerprint, submissionId };

        return { kind: "accepted" as const, submissionId };
      },
    );

    return outcome.kind === "conflict"
      ? yield* submissionCommandConflict(commandId, payload.conversationId, outcome.submissionId)
      : { submissionId: outcome.submissionId, conversationId: payload.conversationId };
  });

// ------------------------------------------------------------------- agent

const agentInfoOf = (resolved: ResolvedAgent): AgentInfo =>
  Object.assign(
    {
      thinkingLevel: resolved.thinkingLevel,
      tools: Arr.map(resolved.tools, (tool) => tool.name),
    },
    resolved.model === undefined ? {} : { model: resolved.model },
  );

const readAgent = (
  agent: AgentHandle,
  conversationId: number,
): Effect.Effect<AgentInfo, AgentApiError> =>
  Effect.gen(function* () {
    const conversation = yield* mapErrors(agent.conversation(conversationIdOf(conversationId)));

    const resolved = yield* requestOf(
      "could not read the conversation's agent",
      "check that the conversation belongs to this Harness and that its host scope is still open",
      () => conversation.agent(BACKGROUND_CONTEXT),
    );

    return agentInfoOf(resolved);
  });

const configureConversationOf = (
  agent: AgentHandle,
  input: ConfigureConversationPayload,
): Effect.Effect<AgentInfo, AgentApiError> =>
  Effect.gen(function* () {
    const conversation = yield* mapErrors(
      agent.conversation(conversationIdOf(input.conversationId)),
    );

    // `null` clears a stored field; an absent key leaves it as it is, as `AgentChange` defines it.
    const change: Pick<AgentChange, "model" | "thinkingLevel"> = Object.assign(
      {},
      input.model === undefined ? {} : { model: input.model },
      input.thinkingLevel === undefined ? {} : { thinkingLevel: input.thinkingLevel },
    );

    yield* requestOf(
      "could not configure the conversation",
      "send only `model` and `thinkingLevel`, and check that the host scope is still open",
      () => conversation.configure(change, BACKGROUND_CONTEXT),
    );

    const resolved = yield* requestOf(
      "could not read the conversation's agent",
      "check that the conversation belongs to this Harness and that its host scope is still open",
      () => conversation.agent(BACKGROUND_CONTEXT),
    );

    return agentInfoOf(resolved);
  });

// ----------------------------------------------------------------- handlers

export interface AgentApiOptions<R = never> {
  /** The route `agentApiHandler` mounts. `agentApiLayer` registers no route and ignores it. */
  readonly path?: HttpRouter.PathInput;
  /** The published group. Default: the full `AgentApi`; pass `AgentApi.subset({ expose })` to narrow it. */
  readonly group?: AgentApiGroup;
  /**
   * Layers the handlers need: the middleware an `AgentApi.make` published, and
   * any context it provides. `agentApiHandler` builds its server once, so the
   * layer is built once for the handler's lifetime.
   */
  readonly provide?: Layer.Layer<R, never, never>;
  /**
   * Another Api's group served through this one, so one client reaches both. The
   * agent's own calls are served first; a name they also use is not replaced.
   */
  readonly serve?: ReadonlyArray<AgentApiServed>;
  /**
   * A layer that installs the ambient tracer for the RPC server and its handlers, so a
   * `Submit` handler runs under the caller's tracer and the Harness records the admission's
   * telemetry carrier. The Harness's own durable run and tool spans join that trace only when
   * the app also supplies `HarnessOptions.telemetry` to `PiDurable`;
   * `AgentApi` cannot install that adapter for the host.
   *
   * Its outputs are ignored and its scope is the handler's: `agentApiHandler` builds it
   * once, and the `dispose` it returns closes it. `agentApiLayer` is route-free and ignores
   * this field.
   *
   * `never` is the permissive output here: `Layer`'s output is contravariant, so a layer
   * with any output (a fake tracer, `OtlpTracer.layer` after its dependencies) assigns.
   */
  readonly tracing?: Layer.Layer<never, never, never>;
}

/** How a Worker serves the published Api over a platform's remote conversation. */
export type AgentServeOptions = AgentApiOptions & {
  /**
   * Refuse a live WebSocket upgrade before the Worker forwards it. The object's
   * own `live.authorizeUpgrade` still runs after the forward; use one of them.
   */
  readonly authorizeUpgrade?: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<void, AgentApiError>;
  /**
   * Forward an app-owned object route (a workspace read, a presence route)
   * instead of serving the Api. Return the object-local path, or `undefined`
   * when the request belongs to the Api. The rewrite keeps the public request's
   * query unless the returned path carries its own.
   */
  readonly forward?: (
    request: HttpServerRequest.HttpServerRequest,
    stub: AgentConversationStub,
  ) => Option.Option<string>;
} & (
    | {
        /** The conversation object a request belongs to. */
        readonly conversationOf: (request: HttpServerRequest.HttpServerRequest) => string;
        /**
         * The public session URL shape. Supplying it defaults `conversationOf` to
         * its parse, `path` to its `apiPath`, and an app-owned route to its
         * `objectPathOf`; a request outside the session prefix answers 404.
         */
        readonly routes?: AgentRoutes;
      }
    | {
        readonly conversationOf?: undefined;
        /** The session URL shape: the conversation parse and the default routes. */
        readonly routes: AgentRoutes;
      }
  );

/**
 * The conversation operations an Api server needs. It is the server-side
 * boundary: an in-process `AgentHandle` and a Worker's remote client both
 * implement it, so the published Api runs where its middleware runs.
 */
export type AgentApiSubject = AgentHandle | AgentRemote;

export interface AgentRemote {
  readonly kind: "AgentRemote";
  readonly submit: (
    payload: SubmitPayload,
    headers: Headers.Headers,
  ) => Effect.Effect<Accepted, AgentApiError>;
  readonly createConversation: (
    payload: CreateConversationPayload,
    headers: Headers.Headers,
  ) => Effect.Effect<{ readonly conversationId: number }, AgentApiError>;
  readonly forkConversation: (
    payload: ForkConversationPayload,
    headers: Headers.Headers,
  ) => Effect.Effect<{ readonly conversationId: number }, AgentApiError>;
  readonly submissionStatus: (
    payload: SubmissionPayload,
    headers: Headers.Headers,
  ) => Effect.Effect<SubmissionSnapshot, AgentApiError>;
  readonly submissionWait: (
    payload: SubmissionPayload,
    headers: Headers.Headers,
  ) => Effect.Effect<SubmissionSnapshot, AgentApiError>;
  readonly get: (
    payload: GetAgentPayload,
    headers: Headers.Headers,
  ) => Effect.Effect<AgentInfo, AgentApiError>;
  readonly configure: (
    payload: ConfigureConversationPayload,
    headers: Headers.Headers,
  ) => Effect.Effect<AgentInfo, AgentApiError>;
  readonly entries: (
    payload: EntriesPayload,
    headers: Headers.Headers,
  ) => Effect.Effect<Page<EntryRecord, Cursor>, AgentApiError>;
  readonly conversations: (
    headers: Headers.Headers,
  ) => Effect.Effect<ReadonlyArray<ConversationRecord>, AgentApiError>;
  readonly watchConversation: (
    payload: ConversationWatchPayload,
    headers: Headers.Headers,
  ) => Stream.Stream<ConversationFrame, AgentApiError>;
  readonly watchActivity: (headers: Headers.Headers) => Stream.Stream<TaskGraph, AgentApiError>;
  readonly watchConversations: (
    headers: Headers.Headers,
  ) => Stream.Stream<ConversationListFrame, AgentApiError>;
}

/** The flat RPC surface an object exposes for a Worker's Api server. */
export interface AgentRemoteRpc {
  readonly agentSubmit: (payload: SubmitPayload) => Effect.Effect<Accepted, AgentApiError>;
  readonly agentCreateConversation: (
    payload: CreateConversationPayload,
  ) => Effect.Effect<{ readonly conversationId: number }, AgentApiError>;
  readonly agentForkConversation: (
    payload: ForkConversationPayload,
  ) => Effect.Effect<{ readonly conversationId: number }, AgentApiError>;
  readonly agentSubmissionStatus: (
    payload: SubmissionPayload,
  ) => Effect.Effect<SubmissionSnapshot, AgentApiError>;
  readonly agentSubmissionWait: (
    payload: SubmissionPayload,
  ) => Effect.Effect<SubmissionSnapshot, AgentApiError>;
  readonly agentGet: (payload: GetAgentPayload) => Effect.Effect<AgentInfo, AgentApiError>;
  readonly agentConfigure: (
    payload: ConfigureConversationPayload,
  ) => Effect.Effect<AgentInfo, AgentApiError>;
  readonly agentEntries: (
    payload: EntriesPayload,
  ) => Effect.Effect<Page<EntryRecord, Cursor>, AgentApiError>;
  readonly agentConversations: () => Effect.Effect<
    ReadonlyArray<ConversationRecord>,
    AgentApiError
  >;
  readonly agentWatchConversation: (
    payload: ConversationWatchPayload,
  ) => Stream.Stream<ConversationFrame, AgentApiError>;
  readonly agentWatchActivity: () => Stream.Stream<TaskGraph, AgentApiError>;
  readonly agentWatchConversations: () => Stream.Stream<ConversationListFrame, AgentApiError>;
}

/** The object-side record of the flat RPC surface, over an `AgentRemote`. */
export const remoteHandlersOf = (remote: AgentRemote): AgentRemoteRpc => ({
  agentSubmit: (payload) => remote.submit(payload, Headers.empty),
  agentCreateConversation: (payload) => remote.createConversation(payload, Headers.empty),
  agentForkConversation: (payload) => remote.forkConversation(payload, Headers.empty),
  agentSubmissionStatus: (payload) => remote.submissionStatus(payload, Headers.empty),
  agentSubmissionWait: (payload) => remote.submissionWait(payload, Headers.empty),
  agentGet: (payload) => remote.get(payload, Headers.empty),
  agentConfigure: (payload) => remote.configure(payload, Headers.empty),
  agentEntries: (payload) => remote.entries(payload, Headers.empty),
  agentConversations: () => remote.conversations(Headers.empty),
  agentWatchConversation: (payload) => remote.watchConversation(payload, Headers.empty),
  agentWatchActivity: () => remote.watchActivity(Headers.empty),
  agentWatchConversations: () => remote.watchConversations(Headers.empty),
});

/** The wire shape a plain RPC failure carries; the class itself does not cross a JSON boundary. */
const RemoteFailure = Schema.TaggedStruct("AgentApiError", {
  reason: Schema.String,
  message: Schema.String,
});

/** Rivet and Cloudflare wrap a stream failure in their shared RPC envelope. */
const RemoteStreamFailure = Schema.TaggedStruct("RpcRemoteStreamError", {
  error: Schema.Unknown,
});

const unwrapRemoteStreamError = (failure: unknown): unknown => {
  const decoded = Schema.decodeUnknownOption(RemoteStreamFailure)(failure);

  return Option.isSome(decoded) ? decoded.value.error : failure;
};

const remoteFailureReason = (failure: unknown): string =>
  Schema.is(RpcClientError.RpcClientError)(failure) &&
  Schema.is(RpcClientError.RpcClientDefect)(failure.reason)
    ? "AgentApiDefect"
    : AgentApiUnavailableReason;

const remoteFailure = (failure: unknown): AgentApiError => {
  if (Schema.is(AgentApiError)(failure)) return failure;

  const decoded = Schema.decodeUnknownOption(RemoteFailure)(failure);

  return Option.isSome(decoded)
    ? AgentApiError.make({ reason: decoded.value.reason, message: decoded.value.message })
    : AgentApiError.make({
        reason: remoteFailureReason(failure),
        message: `The object's remote call could not reach the agent. Cause: ${messageOf(failure)}. Fix: retry the call; if it repeats, check the platform's logs for the object or gateway.`,
      });
};

const remoteStreamFailure = (failure: unknown): AgentApiError =>
  remoteFailure(unwrapRemoteStreamError(failure));

/** The Worker-side implementation over an object's flat RPC surface. */
export const agentRemoteOfRpc = (rpc: AgentRemoteRpc): AgentRemote => ({
  kind: "AgentRemote",
  submit: (payload) => rpc.agentSubmit(payload).pipe(Effect.mapError(remoteFailure)),
  createConversation: (payload) =>
    rpc.agentCreateConversation(payload).pipe(Effect.mapError(remoteFailure)),
  forkConversation: (payload) =>
    rpc.agentForkConversation(payload).pipe(Effect.mapError(remoteFailure)),
  submissionStatus: (payload) =>
    rpc.agentSubmissionStatus(payload).pipe(Effect.mapError(remoteFailure)),
  submissionWait: (payload) =>
    rpc.agentSubmissionWait(payload).pipe(Effect.mapError(remoteFailure)),
  get: (payload) => rpc.agentGet(payload).pipe(Effect.mapError(remoteFailure)),
  configure: (payload) => rpc.agentConfigure(payload).pipe(Effect.mapError(remoteFailure)),
  entries: (payload) => rpc.agentEntries(payload).pipe(Effect.mapError(remoteFailure)),
  conversations: () => rpc.agentConversations().pipe(Effect.mapError(remoteFailure)),
  watchConversation: (payload) =>
    rpc.agentWatchConversation(payload).pipe(Stream.mapError(remoteStreamFailure)),
  watchActivity: () => rpc.agentWatchActivity().pipe(Stream.mapError(remoteStreamFailure)),
  watchConversations: () =>
    rpc.agentWatchConversations().pipe(Stream.mapError(remoteStreamFailure)),
});

/** Whether a server subject is a remote, rather than an in-process handle. */
const isAgentRemote = (subject: AgentApiSubject): subject is AgentRemote =>
  "kind" in subject && subject.kind === "AgentRemote";

/** The in-process implementation: today's handlers, moved behind one interface. */
export const agentRemoteOf = (agent: AgentHandle): AgentRemote => ({
  kind: "AgentRemote",
  submit: (payload) =>
    payload.commandId === undefined
      ? mapErrors(
          agent.submitTo(conversationIdOf(payload.conversationId), payload.draft).pipe(
            Effect.map((submission) => ({
              submissionId: submission.id,
              conversationId: payload.conversationId,
            })),
          ),
        )
      : commandedSubmit(agent, payload, payload.commandId),
  createConversation: (payload) => createConversationOf(agent, payload),
  forkConversation: (payload) => forkConversationOf(agent, payload),
  submissionStatus: (payload) => submissionStatus(agent, payload),
  submissionWait: (payload) => submissionWait(agent, payload),
  get: (payload) => readAgent(agent, payload.conversationId),
  configure: (payload) => configureConversationOf(agent, payload),
  entries: (payload) =>
    mapErrors(
      agent.entriesPage(
        conversationIdOf(payload.conversationId),
        entryQueryOf(payload),
        takeOf(Option.fromNullishOr(payload.take)),
        payload.after,
      ),
    ),
  conversations: () => mapErrors(agent.conversations),
  watchConversation: (payload) => frameStream(agent, payload),
  watchActivity: () => activityStream(agent),
  watchConversations: () => conversationListStream(agent),
});

/** A client failure is the Api's error when it is one; anything else is a transport defect. */
const remoteError = (failure: AgentClientFailure): AgentApiError =>
  Schema.is(AgentApiError)(failure)
    ? failure
    : AgentApiError.make({
        reason: remoteFailureReason(failure),
        message: `The worker's agent call could not reach the agent. Cause: ${messageOf(failure)}. Fix: retry the call; if it repeats, check the platform's logs for the object or gateway.`,
      });

/** The remote implementation: the same server, over the object's published Api. */
export const agentRemoteOfClient = (client: AgentClient): AgentRemote => ({
  kind: "AgentRemote",
  submit: (payload, headers) => {
    const options =
      payload.commandId === undefined ? { headers } : { headers, commandId: payload.commandId };

    return client
      .conversation(payload.conversationId)
      .submit(payload.draft, options)
      .pipe(Effect.mapError(remoteError));
  },
  createConversation: (payload, headers) =>
    client.CreateConversation(payload, { headers }).pipe(Effect.mapError(remoteError)),
  forkConversation: (payload, headers) =>
    client.ForkConversation(payload, { headers }).pipe(Effect.mapError(remoteError)),
  submissionStatus: (payload, headers) =>
    client
      .conversation(payload.conversationId)
      .status(payload.submissionId, { headers })
      .pipe(Effect.mapError(remoteError)),
  submissionWait: (payload, headers) =>
    client
      .conversation(payload.conversationId)
      .wait(payload.submissionId, { headers })
      .pipe(Effect.mapError(remoteError)),
  get: (payload, headers) =>
    client.conversation(payload.conversationId).get({ headers }).pipe(Effect.mapError(remoteError)),
  configure: (payload, headers) => {
    const { conversationId, ...change } = payload;

    return client
      .conversation(conversationId)
      .configure(change, { headers })
      .pipe(Effect.mapError(remoteError));
  },
  entries: (payload, headers) => {
    const { conversationId, ...query } = payload;

    return client
      .conversation(conversationId)
      .entries(query, { headers })
      .pipe(Effect.mapError(remoteError));
  },
  conversations: (headers) =>
    client.Conversations.list({ headers }).pipe(Effect.mapError(remoteError)),
  watchConversation: (payload, headers) => {
    const { conversationId, ...window } = payload;

    return client
      .conversation(conversationId)
      .watch(window, { headers })
      .pipe(Stream.mapError(remoteError));
  },
  watchActivity: (headers) => client.Activity.watch({ headers }).pipe(Stream.mapError(remoteError)),
  watchConversations: (headers) =>
    client.Conversations.watch({ headers }).pipe(Stream.mapError(remoteError)),
});

/** The published handlers, over either implementation. */
const handlersOfRemote = (remote: AgentRemote): RpcGroup.HandlersFrom<AgentRpcs> => {
  const serve = <A>(
    _tag: string,
    run: Effect.Effect<A, AgentApiError>,
  ): Effect.Effect<A, AgentApiError> => guard(run);

  const serveStream = <A>(
    _tag: string,
    stream: Stream.Stream<A, AgentApiError>,
  ): Stream.Stream<A, AgentApiError> => guardStream(stream);

  return {
    Submit: (payload, { headers }) => serve("Submit", remote.submit(payload, headers)),
    CreateConversation: (payload, { headers }) =>
      serve("CreateConversation", remote.createConversation(payload, headers)),
    ForkConversation: (payload, { headers }) =>
      serve("ForkConversation", remote.forkConversation(payload, headers)),
    "Submission.status": (payload, { headers }) =>
      serve("Submission.status", remote.submissionStatus(payload, headers)),
    "Submission.wait": (payload, { headers }) =>
      serve("Submission.wait", remote.submissionWait(payload, headers)),
    "Agent.get": (payload, { headers }) => serve("Agent.get", remote.get(payload, headers)),
    "Conversation.watch": (payload, { headers }) =>
      serveStream("Conversation.watch", remote.watchConversation(payload, headers)),
    "Conversation.configure": (payload, { headers }) =>
      serve("Conversation.configure", remote.configure(payload, headers)),
    "Activity.watch": (_payload, { headers }) =>
      serveStream("Activity.watch", remote.watchActivity(headers)),
    "Entries.list": (payload, { headers }) =>
      serve("Entries.list", remote.entries(payload, headers)),
    "Conversations.list": (_payload, { headers }) =>
      serve("Conversations.list", remote.conversations(headers)),
    "Conversations.watch": (_payload, { headers }) =>
      serveStream("Conversations.watch", remote.watchConversations(headers)),
  };
};

const handlers = (subject: AgentApiSubject): RpcGroup.HandlersFrom<AgentRpcs> =>
  handlersOfRemote(isAgentRemote(subject) ? subject : agentRemoteOf(subject));

// ------------------------------------------------------------------ server

/**
 * One handler per RPC in `group`: the agent's own calls, then every served
 * Api's calls forwarded to the client that serves them.
 */
/** One handler per tag, erased: each RPC's own codec validated its payload before the handler ran. */
type HandlerRecord = Record<string, unknown>;

const handlersOfGroup = <Rpcs extends Rpc.Any>(
  group: RpcGroup.RpcGroup<Rpcs>,
  agent: AgentApiSubject,
  options: AgentApiOptions<never>,
): RpcGroup.HandlersFrom<Rpcs> => {
  const built = Object.assign({}, handlers(agent)) as HandlerRecord;

  for (const served of options.serve ?? []) {
    for (const tag of served.group.requests.keys()) {
      if (built[tag] !== undefined) continue;

      built[tag] = (payload: unknown, call: { readonly headers?: Headers.Input }) =>
        served.client(tag as never, payload as never, (call ?? {}) as never);
    }
  }

  return built as unknown as RpcGroup.HandlersFrom<Rpcs>;
};

/**
 * The handler layer of one group, for one open agent. `provide` satisfies the
 * middleware the group declares; building it here keeps the server's context
 * and the handlers' context the same.
 */
const apiLayerOf = <Rpcs extends Rpc.Any, R>(
  group: RpcGroup.RpcGroup<Rpcs>,
  agent: AgentApiSubject,
  options: AgentApiOptions<R>,
): Layer.Layer<Rpc.ToHandler<Rpcs>, never, R> => {
  const implemented = handlersOfGroup(group, agent, options as unknown as AgentApiOptions<never>);

  // SAFETY: every handler closes over `agent`; `toLayer` widens a mapped handler record's services.
  return group.toLayer(implemented) as unknown as Layer.Layer<Rpc.ToHandler<Rpcs>>;
};

/** The RPC handlers of an agent Api for one open agent. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the agent is the resource the layer binds, as `CloudflareAgentSession(state, config)` does; a pipeable form would make the handle the `this`.
export const agentApiLayer = <R = never>(
  agent: AgentApiSubject,
  options: AgentApiOptions<R> = {},
): Layer.Layer<Rpc.ToHandler<AgentRpcs>, never, R> =>
  apiLayerOf((options.group ?? AgentApi.group) as RpcGroup.RpcGroup<AgentRpcs>, agent, options);

/**
 * The one place the HTTP wire layer is built: the RPC route, its handlers, the
 * group's middleware, and the caller's tracer. `agentApiHandler` and
 * `agentApiFetch` differ only in how they hand the built router to a host.
 */
const httpServerLayerOf = <R>(
  group: RpcGroup.RpcGroup<Rpc.Any>,
  agent: AgentApiSubject,
  options: AgentApiOptions<R>,
): Layer.Layer<never, never, HttpRouter.HttpRouter> => {
  // SAFETY: `toWebHandler` and `toHttpEffect` need the router, which they provide; the server layer itself produces no service the caller reads.
  const wire = RpcServer.layerHttp({
    group,
    path: options.path ?? "/api/agent",
    protocol: "http",
  }).pipe(
    Layer.provide(apiLayerOf(group, agent, options)),
    Layer.provide(RpcSerialization.layerNdjson),
  );

  // The middleware services the group declares are required by the server, not
  // by the handler layer: provide them where the server is built.
  const served = options.provide === undefined ? wire : wire.pipe(Layer.provide(options.provide));

  // SAFETY: the server layer builds the router it needs; its handler services are satisfied by `apiLayerOf` and the caller's `provide`, and nothing else is read from it.
  const server = served as unknown as Layer.Layer<never, never, HttpRouter.HttpRouter>;

  const tracing = options.tracing;

  // Merging exposes the tracer in the built handler context, which is the
  // environment every RPC handler runs under; providing it to `server` would
  // instead ask the server layer to require it just to produce nothing.
  return tracing === undefined ? server : Layer.merge(server, tracing);
};

/**
 * Serve an agent Api over HTTP (NDJSON), for a Worker, a Durable Object, or an
 * Effect server. The handler is self-contained: provide the middleware the
 * group declares through `provide`, and nothing else.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the agent is the resource the handler binds; a pipeable form would make the handle the `this`.
export const agentApiHandler = <R = never>(
  agent: AgentApiSubject,
  options: AgentApiOptions<R> = {},
): WebHandler => {
  // SAFETY: the option is the structurally-read group; the server dispatches only its own tags.
  const group = (options.group ?? AgentApi.group) as RpcGroup.RpcGroup<Rpc.Any>;

  return HttpRouter.toWebHandler(httpServerLayerOf(group, agent, options), { disableLogger: true });
};

/**
 * Serve an agent Api over HTTP as an `HttpEffect`, so an alchemy host can
 * return `{ fetch }`. The effect builds the router once in the caller's scope;
 * keep that scope open for as long as the host serves requests.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the agent is the resource the server binds; a pipeable form would make the handle the `this`.
export const agentApiFetch = <R = never>(
  agent: AgentApiSubject,
  options: AgentApiOptions<R> = {},
): Effect.Effect<HttpEffect, never, Scope.Scope> =>
  Effect.map(
    HttpRouter.toHttpEffect(
      httpServerLayerOf(
        // SAFETY: the option is the structurally-read group; the router dispatches only its own tags.
        (options.group ?? AgentApi.group) as RpcGroup.RpcGroup<Rpc.Any>,
        agent,
        options,
      ),
    ),
    (fetch): HttpEffect => fetch,
  );

// ------------------------------------------------------------------ protocol

/**
 * The HTTP protocol for an agent Api (NDJSON, so stream RPCs stay open).
 * Requires an `HttpClient`, e.g. `FetchHttpClient.layer`.
 */
export const agentProtocolHttp = (
  url: string,
): Layer.Layer<RpcClient.Protocol, never, HttpClient.HttpClient> =>
  RpcClient.layerProtocolHttp({ url }).pipe(Layer.provide(RpcSerialization.layerNdjson));

/**
 * Serve the published Api in the Worker, over the platform's remote client.
 *
 * The Worker's middleware runs here; the conversation object still holds the
 * Harness and answers the remote client's calls. Live upgrades are forwarded
 * to the object's live route unchanged. With `routes`, this call also owns the
 * session URL shape: it serves the Api at the session's route, forwards an
 * app-owned object route, and answers 404 outside the prefix. The caller
 * provides this against an `AgentConversations` namespace (or the value a
 * platform function yields).
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the namespace and serve options are the whole input; a pipeable form would pick one arbitrarily.
export const agentApiServe = (
  conversations: AgentConversationNamespace,
  options: AgentServeOptions,
): HttpEffect =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const routes = options.routes;
    const objectPath = routes === undefined ? Option.none<string>() : routes.objectPathOf(request);

    if (routes !== undefined && Option.isNone(objectPath)) {
      return HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });
    }

    // `objectPathOf` checks the prefix but leaves the session segment
    // percent-encoded. A session that does not decode must not fall through to
    // `getByName("")`; only a custom `conversationOf` may own that mapping.
    if (
      routes !== undefined &&
      options.conversationOf === undefined &&
      Option.isNone(routes.sessionOf(request))
    ) {
      return HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });
    }

    const conversationOf =
      options.conversationOf !== undefined ? options.conversationOf : options.routes.conversationOf;

    const stub = conversations.getByName(conversationOf(request));
    const current = new URL(request.url, requestBase);
    const pathname = current.pathname;
    const livePath = stub.livePath ?? routes?.livePath;

    if (
      livePath !== undefined &&
      (routes === undefined
        ? pathname === livePath || Str.endsWith(livePath)(pathname)
        : Option.contains(objectPath, livePath))
    ) {
      if (options.authorizeUpgrade !== undefined) {
        const refusal = yield* options.authorizeUpgrade(request).pipe(
          Effect.match({
            onFailure: (error) => Option.some(error),
            onSuccess: () => Option.none(),
          }),
        );

        if (Option.isSome(refusal)) {
          return HttpServerResponse.text(refusal.value.message, { status: 403 });
        }
      }

      return yield* agentApiForward(conversations, {
        conversationOf,
        pathOf: () => livePath,
      });
    }

    const path = (options.path ?? routes?.apiPath ?? stub.path) as HttpRouter.PathInput;

    if (options.forward !== undefined) {
      const forwardedPath = options.forward(request, stub);

      if (Option.isSome(forwardedPath)) {
        return yield* agentApiForward(conversations, {
          conversationOf,
          pathOf: () => forwardedPath.value,
        });
      }
    } else if (
      routes !== undefined &&
      Option.isSome(objectPath) &&
      objectPath.value !== path &&
      objectPath.value !== livePath
    ) {
      return yield* agentApiForward(conversations, {
        conversationOf,
        pathOf: () => objectPath.value,
      });
    }

    const served = yield* agentApiFetch(stub.remote, {
      ...options,
      path,
    });

    if (path === "*" || pathname === path) return yield* served;

    // The Worker's public path names the session; the Api server answers its
    // own route. Rebuild the native request so the router and the body agree.
    const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie);
    const rewritten = HttpServerRequest.fromWeb(new Request(routeUrl(current, path), web));

    return yield* served.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, rewritten),
    );
  });

/**
 * The URL a service binding calls. The binding ignores the host, so only the
 * path has to match the route `agentApiFetch` registered.
 */
/**
 * Where a fetcher-backed client sends its calls. The binding ignores the host;
 * the path is the route the host Worker mounts the Api at, so it must match
 * `agentApiHandler`'s `path`.
 */
const fetcherUrl = (path: string): string => `http://agent-fetcher${path}`;

/** The route a fetcher-backed client calls. */
export interface AgentFetcherOptions {
  /** The route the agent's Api is served at. Default: `/api/agent`. */
  readonly path?: string;
}

/**
 * The HTTP protocol for an agent Api over a service binding (NDJSON), so a
 * frontend Worker reaches the agent with no URL and no CORS. Pair it with
 * {@link AgentApiClass.clientFetcher}, or provide it wherever a typed client
 * is built.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the fetcher is the resource this protocol binds, as `agentProtocolInProcess(agent)` binds the agent; a pipeable form would make the fetcher the `this`.
export const agentProtocolFetcher = (
  fetcher: FetcherLike,
  options: AgentFetcherOptions = {},
): Layer.Layer<RpcClient.Protocol> =>
  RpcClient.layerProtocolHttp({ url: fetcherUrl(options.path ?? "/api/agent") }).pipe(
    Layer.provide(RpcSerialization.layerNdjson),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => fetcher.fetch(request)),
      ),
    ),
  );

/**
 * Serve the Api in the caller's process over the same encoded protocol the HTTP
 * transport uses. No socket is opened: the client's writes go straight to the
 * server's protocol, and the handlers close over `agent`.
 *
 * The server's middleware reads the caller's context, so provide the layers the
 * Api's middleware needs where this protocol is built.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the agent is the resource the protocol serves; a pipeable form would make the handle the `this`.
export const agentProtocolInProcess = (
  agent: AgentApiSubject,
  options: AgentApiOptions = {},
): Layer.Layer<RpcClient.Protocol> =>
  makeProtocolInProcess(
    // SAFETY: the option is the structurally-read group; the server dispatches only its own tags.
    (options.group ?? AgentApi.group) as RpcGroup.RpcGroup<Rpc.Any>,
    agent,
    options as AgentApiOptions<never>,
  );

const makeProtocolInProcess = (
  group: RpcGroup.RpcGroup<Rpc.Any>,
  agent: AgentApiSubject,
  options: AgentApiOptions,
): Layer.Layer<RpcClient.Protocol> =>
  Layer.effect(
    RpcClient.Protocol,
    Effect.gen(function* () {
      // SAFETY: `toCodecJson` has the same codec contract `RpcSerialization` re-exports.
      const codecFor = Schema.toCodecJson as RpcSerialization.CodecFor;
      const disconnects = yield* Queue.unbounded<number>();
      const clientIds = new Set<number>();

      // oxlint-disable-next-line enfect/avoid-mutable-state -- the two protocols install each other's writer during construction; the assignments happen before any traffic and no fiber can observe a torn pair.
      let toServer = (_: number, __: RpcMessage.FromClientEncoded): Effect.Effect<void> =>
        Effect.void;

      // oxlint-disable-next-line enfect/avoid-mutable-state -- the client protocol's writer is installed by the server protocol's constructor, before the client is returned.
      let toClient = (_: number, __: RpcMessage.FromServerEncoded): Effect.Effect<void> =>
        Effect.void;

      const server = yield* RpcServer.Protocol.make((write) => {
        toServer = write;

        return Effect.succeed({
          disconnects,
          send: (clientId: number, response: RpcMessage.FromServerEncoded) =>
            toClient(clientId, response),
          end: () => Effect.void,
          // SAFETY: the snapshot is only read; copying into a `ReadonlySet` keeps later client registrations out of this answer.
          clientIds: Effect.sync(() => new Set(clientIds) as ReadonlySet<number>),
          initialMessage: Effect.succeedNone,
          supportsAck: true,
          supportsTransferables: false,
          supportsSpanPropagation: true,
          supportsNotifications: false,
          codecFor,
        });
      });

      const protocol = yield* RpcClient.Protocol.make((write) => {
        toClient = write;

        return Effect.succeed({
          send: (clientId: number, request: RpcMessage.FromClientEncoded) =>
            toServer(clientId, request),
          supportsAck: true,
          supportsTransferables: false,
          codecFor,
        });
      });

      const handlers = yield* Layer.build(apiLayerOf(group, agent, options));

      const served = RpcServer.make(group).pipe(
        Effect.provideService(RpcServer.Protocol, server),
        Effect.provide(handlers as Context.Context<never>),
      );

      const provided =
        options.provide === undefined ? undefined : yield* Layer.build(options.provide);

      const withMiddleware =
        provided === undefined ? served : served.pipe(Effect.provide(provided));

      yield* withMiddleware.pipe(Effect.forkScoped);

      return RpcClient.Protocol.of({
        ...protocol,
        run: (clientId, write) =>
          Effect.suspend(() => {
            clientIds.add(clientId);

            return protocol.run(clientId, write);
          }).pipe(
            Effect.onExit(() => {
              clientIds.delete(clientId);

              return Queue.offer(disconnects, clientId);
            }),
          ),
      });
    }),
  );

// ---------------------------------------------------------------- resumable

/** A live read's default reconnect delay; the caller replaces it to bound retries. */
const RESUME_RETRY = Schedule.exponential("250 millis");

// oxlint-disable-next-line enfect/prefer-option-over-null -- `undefined` is the watch window's own absent cursor (`ConversationWindow.from`), so the helper keeps the wire shape.
const newestEntryId = (entries: ReadonlyArray<EntryRecord>): number | undefined => {
  const ids = Arr.map(entries, (entry) => entry.id);

  return ids.length === 0 ? undefined : Math.max(...ids);
};

export interface ResumableConversationOptions {
  /**
   * How often, and how many times, to reconnect. Default: unbounded
   * `Schedule.exponential("250 millis")`, because a live read is meant to
   * outlive a dropped transport; a test or a one-shot render passes a bounded
   * schedule.
   */
  readonly retry?: Schedule.Schedule<unknown>;
  /** Per-attempt headers, so an authorized watch keeps its caller across reconnects. */
  readonly call?: AgentCallOptions;
}

/**
 * A conversation watch that survives a dropped stream. Each attempt subscribes
 * with `from` set to the newest entry id it has seen in a snapshot (the
 * caller's `from` before the first snapshot), retries on failure with the given
 * schedule, and emits every frame from every attempt.
 *
 * A new `snapshot` is expected after a reconnect and is authoritative: the
 * client's reducer must replace its view on a snapshot, then apply the `ops`
 * frames that follow it.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the conversation client is the resource the stream reads, as `agentApiHandler(agent)` binds the agent; a pipeable form would make the client the `this`.
export const resumableConversation = <Rpcs extends Rpc.Any = AgentRpcs>(
  client: AgentConversation<Rpcs>,
  window: Omit<ConversationWatchPayload, "conversationId"> = {},
  options: ResumableConversationOptions = {},
): Stream.Stream<ConversationFrame, AgentClientFailure<Rpcs>> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const cursor = yield* Ref.make(window.from);

      const attempt = Stream.unwrap(
        Effect.gen(function* () {
          const from = yield* Ref.get(cursor);
          const chosen = from === undefined ? window : { ...window, from };

          return options.call === undefined
            ? client.watch(chosen)
            : client.watch(chosen, options.call);
        }),
      );

      return attempt.pipe(
        Stream.tap((frame) => {
          if (frame.kind !== "snapshot") return Effect.void;

          const newest = newestEntryId(frame.view.entries);

          return newest === undefined
            ? Effect.void
            : Ref.update(cursor, (from) => (from === undefined || newest > from ? newest : from));
        }),
        Stream.retry(transientRetry(options.retry ?? RESUME_RETRY)),
      );
    }),
  );

// ------------------------------------------------------------------- atoms

export interface AgentAtoms<
  Name extends string = string,
  Rpcs extends Rpc.Any = AgentRpcs,
> extends AtomRpc.AtomRpcClient<AgentAtoms<Name, Rpcs>, `AgentClient:${Name}`, Rpcs> {}

export interface AgentAtomsOptions {
  /**
   * The atom runtime factory (`Atom.RuntimeFactory`), when the app needs
   * services or tracing in every atom. Build one with `Atom.context()`, then
   * `addGlobalLayer(OtlpTracer.layer(...))`. Default: the atom registry's own
   * runtime.
   */
  readonly runtime?: Atom.RuntimeFactory;
}

/**
 * The same typed surface as `effect/reactivity` atoms, for a React app, over
 * any protocol: pass `agentProtocolHttp("/api/agent")` in the browser and
 * `agentProtocolInProcess(agent)` in a test. Use it once per origin at module
 * scope; `Agent.mutation` and `Agent.query` build the atoms it serves, as
 * `docs/snippets/agent-atoms.ts` does.
 */
/** What `AtomRpc` reads to build the atom client. */
interface AgentAtomsSettings<Rpcs extends Rpc.Any> {
  readonly group: RpcGroup.RpcGroup<Rpcs>;
  readonly protocol: Layer.Layer<RpcClient.Protocol>;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- `AtomRpc`'s options take an absent `runtime` as "the registry's own"; an `Option` would have to be unwrapped back into that shape.
  readonly runtime: Atom.RuntimeFactory | undefined;
}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the Api and its protocol are the whole input; a pipeable form would pick one arbitrarily.
export const makeAgentAtoms = <Name extends string, Rpcs extends Rpc.Any = AgentRpcs>(
  api: { readonly apiName: Name; readonly group: RpcGroup.RpcGroup<Rpcs> },
  protocol: Layer.Layer<RpcClient.Protocol>,
  options: AgentAtomsOptions = {},
): AgentAtoms<Name, Rpcs> => {
  const make = AtomRpc.Service<AgentAtoms<Name, Rpcs>>();

  const settings: AgentAtomsSettings<Rpcs> = {
    group: api.group,
    protocol,
    runtime: options.runtime,
  };

  const chosen =
    settings.runtime === undefined
      ? { group: settings.group, protocol: settings.protocol }
      : { group: settings.group, protocol: settings.protocol, runtime: settings.runtime };

  return make<`AgentClient:${Name}`, Rpcs, never, RpcClient.Protocol>(
    `AgentClient:${api.apiName}`,
    chosen,
  );
};
