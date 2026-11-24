/* oxlint-disable anti-slop/no-unknown-parameters -- the erased Foldkit adapter narrows a watched Cause with the Api's own schemas; the Cause's error has no type until then. */
/* oxlint-disable effecttsgo/unstable-api-usage -- effect/rpc and effect/reactivity are this module's contract: the agent's published surface is an RPC group, and Foldkit is built on the same Effect streams. effect is pinned exactly, so the adapter moves with it. */
import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationRecord, ConversationView, TaskGraph } from "@earendil-works/pi-durable";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Headers from "effect/http/Headers";
import * as Option from "effect/Option";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, type Subscription } from "foldkit";
import { defineMessageUnion, type MessageUnion } from "foldkit/message";
import {
  AgentApiError,
  type AgentApiClass,
  type AgentCallOptions,
  type AgentRpcs,
  type ClientKey,
} from "./AgentApi.ts";
import { AgentApiConfigError } from "./Errors.ts";
import {
  AcceptedSchema,
  AgentInfoSchema,
  ConversationRecordSchema,
  CursorSchema,
  EntryPageSchema,
  ModelRefSchema,
  SubmissionDraftBody,
  SubmissionSnapshotSchema,
  ThinkingLevelSchema,
} from "./Protocol.ts";

/**
 * `AgentApi` as Foldkit Commands and Subscriptions, the way
 * `@alchemy.run/domain/Foldkit` turns a domain `Api` into a Foldkit client.
 *
 * Every one-shot call becomes a Command whose result is a `Succeeded*` or
 * `Failed*` Message; the three live reads become Subscriptions. The
 * conversation watch folds Chord `ops` frames into a full `ConversationView`,
 * so an app's `update` assigns a view rather than replaying frames.
 *
 * Provide `api.Client` (usually `api.layerClient` over its protocol) in
 * `Runtime.makeApplication({ resources })`. Not part of the barrel: an app
 * without a Foldkit frontend never loads `foldkit`.
 */

// ------------------------------------------------------------------ ids

/** Page-local command id state. Give each page load a fresh session in Flags. */
export const CommandIds = Schema.Struct({ session: Schema.String, sent: Schema.Int });

/** Page-local command id state. */
export type CommandIds = typeof CommandIds.Type;

/** Allocate an id without reading time or changing the supplied state. */
export const next = (ids: CommandIds) => ({
  commandId: `${ids.session}:${ids.sent}`,
  commandIds: CommandIds.make({ session: ids.session, sent: ids.sent + 1 }),
});

// --------------------------------------------------------------- failures

/**
 * The adapted calls: every one-shot call and the three live reads `AgentApi`
 * always publishes. A subset that omits one of these is refused below rather
 * than silently publishing a smaller Foldkit surface.
 */
const AdaptedTags = [
  "Submit",
  "CreateConversation",
  "ForkConversation",
  "Submission.status",
  "Submission.wait",
  "Agent.get",
  "Conversation.watch",
  "Conversation.configure",
  "Entries.list",
  "Conversations.list",
  "Activity.watch",
  "Conversations.watch",
] as const;

type AdaptedTag = (typeof AdaptedTags)[number];

const adapted = new Set<string>(AdaptedTags);

// oxlint-disable-next-line anti-slop-effect/no-manual-tagged-type -- this is an `Extract` over the RPCs' own tag, not a hand-declared tagged value; the tags come from `AgentApi`.
type AdaptedOf<Rpcs extends Rpc.Any> = Extract<Rpcs, { readonly _tag: AdaptedTag }>;

/** The middleware the Api applies to its adapted calls; `never` when it applies none. */
type MiddlewareOf<Rpcs extends Rpc.Any> =
  AdaptedOf<Rpcs> extends infer Call extends Rpc.Any
    ? Call extends Rpc.Rpc<string, any, any, any, infer Middleware, any>
      ? Middleware
      : never
    : never;

/** Every middleware refusal an adapted call can answer with. */
export type MiddlewareErrors<Rpcs extends Rpc.Any = AgentRpcs> =
  MiddlewareOf<Rpcs> extends infer M
    ? M extends { readonly error: infer Error extends Schema.Top }
      ? Error["Type"]
      : never
    : never;

/**
 * A write or one-shot read failure, shaped as domain's `Failure`:
 * `Rejected` is the host's typed answer, `Denied` is a middleware refusal, and
 * `Unknown` is a lost reply or a defect. Retrying an `Unknown` with the same
 * `commandId` is safe; `Rejected` and `Denied` are decided.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-type -- `Failure` is domain's Foldkit message-result contract; its `Denied` member is the Api's middleware error union, which no single Schema declared here owns. */
export type Failure<Rpcs extends Rpc.Any = AgentRpcs> =
  | Readonly<{ _tag: "Rejected"; rejection: AgentApiError }>
  | Readonly<{ _tag: "Denied"; error: MiddlewareErrors<Rpcs> }>
  | Readonly<{ _tag: "Unknown" }>;
/* oxlint-enable anti-slop-effect/no-manual-tagged-type */

/** What a live read can fail with, before the Subscription maps it to a Message. */
export type ReadFailure<Rpcs extends Rpc.Any = AgentRpcs> =
  | AgentApiError
  | RpcClientError.RpcClientError
  | MiddlewareErrors<Rpcs>;

/** Per-call headers, resolved at execution time, as domain's `CommandHeaders`. */
export class AgentHeaders extends Context.Service<
  AgentHeaders,
  {
    readonly get: (call: string) => Effect.Effect<Headers.Input>;
  }
>()("@potion.run/pi-alchemy/AgentFoldkit/AgentHeaders") {}

const headersOf = (call: string): Effect.Effect<Option.Option<Headers.Input>> =>
  Effect.serviceOption(AgentHeaders).pipe(
    Effect.flatMap((headers) =>
      Option.match(headers, {
        onNone: () => Effect.succeedNone,
        onSome: (service) => Effect.asSome(service.get(call)),
      }),
    ),
  );

const callOptions = (headers: Option.Option<Headers.Input>): AgentCallOptions =>
  Option.match(headers, {
    onNone: () => ({}),
    onSome: (headers) => ({ headers }),
  });

/** The middleware errors of the adapted calls, the set the RPC server's exit schema unions. */
const denialsOf = (group: ApiGroup): ReadonlyArray<Schema.Top> => {
  const denials = Arr.flatMap(
    Arr.filter(Arr.fromIterable(group.requests.values()), (rpc) => adapted.has(rpc._tag)),
    (rpc) =>
      Arr.map(
        Arr.fromIterable(
          // SAFETY: every value in a group's `requests` is a constructed RPC with its middleware set; the map's read type erases that.
          (rpc as Rpc.AnyWithProps).middlewares,
        ),
        (middleware) => middleware.error,
      ),
  );

  return Arr.dedupe(denials);
};

interface ApiGroup {
  readonly requests: ReadonlyMap<string, Rpc.Any>;
}

const failureSchemaOf = <Rpcs extends Rpc.Any>(
  denials: ReadonlyArray<Schema.Top>,
): Schema.Schema<Failure<Rpcs>> =>
  // SAFETY: the Denied member is the union of the middleware error schemas the adapted calls declare, so its type is `MiddlewareErrors<Rpcs>`; the other members match `Failure` member for member.
  Schema.Union([
    Schema.TaggedStruct("Rejected", { rejection: AgentApiError }),
    Schema.TaggedStruct("Denied", {
      error: denials.length === 0 ? Schema.Never : Schema.Union(denials),
    }),
    Schema.TaggedStruct("Unknown", {}),
  ]) as Schema.Schema<Failure<Rpcs>>;

/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the three members mirror domain's `Failure`; they are the value a Foldkit Command returns, not an Effect error tag. */
const classifyFailure = <Rpcs extends Rpc.Any>(
  denials: ReadonlyArray<Schema.Top>,
  cause: Cause.Cause<unknown>,
): Failure<Rpcs> => {
  if (Cause.hasDies(cause)) return { _tag: "Unknown" };

  const error = cause.pipe(Cause.findErrorOption, Option.getOrUndefined);

  if (Schema.is(AgentApiError)(error)) return { _tag: "Rejected", rejection: error };

  if (Arr.some(denials, (denial) => Schema.is(denial)(error))) {
    // SAFETY: the failing error matched one of the adapted calls' middleware error schemas, whose type is `MiddlewareErrors<Rpcs>`.
    return { _tag: "Denied", error: error as MiddlewareErrors<Rpcs> };
  }

  return { _tag: "Unknown" };
};
/* oxlint-enable anti-slop-effect/no-manual-tagged-construction */

const readFailureOf = <Rpcs extends Rpc.Any>(
  denials: ReadonlyArray<Schema.Top>,
  error: unknown,
): ReadFailure<Rpcs> => {
  if (Schema.is(AgentApiError)(error)) return error;

  if (Arr.some(denials, (denial) => Schema.is(denial)(error))) {
    // SAFETY: the error matched one of the adapted calls' middleware error schemas.
    return error as MiddlewareErrors<Rpcs>;
  }

  // SAFETY: a read of an adapted call fails with the Api's own error, a middleware error, or the RPC client's transport error.
  return error as RpcClientError.RpcClientError;
};

// --------------------------------------------------------------- messages

const Id = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));

const ConversationListSchema = Schema.Array(ConversationRecordSchema);

const SubmitArgs = {
  conversationId: Id,
  draft: SubmissionDraftBody,
  commandId: Schema.String,
} satisfies Schema.Struct.Fields;

const CreateConversationArgs = {
  commandId: Schema.String,
} satisfies Schema.Struct.Fields;

const ForkConversationArgs = {
  conversationId: Id,
  entryId: Id,
  commandId: Schema.String,
} satisfies Schema.Struct.Fields;

const GetAgentArgs = {
  conversationId: Id,
  requestId: Schema.String,
} satisfies Schema.Struct.Fields;

const ConfigureConversationArgs = {
  conversationId: Id,
  requestId: Schema.String,
  model: Schema.optionalKey(ModelRefSchema.pipe(Schema.NullOr)),
  thinkingLevel: Schema.optionalKey(ThinkingLevelSchema.pipe(Schema.NullOr)),
} satisfies Schema.Struct.Fields;

const ListEntriesArgs = {
  conversationId: Id,
  requestId: Schema.String,
  minEntryId: Schema.optionalKey(Id),
  maxEntryId: Schema.optionalKey(Id),
  order: Schema.optionalKey(Schema.Literals(["ascending", "descending"])),
  take: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)))),
  after: Schema.optionalKey(CursorSchema),
} satisfies Schema.Struct.Fields;

const SubmissionArgs = {
  conversationId: Id,
  submissionId: Id,
  requestId: Schema.String,
} satisfies Schema.Struct.Fields;

const ListConversationsArgs = {
  requestId: Schema.String,
} satisfies Schema.Struct.Fields;

type MessageCases<Rpcs extends Rpc.Any> = {
  readonly SucceededSubmit: {
    readonly commandId: typeof Schema.String;
    readonly accepted: typeof AcceptedSchema;
  };
  readonly FailedSubmit: {
    readonly commandId: typeof Schema.String;
    readonly failure: Schema.Schema<Failure<Rpcs>>;
  };
  readonly SucceededCreateConversation: {
    readonly commandId: typeof Schema.String;
    readonly conversationId: typeof Id;
  };
  readonly FailedCreateConversation: {
    readonly commandId: typeof Schema.String;
    readonly failure: Schema.Schema<Failure<Rpcs>>;
  };
  readonly SucceededForkConversation: {
    readonly commandId: typeof Schema.String;
    readonly conversationId: typeof Id;
  };
  readonly FailedForkConversation: {
    readonly commandId: typeof Schema.String;
    readonly failure: Schema.Schema<Failure<Rpcs>>;
  };
  readonly SucceededGetAgent: {
    readonly requestId: typeof Schema.String;
    readonly info: typeof AgentInfoSchema;
  };
  readonly FailedGetAgent: {
    readonly requestId: typeof Schema.String;
    readonly failure: Schema.Schema<Failure<Rpcs>>;
  };
  readonly SucceededConfigureConversation: {
    readonly requestId: typeof Schema.String;
    readonly info: typeof AgentInfoSchema;
  };
  readonly FailedConfigureConversation: {
    readonly requestId: typeof Schema.String;
    readonly failure: Schema.Schema<Failure<Rpcs>>;
  };
  readonly SucceededListEntries: {
    readonly requestId: typeof Schema.String;
    readonly page: typeof EntryPageSchema;
  };
  readonly FailedListEntries: {
    readonly requestId: typeof Schema.String;
    readonly failure: Schema.Schema<Failure<Rpcs>>;
  };
  readonly SucceededSubmissionStatus: {
    readonly requestId: typeof Schema.String;
    readonly snapshot: typeof SubmissionSnapshotSchema;
  };
  readonly FailedSubmissionStatus: {
    readonly requestId: typeof Schema.String;
    readonly failure: Schema.Schema<Failure<Rpcs>>;
  };
  readonly SucceededSubmissionWait: {
    readonly requestId: typeof Schema.String;
    readonly snapshot: typeof SubmissionSnapshotSchema;
  };
  readonly FailedSubmissionWait: {
    readonly requestId: typeof Schema.String;
    readonly failure: Schema.Schema<Failure<Rpcs>>;
  };
  readonly SucceededListConversations: {
    readonly requestId: typeof Schema.String;
    readonly conversations: typeof ConversationListSchema;
  };
  readonly FailedListConversations: {
    readonly requestId: typeof Schema.String;
    readonly failure: Schema.Schema<Failure<Rpcs>>;
  };
};

type MessageType<Rpcs extends Rpc.Any> = MessageUnion<MessageCases<Rpcs>>["Type"];

// ------------------------------------------------------------ subscriptions

const ConversationDependencies = Schema.Struct({
  conversationId: Schema.Int,
  isEnabled: Schema.Boolean,
});

type ConversationDependencies = typeof ConversationDependencies.Type;

const EnabledDependencies = Schema.Struct({ isEnabled: Schema.Boolean });

type EnabledDependencies = typeof EnabledDependencies.Type;

/** Callbacks for the live conversation view. `onFailed` is a recovered watch failure, not the end of the stream. */
export interface ConversationWatchOptions<Model, Message, Rpcs extends Rpc.Any = AgentRpcs> {
  readonly conversationId: (model: Model) => number;
  readonly isEnabled?: (model: Model) => boolean;
  readonly window?: Readonly<{ min?: number; max?: number }>;
  readonly onView: (view: ConversationView) => Message;
  readonly onFailed: (message: string) => Message;
  readonly onFailure: (error: ReadFailure<Rpcs>) => Message;
  readonly onDefect: (cause: Cause.Cause<unknown>) => Message;
}

/** Callbacks for the live task graph. */
export interface ActivityWatchOptions<Model, Message, Rpcs extends Rpc.Any = AgentRpcs> {
  readonly isEnabled?: (model: Model) => boolean;
  readonly onGraph: (graph: TaskGraph) => Message;
  readonly onFailure: (error: ReadFailure<Rpcs>) => Message;
  readonly onDefect: (cause: Cause.Cause<unknown>) => Message;
}

/** Callbacks for the live conversation list: a snapshot, then each changed record to upsert. */
export interface ConversationsWatchOptions<Model, Message, Rpcs extends Rpc.Any = AgentRpcs> {
  readonly isEnabled?: (model: Model) => boolean;
  readonly onSnapshot: (conversations: ReadonlyArray<ConversationRecord>) => Message;
  readonly onChanged: (conversation: ConversationRecord) => Message;
  readonly onFailure: (error: ReadFailure<Rpcs>) => Message;
  readonly onDefect: (cause: Cause.Cause<unknown>) => Message;
}

const catchReadCause =
  <Rpcs extends Rpc.Any, Message, A, E, R>(
    options: {
      readonly onFailure: (error: ReadFailure<Rpcs>) => Message;
      readonly onDefect: (cause: Cause.Cause<unknown>) => Message;
    },
    denials: ReadonlyArray<Schema.Top>,
  ) =>
  (stream: Stream.Stream<A, E, R>): Stream.Stream<A | Message, never, R> =>
    stream.pipe(
      Stream.catchCause((cause) => {
        if (Cause.hasDies(cause)) return Stream.succeed(options.onDefect(cause));

        const error = cause.pipe(Cause.findErrorOption, Option.getOrUndefined);

        return error === undefined
          ? // SAFETY: `hasDies` was ruled out above and no typed failure remains, so the cause is interruption-only; re-failing it does not widen the stream's error channel.
            Stream.failCause(cause as Cause.Cause<never>)
          : Stream.succeed(options.onFailure(readFailureOf(denials, error)));
      }),
    );

// ------------------------------------------------------------------- api

/**
 * A Foldkit client for one agent Api: `Succeeded*` / `Failed*` Commands, and
 * Subscriptions for the conversation, its activity, and the conversation list.
 */
export interface AgentFoldkit<Name extends string, Rpcs extends Rpc.Any = AgentRpcs> {
  /** Every result Message, nested in the app's own union as `{ message: Agent.Message }`. */
  readonly Message: MessageUnion<MessageCases<Rpcs>>;
  readonly Submit: Command.CommandDefinitionWithArgs<
    "Submit",
    typeof SubmitArgs,
    Effect.Effect<MessageType<Rpcs>, never, ClientKey<Name>>
  >;
  readonly CreateConversation: Command.CommandDefinitionWithArgs<
    "CreateConversation",
    typeof CreateConversationArgs,
    Effect.Effect<MessageType<Rpcs>, never, ClientKey<Name>>
  >;
  readonly ForkConversation: Command.CommandDefinitionWithArgs<
    "ForkConversation",
    typeof ForkConversationArgs,
    Effect.Effect<MessageType<Rpcs>, never, ClientKey<Name>>
  >;
  readonly Agent: {
    readonly get: Command.CommandDefinitionWithArgs<
      "Agent.get",
      typeof GetAgentArgs,
      Effect.Effect<MessageType<Rpcs>, never, ClientKey<Name>>
    >;
  };
  readonly Conversation: {
    readonly configure: Command.CommandDefinitionWithArgs<
      "Conversation.configure",
      typeof ConfigureConversationArgs,
      Effect.Effect<MessageType<Rpcs>, never, ClientKey<Name>>
    >;
    readonly watch: <Model, Message>(
      options: ConversationWatchOptions<Model, Message, Rpcs>,
    ) => Subscription.EntryWithoutKeepAlive<
      Model,
      Message,
      ConversationDependencies,
      ClientKey<Name>
    >;
  };
  readonly Entries: {
    readonly list: Command.CommandDefinitionWithArgs<
      "Entries.list",
      typeof ListEntriesArgs,
      Effect.Effect<MessageType<Rpcs>, never, ClientKey<Name>>
    >;
  };
  readonly Submission: {
    readonly status: Command.CommandDefinitionWithArgs<
      "Submission.status",
      typeof SubmissionArgs,
      Effect.Effect<MessageType<Rpcs>, never, ClientKey<Name>>
    >;
    readonly wait: Command.CommandDefinitionWithArgs<
      "Submission.wait",
      typeof SubmissionArgs,
      Effect.Effect<MessageType<Rpcs>, never, ClientKey<Name>>
    >;
  };
  readonly Conversations: {
    readonly list: Command.CommandDefinitionWithArgs<
      "Conversations.list",
      typeof ListConversationsArgs,
      Effect.Effect<MessageType<Rpcs>, never, ClientKey<Name>>
    >;
    readonly watch: <Model, Message>(
      options: ConversationsWatchOptions<Model, Message, Rpcs>,
    ) => Subscription.EntryWithoutKeepAlive<Model, Message, EnabledDependencies, ClientKey<Name>>;
  };
  readonly Activity: {
    readonly watch: <Model, Message>(
      options: ActivityWatchOptions<Model, Message, Rpcs>,
    ) => Subscription.EntryWithoutKeepAlive<Model, Message, EnabledDependencies, ClientKey<Name>>;
  };
}

/**
 * Build the Foldkit surface for an agent Api. Provide `api.Client` in the
 * app's runtime resources; nothing here opens a connection.
 */
// oxlint-disable-next-line anti-slop-martinfowler/long-function -- the body enumerates the agent's fixed published surface one call at a time, as domain's `commandDefinitions` does; each block is the same shape, and splitting it would scatter the one published language.
export function agentFoldkit<Name extends string, Rpcs extends Rpc.Any>(
  api: AgentApiClass<Name, Rpcs>,
): AgentFoldkit<Name, Rpcs> {
  const missing = Arr.filter(AdaptedTags, (tag) => !api.group.requests.has(tag));

  if (missing.length > 0) {
    throw AgentApiConfigError.make({
      message: `The Foldkit client cannot adapt the agent Api. It does not publish ${Arr.join(
        Arr.map(missing, (tag) => `"${tag}"`),
        ", ",
      )}, and a Foldkit app drives every live read and every one-shot call. Fix: pass the full AgentApi (or an AgentApi.make that publishes all its calls), not AgentApi.subset({ expose }).`,
      cause: new Error(`Missing AgentApi tags: ${Arr.join(missing, ", ")}`),
    });
  }

  const denials = denialsOf(api.group);
  const failure = failureSchemaOf<Rpcs>(denials);

  const cases: MessageCases<Rpcs> = {
    SucceededSubmit: { commandId: Schema.String, accepted: AcceptedSchema },
    FailedSubmit: { commandId: Schema.String, failure },
    SucceededCreateConversation: { commandId: Schema.String, conversationId: Id },
    FailedCreateConversation: { commandId: Schema.String, failure },
    SucceededForkConversation: { commandId: Schema.String, conversationId: Id },
    FailedForkConversation: { commandId: Schema.String, failure },
    SucceededGetAgent: { requestId: Schema.String, info: AgentInfoSchema },
    FailedGetAgent: { requestId: Schema.String, failure },
    SucceededConfigureConversation: { requestId: Schema.String, info: AgentInfoSchema },
    FailedConfigureConversation: { requestId: Schema.String, failure },
    SucceededListEntries: { requestId: Schema.String, page: EntryPageSchema },
    FailedListEntries: { requestId: Schema.String, failure },
    SucceededSubmissionStatus: { requestId: Schema.String, snapshot: SubmissionSnapshotSchema },
    FailedSubmissionStatus: { requestId: Schema.String, failure },
    SucceededSubmissionWait: { requestId: Schema.String, snapshot: SubmissionSnapshotSchema },
    FailedSubmissionWait: { requestId: Schema.String, failure },
    SucceededListConversations: {
      requestId: Schema.String,
      conversations: ConversationListSchema,
    },
    FailedListConversations: { requestId: Schema.String, failure },
  };

  const Message = defineMessageUnion(cases);
  const client = Effect.service(api.Client);

  const Submit = Command.define("Submit", {
    args: SubmitArgs,
    messages: [Message],
    execute: Effect.fn(
      function* ({ conversationId, draft, commandId }) {
        const running = yield* client;
        const headers = yield* headersOf("Submit");

        const accepted = yield* running.conversation(conversationId).submit(draft, {
          ...callOptions(headers),
          commandId,
        });

        return Message.SucceededSubmit({ commandId, accepted });
      },
      (effect, { commandId }) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => Cause.hasFails(cause) || Cause.hasDies(cause),
            (cause) =>
              Effect.succeed(
                Message.FailedSubmit({
                  commandId,
                  failure: classifyFailure(denials, cause),
                }),
              ),
          ),
          Effect.orDie,
        ),
    ),
  });

  const CreateConversation = Command.define("CreateConversation", {
    args: CreateConversationArgs,
    messages: [Message],
    execute: Effect.fn(
      function* ({ commandId }) {
        const running = yield* client;
        const headers = yield* headersOf("CreateConversation");

        const result = yield* running.CreateConversation({ commandId }, callOptions(headers));

        return Message.SucceededCreateConversation({
          commandId,
          conversationId: result.conversationId,
        });
      },
      (effect, { commandId }) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => Cause.hasFails(cause) || Cause.hasDies(cause),
            (cause) =>
              Effect.succeed(
                Message.FailedCreateConversation({
                  commandId,
                  failure: classifyFailure(denials, cause),
                }),
              ),
          ),
          Effect.orDie,
        ),
    ),
  });

  const ForkConversation = Command.define("ForkConversation", {
    args: ForkConversationArgs,
    messages: [Message],
    execute: Effect.fn(
      function* ({ conversationId, entryId, commandId }) {
        const running = yield* client;
        const headers = yield* headersOf("ForkConversation");

        const result = yield* running
          .conversation(conversationId)
          .fork(entryId, commandId, callOptions(headers));

        return Message.SucceededForkConversation({
          commandId,
          conversationId: result.conversationId,
        });
      },
      (effect, { commandId }) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => Cause.hasFails(cause) || Cause.hasDies(cause),
            (cause) =>
              Effect.succeed(
                Message.FailedForkConversation({
                  commandId,
                  failure: classifyFailure(denials, cause),
                }),
              ),
          ),
          Effect.orDie,
        ),
    ),
  });

  const GetAgent = Command.define("Agent.get", {
    args: GetAgentArgs,
    messages: [Message],
    execute: Effect.fn(
      function* ({ conversationId, requestId }) {
        const running = yield* client;
        const headers = yield* headersOf("Agent.get");

        const info = yield* running.conversation(conversationId).get(callOptions(headers));

        return Message.SucceededGetAgent({ requestId, info });
      },
      (effect, { requestId }) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => Cause.hasFails(cause) || Cause.hasDies(cause),
            (cause) =>
              Effect.succeed(
                Message.FailedGetAgent({
                  requestId,
                  failure: classifyFailure(denials, cause),
                }),
              ),
          ),
          Effect.orDie,
        ),
    ),
  });

  const ConfigureConversation = Command.define("Conversation.configure", {
    args: ConfigureConversationArgs,
    messages: [Message],
    execute: Effect.fn(
      function* ({ conversationId, requestId, ...change }) {
        const running = yield* client;
        const headers = yield* headersOf("Conversation.configure");

        const info = yield* running
          .conversation(conversationId)
          .configure(change, callOptions(headers));

        return Message.SucceededConfigureConversation({ requestId, info });
      },
      (effect, { requestId }) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => Cause.hasFails(cause) || Cause.hasDies(cause),
            (cause) =>
              Effect.succeed(
                Message.FailedConfigureConversation({
                  requestId,
                  failure: classifyFailure(denials, cause),
                }),
              ),
          ),
          Effect.orDie,
        ),
    ),
  });

  const ListEntries = Command.define("Entries.list", {
    args: ListEntriesArgs,
    messages: [Message],
    execute: Effect.fn(
      function* ({ conversationId, requestId, ...query }) {
        const running = yield* client;
        const headers = yield* headersOf("Entries.list");

        const page = yield* running
          .conversation(conversationId)
          .entries(query, callOptions(headers));

        return Message.SucceededListEntries({ requestId, page });
      },
      (effect, { requestId }) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => Cause.hasFails(cause) || Cause.hasDies(cause),
            (cause) =>
              Effect.succeed(
                Message.FailedListEntries({
                  requestId,
                  failure: classifyFailure(denials, cause),
                }),
              ),
          ),
          Effect.orDie,
        ),
    ),
  });

  const SubmissionStatus = Command.define("Submission.status", {
    args: SubmissionArgs,
    messages: [Message],
    execute: Effect.fn(
      function* ({ conversationId, submissionId, requestId }) {
        const running = yield* client;
        const headers = yield* headersOf("Submission.status");

        const snapshot = yield* running
          .conversation(conversationId)
          .status(submissionId, callOptions(headers));

        return Message.SucceededSubmissionStatus({ requestId, snapshot });
      },
      (effect, { requestId }) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => Cause.hasFails(cause) || Cause.hasDies(cause),
            (cause) =>
              Effect.succeed(
                Message.FailedSubmissionStatus({
                  requestId,
                  failure: classifyFailure(denials, cause),
                }),
              ),
          ),
          Effect.orDie,
        ),
    ),
  });

  const SubmissionWait = Command.define("Submission.wait", {
    args: SubmissionArgs,
    messages: [Message],
    execute: Effect.fn(
      function* ({ conversationId, submissionId, requestId }) {
        const running = yield* client;
        const headers = yield* headersOf("Submission.wait");

        const snapshot = yield* running
          .conversation(conversationId)
          .wait(submissionId, callOptions(headers));

        return Message.SucceededSubmissionWait({ requestId, snapshot });
      },
      (effect, { requestId }) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => Cause.hasFails(cause) || Cause.hasDies(cause),
            (cause) =>
              Effect.succeed(
                Message.FailedSubmissionWait({
                  requestId,
                  failure: classifyFailure(denials, cause),
                }),
              ),
          ),
          Effect.orDie,
        ),
    ),
  });

  const ListConversations = Command.define("Conversations.list", {
    args: ListConversationsArgs,
    messages: [Message],
    execute: Effect.fn(
      function* ({ requestId }) {
        const running = yield* client;
        const headers = yield* headersOf("Conversations.list");

        const conversations = yield* running.Conversations.list(callOptions(headers));

        return Message.SucceededListConversations({
          requestId,
          conversations: [...conversations],
        });
      },
      (effect, { requestId }) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => Cause.hasFails(cause) || Cause.hasDies(cause),
            (cause) =>
              Effect.succeed(
                Message.FailedListConversations({
                  requestId,
                  failure: classifyFailure(denials, cause),
                }),
              ),
          ),
          Effect.orDie,
        ),
    ),
  });

  const watchConversation = <Model, WatchMessage>(
    options: ConversationWatchOptions<Model, WatchMessage, Rpcs>,
  ): Subscription.EntryWithoutKeepAlive<
    Model,
    WatchMessage,
    ConversationDependencies,
    ClientKey<Name>
  > => ({
    dependenciesSchema: ConversationDependencies,
    modelToDependencies: (model) => ({
      conversationId: options.conversationId(model),
      isEnabled: options.isEnabled?.(model) ?? true,
    }),
    dependenciesToStream: ({ conversationId, isEnabled }) =>
      isEnabled
        ? Stream.unwrap(
            Effect.gen(function* () {
              const running = yield* client;
              const headers = yield* headersOf("Conversation.watch");

              return running
                .conversation(conversationId)
                .watch(options.window, callOptions(headers))
                .pipe(
                  Stream.mapAccum(
                    () => Option.none<ConversationView>(),
                    (view, frame) => {
                      if (frame.kind === "snapshot") {
                        return [Option.some(frame.view), [options.onView(frame.view)]];
                      }

                      if (frame.kind === "ops") {
                        return Option.match(view, {
                          onNone: () => [view, []],
                          onSome: (current) => {
                            const next = applyImmutable(current, frame.ops);

                            return [Option.some(next), [options.onView(next)]];
                          },
                        });
                      }

                      return [view, [options.onFailed(frame.message)]];
                    },
                  ),
                  catchReadCause(options, denials),
                );
            }),
          )
        : Stream.empty,
  });

  const watchActivity = <Model, WatchMessage>(
    options: ActivityWatchOptions<Model, WatchMessage, Rpcs>,
  ): Subscription.EntryWithoutKeepAlive<
    Model,
    WatchMessage,
    EnabledDependencies,
    ClientKey<Name>
  > => ({
    dependenciesSchema: EnabledDependencies,
    modelToDependencies: (model) => ({
      isEnabled: options.isEnabled?.(model) ?? true,
    }),
    dependenciesToStream: ({ isEnabled }) =>
      isEnabled
        ? Stream.unwrap(
            Effect.gen(function* () {
              const running = yield* client;
              const headers = yield* headersOf("Activity.watch");

              return running.Activity.watch(callOptions(headers)).pipe(
                Stream.map((graph) => options.onGraph(graph)),
                catchReadCause(options, denials),
              );
            }),
          )
        : Stream.empty,
  });

  const watchConversations = <Model, WatchMessage>(
    options: ConversationsWatchOptions<Model, WatchMessage, Rpcs>,
  ): Subscription.EntryWithoutKeepAlive<
    Model,
    WatchMessage,
    EnabledDependencies,
    ClientKey<Name>
  > => ({
    dependenciesSchema: EnabledDependencies,
    modelToDependencies: (model) => ({
      isEnabled: options.isEnabled?.(model) ?? true,
    }),
    dependenciesToStream: ({ isEnabled }) =>
      isEnabled
        ? Stream.unwrap(
            Effect.gen(function* () {
              const running = yield* client;
              const headers = yield* headersOf("Conversations.watch");

              return running.Conversations.watch(callOptions(headers)).pipe(
                Stream.map((frame) =>
                  frame.kind === "snapshot"
                    ? options.onSnapshot(frame.conversations)
                    : options.onChanged(frame.conversation),
                ),
                catchReadCause(options, denials),
              );
            }),
          )
        : Stream.empty,
  });

  return {
    Message,
    Submit,
    CreateConversation,
    ForkConversation,
    Agent: { get: GetAgent },
    Conversation: { configure: ConfigureConversation, watch: watchConversation },
    Entries: { list: ListEntries },
    Submission: { status: SubmissionStatus, wait: SubmissionWait },
    Conversations: { list: ListConversations, watch: watchConversations },
    Activity: { watch: watchActivity },
  };
}
