/* oxlint-disable effecttsgo/unstable-api-usage -- effect/reactivity is this module's contract: the high-level client is built from AtomRuntime and exposes Atom values. effect is pinned exactly, so the adapter moves with it. */
/* oxlint-disable enfect/prefer-option-over-null -- this public client models absent headers, ids, and recovered failures with `undefined`, matching AgentApi and the atom contract; Option would change every caller-facing shape. */
import { applyImmutable } from "@earendil-works/chord/delta";
import type {
  ConversationRecord,
  ConversationView,
  Cursor,
  EntryRecord,
  Page,
  SubmissionDraft,
  TaskGraph,
} from "@earendil-works/pi-durable";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Headers from "effect/http/Headers";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  isTransientAgentFailure,
  resumableConversation,
  type AgentApiClass,
  type AgentCallOptions,
  type AgentClient,
  type AgentClientFailure,
  type AgentConversation as AgentConversationClient,
  type AgentRpcs,
  type AgentSubmitOptions,
  type ClientKey,
  type ConfigureConversationPayload,
  type EntriesPayload,
} from "./AgentApi.ts";
import {
  classifyAgentFailure,
  classifyCause,
  denialsOf,
  type AgentFailure,
} from "./AgentFailure.ts";
import {
  isRootReplacement,
  type Accepted,
  type AgentInfo,
  type ConversationListFrame,
  type ConversationFrame,
} from "./Protocol.ts";

/** The high-level atoms client's optional configuration. */
export interface AgentChatOptions<Rpcs extends Rpc.Any = AgentRpcs> {
  /** The atom runtime factory. Default: `Atom.runtime`, the registry's own scoped runtime. */
  readonly runtime?: Atom.RuntimeFactory;
  /**
   * The client the live atoms run on. Default: the main runtime's client.
   *
   * Use it when live reads and writes take different transports: a Durable
   * Object serves writes and one-shot calls over HTTP, but its hibernating
   * live reads over a WebSocket. `agentWebSocketClient` is that live half; see
   * `docs/snippets/agent-chat.ts` for the composed form.
   *
   * The live client is built lazily, so a socket opens only when a live atom is
   * first subscribed. Write and query atoms stay on the main runtime.
   */
  readonly liveClient?: Effect.Effect<
    AgentClient<Rpcs>,
    never,
    Scope.Scope | Rpc.MiddlewareClient<Rpcs>
  >;
  /** Headers sent with every call and every live stream, including reconnects. */
  readonly headers?: Headers.Input;
  /**
   * Reconnect schedule for conversations/activity and the conversation view.
   * Only transient failures retry; a typed rejection or a middleware denial
   * settles the read. Default: exponential 250ms.
   */
  readonly retry?: Schedule.Schedule<unknown>;
}

/** The input of the `Submit` atom. */
export interface AgentChatSubmitInput {
  readonly conversationId: number;
  readonly draft: SubmissionDraft;
  /** Becomes the submission's durable `requestId`; retrying the same id is idempotent. */
  readonly commandId?: string;
}

/** The input of the `CreateConversation` atom. */
export interface AgentChatCreateConversationInput {
  readonly commandId?: string;
}

/** The input of the `ForkConversation` atom. */
export interface AgentChatForkConversationInput {
  readonly conversationId: number;
  readonly entryId: number;
  readonly commandId?: string;
}

/** The input of the `ConfigureConversation` atom. */
export interface AgentChatConfigureConversationInput {
  readonly conversationId: number;
  /** `null` clears the stored model; an absent field leaves it unchanged. */
  readonly model?: ConfigureConversationPayload["model"];
  /** `null` clears the stored level; an absent field leaves it unchanged. */
  readonly thinkingLevel?: ConfigureConversationPayload["thinkingLevel"];
}

/** The live atoms of one conversation. */
export interface AgentChatConversation<Rpcs extends Rpc.Any = AgentRpcs> {
  /** The snapshot, then each committed change folded into the current view. */
  readonly view: Atom.Atom<AsyncResult.AsyncResult<ConversationView, AgentFailure<Rpcs>>>;
  /**
   * The most recent recovered `failed` frame, if any. It is cleared by the next
   * snapshot or by the watch's recovery value (a root-replacement `ops` frame);
   * it never replaces the last good view.
   */
  readonly failure: Atom.Atom<string | undefined>;
}

/** The high-level, framework-neutral atoms client for one AgentApi. */
export interface AgentChat<Name extends string, Rpcs extends Rpc.Any = AgentRpcs> {
  /**
   * The runtime the write and query atoms share. Apps can build their own
   * atoms on it. Live atoms use `liveClient` when one was given.
   */
  readonly runtime: Atom.AtomRuntime<ClientKey<Name>, never>;
  /** The Api this chat was built from. */
  readonly api: AgentApiClass<Name, Rpcs>;
  /** The typed client effect, for app-owned atoms over the same runtime. */
  readonly client: Effect.Effect<AgentClient<Rpcs>, never, ClientKey<Name>>;

  /** Live conversation list: a snapshot, then each changed record upserted. */
  readonly conversations: Atom.Atom<
    AsyncResult.AsyncResult<ReadonlyArray<ConversationRecord>, AgentFailure<Rpcs>>
  >;
  /** Live task graph of every conversation this host owns. */
  readonly activity: Atom.Atom<AsyncResult.AsyncResult<TaskGraph, AgentFailure<Rpcs>>>;

  /** Live atoms for one conversation. */
  readonly conversation: (conversationId: number) => AgentChatConversation<Rpcs>;

  /** Admit one submission. The caller supplies the idempotency key. */
  readonly Submit: Atom.AtomResultFn<AgentChatSubmitInput, Accepted, AgentFailure<Rpcs>>;
  /** Create an ownerless conversation. The caller supplies the idempotency key. */
  readonly CreateConversation: Atom.AtomResultFn<
    AgentChatCreateConversationInput,
    { readonly conversationId: number },
    AgentFailure<Rpcs>
  >;
  /** Fork a conversation at one visible entry. */
  readonly ForkConversation: Atom.AtomResultFn<
    AgentChatForkConversationInput,
    { readonly conversationId: number },
    AgentFailure<Rpcs>
  >;
  /** Change one conversation's stored model and thinking level. */
  readonly ConfigureConversation: Atom.AtomResultFn<
    AgentChatConfigureConversationInput,
    AgentInfo,
    AgentFailure<Rpcs>
  >;

  /** Read one conversation's configured agent info. */
  readonly agentInfo: (
    conversationId: number,
  ) => Atom.Atom<AsyncResult.AsyncResult<AgentInfo, AgentFailure<Rpcs>>>;
  /**
   * Read one page of one conversation's history. Cached per conversation and
   * query, so an equal query returns the atom already built for it and the
   * call is safe during render.
   */
  readonly entries: (
    conversationId: number,
    query?: Parameters<AgentConversationClient<Rpcs>["entries"]>[0],
  ) => Atom.Atom<AsyncResult.AsyncResult<Page<EntryRecord, Cursor>, AgentFailure<Rpcs>>>;
}

type ConfigureChange = {
  model?: Exclude<ConfigureConversationPayload["model"], undefined>;
  thinkingLevel?: Exclude<ConfigureConversationPayload["thinkingLevel"], undefined>;
};

/** The entries query as the client takes it, without the conversation that scopes it. */
type EntriesQuery = Omit<EntriesPayload, "conversationId">;

/** One cached entries read: the conversation and the query it was first called with. */
type EntriesRequest = readonly [conversationId: number, query?: EntriesQuery];

/**
 * The stable family key of one entries atom. A render may call `entries` with
 * an equal query on every pass, so the key is the serialized request rather
 * than the argument's identity.
 */
const entriesKeyOf = (conversationId: number, query: EntriesQuery | undefined): string => {
  const request = query === undefined ? [conversationId] : [conversationId, query];

  // oxlint-disable-next-line effecttsgo/global-json -- the key is this module's own cache identity, not an I/O boundary: its shape is a number and the entries query, so a typed decode would only restate `EntriesRequest`.
  return JSON.stringify(request);
};

const DEFAULT_RETRY = Schedule.exponential("250 millis");

const callOptionsOf = (headers: Headers.Input | undefined): AgentCallOptions | undefined =>
  headers === undefined ? undefined : { headers };

const submitOptionsOf = (
  headers: Headers.Input | undefined,
  commandId: string | undefined,
): AgentSubmitOptions | undefined => {
  const call = callOptionsOf(headers);

  if (commandId === undefined) return call;

  return call === undefined ? { commandId } : { ...call, commandId };
};

const upsertConversation = (
  conversations: ReadonlyArray<ConversationRecord>,
  changed: ConversationRecord,
): ReadonlyArray<ConversationRecord> =>
  Option.match(
    Arr.findFirstIndex(conversations, (conversation) => conversation.id === changed.id),
    {
      onNone: () => [...conversations, changed],
      onSome: (index) =>
        Arr.map(conversations, (conversation, at) => (at === index ? changed : conversation)),
    },
  );

const viewOf = (
  current: Option.Option<ConversationView>,
  frame: ConversationFrame,
): Option.Option<ConversationView> => {
  if (frame.kind === "snapshot") return Option.some(frame.view);

  if (frame.kind !== "ops") return current;

  return Option.map(current, (view) => applyImmutable(view, frame.ops));
};

/**
 * The runtime the live atoms run on: the caller's own client when it gave one,
 * otherwise the main runtime.
 *
 * SAFETY: the caller's liveClient already owns its protocol and scope and
 * provides the Api's Client service; the layer closes over it at build time,
 * exactly as the main runtime's protocol layer closes over the RPC transport.
 */
const liveRuntimeOf = <Name extends string, Rpcs extends Rpc.Any>(
  api: AgentApiClass<Name, Rpcs>,
  factory: Atom.RuntimeFactory,
  runtime: Atom.AtomRuntime<ClientKey<Name>, never>,
  liveClient: AgentChatOptions<Rpcs>["liveClient"],
): Atom.AtomRuntime<ClientKey<Name>, never> =>
  liveClient === undefined
    ? runtime
    : // oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- the Api's Client is built per instance by `buildAgentApi`, so it has no static layer to name; this layer is the caller-supplied live client for that one Api.
      (factory(Layer.effect(api.Client, liveClient)) as Atom.AtomRuntime<ClientKey<Name>, never>);

/**
 * A framework-neutral reactive client for an AgentApi. It exposes one
 * `AtomRuntime` for writes and queries, an optional second one for live reads
 * (`AgentChatOptions.liveClient`), live conversation/activity atoms, and typed
 * write atoms whose idempotency keys stay with the caller.
 *
 * Call it once at module scope; construction is lazy and performs no I/O.
 */
/* oxlint-disable effecttsgo/missing-pipeable-signature -- the Api and its protocol layer are the whole input to this client factory; a pipeable form would pick one arbitrarily. */
/* oxlint-disable anti-slop-effect/no-service-parameters -- the caller supplies the RPC protocol layer by contract; makeAgentChat owns the runtime that consumes it, not a request-scoped service. */
export function makeAgentChat<Name extends string, Rpcs extends Rpc.Any = AgentRpcs>(
  api: AgentApiClass<Name, Rpcs>,
  protocol: Layer.Layer<RpcClient.Protocol>,
  options: AgentChatOptions<Rpcs> = {},
): AgentChat<Name, Rpcs> {
  const factory = options.runtime ?? Atom.runtime;

  // SAFETY: layerClient provides the Api's Client service; protocol supplies the RPC transport, and the adapter owns the resulting runtime.
  const runtime = factory(api.layerClient.pipe(Layer.provide(protocol))) as Atom.AtomRuntime<
    ClientKey<Name>,
    never
  >;

  const liveRuntime = liveRuntimeOf(api, factory, runtime, options.liveClient);

  const headers = options.headers;
  const call = callOptionsOf(headers);
  // SAFETY: both schedules retry on any failure; the wider element type is the public option's contract.
  const retry = (options.retry ?? DEFAULT_RETRY) as Schedule.Schedule<unknown>;
  const denials = denialsOf(api.group);
  const client = Effect.service(api.Client);

  /** Keep the caller's backoff, but stop it on a failure the server decided. */
  const transientRetry = (schedule: Schedule.Schedule<unknown>): Schedule.Schedule<unknown> =>
    Schedule.while(schedule, (metadata) =>
      // SAFETY: Stream.retry hands the schedule the stream's error, which every live read types as an AgentClientFailure.
      isTransientAgentFailure(metadata.input as AgentClientFailure),
    );

  const failStream = <A, E, R>(
    stream: Stream.Stream<A, E, R>,
  ): Stream.Stream<A, AgentFailure<Rpcs>, R> =>
    stream.pipe(
      Stream.catchCause((cause) => {
        const classified = classifyCause(cause);

        if (classified.kind === "interruption") {
          // SAFETY: classification ruled out every typed failure, so an interruption-only cause re-failed here preserves cancellation.
          return Stream.failCause(cause as Cause.Cause<never>);
        }

        return Stream.fail(classifyAgentFailure(denials, cause));
      }),
    );

  const failEffect = <A>(
    effect: Effect.Effect<A, AgentClientFailure<Rpcs>, ClientKey<Name>>,
  ): Effect.Effect<A, AgentFailure<Rpcs>, ClientKey<Name>> =>
    effect.pipe(
      Effect.catchCause((cause) => {
        const classified = classifyCause(cause);

        if (classified.kind === "interruption") {
          // SAFETY: classification ruled out every typed failure, so an interruption-only cause re-failed here preserves cancellation.
          return Effect.failCause(cause as Cause.Cause<never>);
        }

        return Effect.fail(classifyAgentFailure(denials, cause));
      }),
    );

  // SAFETY: the stream's failures were narrowed to AgentFailure by failStream; AtomRuntime's NoSuchElementError is unreachable because a watch never completes successfully.
  const conversations = liveRuntime.atom(
    Stream.unwrap(
      Effect.gen(function* () {
        const running = yield* api.Client;

        return running.Conversations.watch(call).pipe(
          Stream.retry(transientRetry(retry)),
          Stream.mapAccum(
            (): ReadonlyArray<ConversationRecord> => [],
            (current, frame: ConversationListFrame) => {
              const next =
                frame.kind === "snapshot"
                  ? frame.conversations
                  : upsertConversation(current, frame.conversation);

              return [next, [next]];
            },
          ),
          failStream,
        );
      }),
    ),
  ) as Atom.Atom<AsyncResult.AsyncResult<ReadonlyArray<ConversationRecord>, AgentFailure<Rpcs>>>;

  // SAFETY: the stream's failures were narrowed to AgentFailure by failStream; a watch never completes successfully.
  const activity = liveRuntime.atom(
    Stream.unwrap(
      Effect.gen(function* () {
        const running = yield* api.Client;

        return running.Activity.watch(call).pipe(Stream.retry(transientRetry(retry)), failStream);
      }),
    ),
  ) as Atom.Atom<AsyncResult.AsyncResult<TaskGraph, AgentFailure<Rpcs>>>;

  const conversation = Atom.family((conversationId: number): AgentChatConversation<Rpcs> => {
    const failure = Atom.make<string | undefined>(undefined);

    // SAFETY: the stream's failures were narrowed to AgentFailure by failStream; a conversation watch never completes successfully.
    const view = liveRuntime.atom((get) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const running = yield* api.Client;

          const resumeOptions = call === undefined ? { retry } : { call, retry };

          return resumableConversation(
            running.conversation(conversationId),
            {},
            resumeOptions,
          ).pipe(
            Stream.tap((frame) =>
              Effect.sync(() => {
                if (frame.kind === "snapshot") get.set(failure, undefined);

                // A recovered watch reports its next value as a root
                // replacement, not a new snapshot; the banner is stale now.
                if (frame.kind === "ops" && isRootReplacement(frame.ops)) {
                  get.set(failure, undefined);
                }

                if (frame.kind === "failed") get.set(failure, frame.message);
              }),
            ),
            Stream.mapAccum(
              (): Option.Option<ConversationView> => Option.none(),
              (current, frame: ConversationFrame) => {
                const next = viewOf(current, frame);

                return [next, Option.toArray(next)];
              },
            ),
            failStream,
          );
        }),
      ),
    ) as Atom.Atom<AsyncResult.AsyncResult<ConversationView, AgentFailure<Rpcs>>>;

    return { view, failure };
  });

  const Submit = runtime.fn<AgentChatSubmitInput>()((input) =>
    failEffect(
      Effect.gen(function* () {
        const running = yield* api.Client;

        return yield* running
          .conversation(input.conversationId)
          .submit(input.draft, submitOptionsOf(headers, input.commandId));
      }),
    ),
  );

  const CreateConversation = runtime.fn<AgentChatCreateConversationInput>()((input) =>
    failEffect(
      Effect.gen(function* () {
        const running = yield* api.Client;
        const payload = input.commandId === undefined ? {} : { commandId: input.commandId };

        return yield* running.CreateConversation(payload, call);
      }),
    ),
  );

  const ForkConversation = runtime.fn<AgentChatForkConversationInput>()((input) =>
    failEffect(
      Effect.gen(function* () {
        const running = yield* api.Client;

        return yield* running
          .conversation(input.conversationId)
          .fork(input.entryId, input.commandId, call);
      }),
    ),
  );

  const ConfigureConversation = runtime.fn<AgentChatConfigureConversationInput>()((input) =>
    failEffect(
      Effect.gen(function* () {
        const running = yield* api.Client;

        const change: ConfigureChange = {};

        if (input.model !== undefined) change.model = input.model;

        if (input.thinkingLevel !== undefined) change.thinkingLevel = input.thinkingLevel;

        return yield* running.conversation(input.conversationId).configure(change, call);
      }),
    ),
  );

  // SAFETY: the atom's failures are the classified AgentFailure; the family returns that atom's exact type.
  const agentInfo = Atom.family((conversationId: number) =>
    runtime.atom(
      failEffect(
        Effect.gen(function* () {
          const running = yield* api.Client;

          return yield* running.conversation(conversationId).get(call);
        }),
      ),
    ),
  ) as (
    conversationId: number,
  ) => Atom.Atom<AsyncResult.AsyncResult<AgentInfo, AgentFailure<Rpcs>>>;

  const entriesFamily = Atom.family((key: string) => {
    // SAFETY: `entriesKeyOf` is the only producer of these keys, and it serializes exactly `EntriesRequest`.
    // oxlint-disable-next-line effecttsgo/global-json -- `entriesKeyOf` wrote this key in this module, so it is well-formed by construction; no external input reaches the parse.
    const [conversationId, query] = JSON.parse(key) as EntriesRequest;

    // SAFETY: the atom's failures are the classified AgentFailure; the family returns that atom's exact type.
    return runtime.atom(
      failEffect(
        Effect.gen(function* () {
          const running = yield* api.Client;

          return yield* running.conversation(conversationId).entries(query, call);
        }),
      ),
    ) as Atom.Atom<AsyncResult.AsyncResult<Page<EntryRecord, Cursor>, AgentFailure<Rpcs>>>;
  });

  const entries = (
    conversationId: number,
    query?: EntriesQuery,
  ): Atom.Atom<AsyncResult.AsyncResult<Page<EntryRecord, Cursor>, AgentFailure<Rpcs>>> =>
    entriesFamily(entriesKeyOf(conversationId, query));

  return {
    runtime,
    api,
    client,
    conversations,
    activity,
    conversation,
    Submit,
    CreateConversation,
    ForkConversation,
    ConfigureConversation,
    agentInfo,
    entries,
  };
}
