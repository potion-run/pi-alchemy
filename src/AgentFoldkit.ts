// upstream: @alchemy.run/domain packages/domain/src/Foldkit.ts — see docs/upstream.md; `pnpm check:upstream` tracks the pinned fingerprint.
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
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, type Subscription } from "foldkit";
import { defineMessageUnion, type MessageUnion } from "foldkit/message";
import {
  type AgentApiClass,
  AgentApiStreamTags,
  type AgentApiTag,
  type AgentCallOptions,
  type AgentClientFailure,
  AgentOneShotTags,
  type AgentRpcs,
  type ClientKey,
  ConfigureConversationFields,
  EntriesQueryFields,
} from "./AgentApi.ts";
import {
  classifyAgentFailure,
  classifyCause,
  denialsOf,
  failureSchemaOf,
  readFailureOf,
  type AgentFailure,
  type AgentReadFailure,
} from "./AgentFailure.ts";

export type {
  AgentFailure as Failure,
  AgentReadFailure as ReadFailure,
  MiddlewareErrors,
} from "./AgentFailure.ts";

import { AgentApiConfigError } from "./Errors.ts";
import {
  AcceptedSchema,
  AgentInfoSchema,
  ConversationRecordSchema,
  EntryPageSchema,
  IdSchema,
  SubmissionDraftBody,
  SubmissionSnapshotSchema,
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
 * always publishes, derived from the shared sets so a new call cannot go
 * missing. A subset that omits one of these is refused below rather than
 * silently publishing a smaller Foldkit surface.
 */
const AdaptedTags: ReadonlyArray<AgentApiTag> = [...AgentOneShotTags, ...AgentApiStreamTags];

const adapted = new Set<string>(AdaptedTags);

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

// --------------------------------------------------------------- messages

const ConversationListSchema = Schema.Array(ConversationRecordSchema);

const SubmitArgs = {
  conversationId: IdSchema,
  draft: SubmissionDraftBody,
  commandId: Schema.String,
} satisfies Schema.Struct.Fields;

const CreateConversationArgs = {
  commandId: Schema.String,
} satisfies Schema.Struct.Fields;

const ForkConversationArgs = {
  conversationId: IdSchema,
  entryId: IdSchema,
  commandId: Schema.String,
} satisfies Schema.Struct.Fields;

const GetAgentArgs = {
  conversationId: IdSchema,
  requestId: Schema.String,
} satisfies Schema.Struct.Fields;

const ConfigureConversationArgs = {
  conversationId: IdSchema,
  requestId: Schema.String,
  ...ConfigureConversationFields,
} satisfies Schema.Struct.Fields;

const ListEntriesArgs = {
  conversationId: IdSchema,
  requestId: Schema.String,
  ...EntriesQueryFields,
} satisfies Schema.Struct.Fields;

const SubmissionArgs = {
  conversationId: IdSchema,
  submissionId: IdSchema,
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
    readonly failure: Schema.Schema<AgentFailure<Rpcs>>;
  };
  readonly SucceededCreateConversation: {
    readonly commandId: typeof Schema.String;
    readonly conversationId: typeof IdSchema;
  };
  readonly FailedCreateConversation: {
    readonly commandId: typeof Schema.String;
    readonly failure: Schema.Schema<AgentFailure<Rpcs>>;
  };
  readonly SucceededForkConversation: {
    readonly commandId: typeof Schema.String;
    readonly conversationId: typeof IdSchema;
  };
  readonly FailedForkConversation: {
    readonly commandId: typeof Schema.String;
    readonly failure: Schema.Schema<AgentFailure<Rpcs>>;
  };
  readonly SucceededGetAgent: {
    readonly requestId: typeof Schema.String;
    readonly info: typeof AgentInfoSchema;
  };
  readonly FailedGetAgent: {
    readonly requestId: typeof Schema.String;
    readonly failure: Schema.Schema<AgentFailure<Rpcs>>;
  };
  readonly SucceededConfigureConversation: {
    readonly requestId: typeof Schema.String;
    readonly info: typeof AgentInfoSchema;
  };
  readonly FailedConfigureConversation: {
    readonly requestId: typeof Schema.String;
    readonly failure: Schema.Schema<AgentFailure<Rpcs>>;
  };
  readonly SucceededListEntries: {
    readonly requestId: typeof Schema.String;
    readonly page: typeof EntryPageSchema;
  };
  readonly FailedListEntries: {
    readonly requestId: typeof Schema.String;
    readonly failure: Schema.Schema<AgentFailure<Rpcs>>;
  };
  readonly SucceededSubmissionStatus: {
    readonly requestId: typeof Schema.String;
    readonly snapshot: typeof SubmissionSnapshotSchema;
  };
  readonly FailedSubmissionStatus: {
    readonly requestId: typeof Schema.String;
    readonly failure: Schema.Schema<AgentFailure<Rpcs>>;
  };
  readonly SucceededSubmissionWait: {
    readonly requestId: typeof Schema.String;
    readonly snapshot: typeof SubmissionSnapshotSchema;
  };
  readonly FailedSubmissionWait: {
    readonly requestId: typeof Schema.String;
    readonly failure: Schema.Schema<AgentFailure<Rpcs>>;
  };
  readonly SucceededListConversations: {
    readonly requestId: typeof Schema.String;
    readonly conversations: typeof ConversationListSchema;
  };
  readonly FailedListConversations: {
    readonly requestId: typeof Schema.String;
    readonly failure: Schema.Schema<AgentFailure<Rpcs>>;
  };
};

/**
 * The result Messages one adapted call can produce. A call's Command carries
 * only its own pair, so an app handles what it can receive instead of the
 * whole published surface.
 */
type CallResult<Rpcs extends Rpc.Any, Tags extends keyof MessageCases<Rpcs>> = MessageUnion<
  Pick<MessageCases<Rpcs>, Tags>
>["Type"];

/** One adapted call: its args schema, and its own result pair. */
type AdaptedCall<
  Name extends string,
  Rpcs extends Rpc.Any,
  Call extends string,
  Fields extends Schema.Struct.Fields,
  Tags extends keyof MessageCases<Rpcs>,
> = Command.CommandDefinitionWithArgs<
  Call,
  Fields,
  Effect.Effect<CallResult<Rpcs, Tags>, never, ClientKey<Name>>
>;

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
  readonly onFailure: (error: AgentReadFailure<Rpcs>) => Message;
  readonly onDefect: (cause: Cause.Cause<unknown>) => Message;
}

/** Callbacks for the live task graph. */
export interface ActivityWatchOptions<Model, Message, Rpcs extends Rpc.Any = AgentRpcs> {
  readonly isEnabled?: (model: Model) => boolean;
  readonly onGraph: (graph: TaskGraph) => Message;
  readonly onFailure: (error: AgentReadFailure<Rpcs>) => Message;
  readonly onDefect: (cause: Cause.Cause<unknown>) => Message;
}

/** Callbacks for the live conversation list: a snapshot, then each changed record to upsert. */
export interface ConversationsWatchOptions<Model, Message, Rpcs extends Rpc.Any = AgentRpcs> {
  readonly isEnabled?: (model: Model) => boolean;
  readonly onSnapshot: (conversations: ReadonlyArray<ConversationRecord>) => Message;
  readonly onChanged: (conversation: ConversationRecord) => Message;
  readonly onFailure: (error: AgentReadFailure<Rpcs>) => Message;
  readonly onDefect: (cause: Cause.Cause<unknown>) => Message;
}

const catchReadCause =
  <Rpcs extends Rpc.Any, Message, A, E, R>(
    options: {
      readonly onFailure: (error: AgentReadFailure<Rpcs>) => Message;
      readonly onDefect: (cause: Cause.Cause<unknown>) => Message;
    },
    denials: ReadonlyArray<Schema.Top>,
  ) =>
  (stream: Stream.Stream<A, E, R>): Stream.Stream<A | Message, never, R> =>
    stream.pipe(
      Stream.catchCause((cause) => {
        const classified = classifyCause(cause);

        if (classified.kind === "interruption") {
          // SAFETY: classification ruled out every typed failure, so an interruption-only cause re-failed here does not widen the stream's error channel.
          return Stream.failCause(cause as Cause.Cause<never>);
        }

        return Stream.succeed(
          classified.kind === "defect"
            ? options.onDefect(cause)
            : options.onFailure(readFailureOf(denials, classified.error)),
        );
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
  readonly Submit: AdaptedCall<
    Name,
    Rpcs,
    "Submit",
    typeof SubmitArgs,
    "SucceededSubmit" | "FailedSubmit"
  >;
  readonly CreateConversation: AdaptedCall<
    Name,
    Rpcs,
    "CreateConversation",
    typeof CreateConversationArgs,
    "SucceededCreateConversation" | "FailedCreateConversation"
  >;
  readonly ForkConversation: AdaptedCall<
    Name,
    Rpcs,
    "ForkConversation",
    typeof ForkConversationArgs,
    "SucceededForkConversation" | "FailedForkConversation"
  >;
  readonly Agent: {
    readonly get: AdaptedCall<
      Name,
      Rpcs,
      "Agent.get",
      typeof GetAgentArgs,
      "SucceededGetAgent" | "FailedGetAgent"
    >;
  };
  readonly Conversation: {
    readonly configure: AdaptedCall<
      Name,
      Rpcs,
      "Conversation.configure",
      typeof ConfigureConversationArgs,
      "SucceededConfigureConversation" | "FailedConfigureConversation"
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
    readonly list: AdaptedCall<
      Name,
      Rpcs,
      "Entries.list",
      typeof ListEntriesArgs,
      "SucceededListEntries" | "FailedListEntries"
    >;
  };
  readonly Submission: {
    readonly status: AdaptedCall<
      Name,
      Rpcs,
      "Submission.status",
      typeof SubmissionArgs,
      "SucceededSubmissionStatus" | "FailedSubmissionStatus"
    >;
    readonly wait: AdaptedCall<
      Name,
      Rpcs,
      "Submission.wait",
      typeof SubmissionArgs,
      "SucceededSubmissionWait" | "FailedSubmissionWait"
    >;
  };
  readonly Conversations: {
    readonly list: AdaptedCall<
      Name,
      Rpcs,
      "Conversations.list",
      typeof ListConversationsArgs,
      "SucceededListConversations" | "FailedListConversations"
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

  const denials = denialsOf(api.group, adapted);
  const failure = failureSchemaOf<Rpcs>(denials);

  const cases: MessageCases<Rpcs> = {
    SucceededSubmit: { commandId: Schema.String, accepted: AcceptedSchema },
    FailedSubmit: { commandId: Schema.String, failure },
    SucceededCreateConversation: { commandId: Schema.String, conversationId: IdSchema },
    FailedCreateConversation: { commandId: Schema.String, failure },
    SucceededForkConversation: { commandId: Schema.String, conversationId: IdSchema },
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

  type CommandInput<Fields extends Schema.Struct.Fields> = Schema.Schema.Type<
    Schema.Struct<Fields>
  >;

  const commandOf = <
    const Call extends string,
    const Fields extends Schema.Struct.Fields,
    const Messages extends ReadonlyArray<Schema.Top>,
  >(
    tag: Call,
    call: { readonly args: Fields; readonly messages: Messages },
    run: (
      input: CommandInput<Fields>,
    ) => Generator<
      Effect.Effect<unknown, AgentClientFailure<Rpcs>, ClientKey<Name>>,
      Schema.Schema.Type<Messages[number]>,
      never
    >,
    failed: (
      input: CommandInput<Fields>,
      failure: AgentFailure<Rpcs>,
    ) => Schema.Schema.Type<Messages[number]>,
  ): Command.CommandDefinitionWithArgs<
    Call,
    Fields,
    Effect.Effect<Schema.Schema.Type<Messages[number]>, never, ClientKey<Name>>
  > =>
    Command.define(tag, {
      args: call.args,
      messages: call.messages,
      execute: Effect.fn(run, (effect, input) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => Cause.hasFails(cause) || Cause.hasDies(cause),
            (cause) => Effect.succeed(failed(input, classifyAgentFailure(denials, cause))),
          ),
          Effect.orDie,
        ),
      ),
    });

  const Submit = commandOf(
    "Submit",
    { args: SubmitArgs, messages: [Message.SucceededSubmit, Message.FailedSubmit] },
    function* ({ conversationId, draft, commandId }) {
      const running = yield* client;
      const headers = yield* headersOf("Submit");

      const accepted = yield* running.conversation(conversationId).submit(draft, {
        ...callOptions(headers),
        commandId,
      });

      return Message.SucceededSubmit({ commandId, accepted });
    },
    ({ commandId }, failure) => Message.FailedSubmit({ commandId, failure }),
  );

  const CreateConversation = commandOf(
    "CreateConversation",
    {
      args: CreateConversationArgs,
      messages: [Message.SucceededCreateConversation, Message.FailedCreateConversation],
    },
    function* ({ commandId }) {
      const running = yield* client;
      const headers = yield* headersOf("CreateConversation");

      const result = yield* running.CreateConversation({ commandId }, callOptions(headers));

      return Message.SucceededCreateConversation({
        commandId,
        conversationId: result.conversationId,
      });
    },
    ({ commandId }, failure) => Message.FailedCreateConversation({ commandId, failure }),
  );

  const ForkConversation = commandOf(
    "ForkConversation",
    {
      args: ForkConversationArgs,
      messages: [Message.SucceededForkConversation, Message.FailedForkConversation],
    },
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
    ({ commandId }, failure) => Message.FailedForkConversation({ commandId, failure }),
  );

  const GetAgent = commandOf(
    "Agent.get",
    { args: GetAgentArgs, messages: [Message.SucceededGetAgent, Message.FailedGetAgent] },
    function* ({ conversationId, requestId }) {
      const running = yield* client;
      const headers = yield* headersOf("Agent.get");

      const info = yield* running.conversation(conversationId).get(callOptions(headers));

      return Message.SucceededGetAgent({ requestId, info });
    },
    ({ requestId }, failure) => Message.FailedGetAgent({ requestId, failure }),
  );

  const ConfigureConversation = commandOf(
    "Conversation.configure",
    {
      args: ConfigureConversationArgs,
      messages: [Message.SucceededConfigureConversation, Message.FailedConfigureConversation],
    },
    function* ({ conversationId, requestId, ...change }) {
      const running = yield* client;
      const headers = yield* headersOf("Conversation.configure");

      const info = yield* running
        .conversation(conversationId)
        .configure(change, callOptions(headers));

      return Message.SucceededConfigureConversation({ requestId, info });
    },
    ({ requestId }, failure) => Message.FailedConfigureConversation({ requestId, failure }),
  );

  const ListEntries = commandOf(
    "Entries.list",
    { args: ListEntriesArgs, messages: [Message.SucceededListEntries, Message.FailedListEntries] },
    function* ({ conversationId, requestId, ...query }) {
      const running = yield* client;
      const headers = yield* headersOf("Entries.list");

      const page = yield* running.conversation(conversationId).entries(query, callOptions(headers));

      return Message.SucceededListEntries({ requestId, page });
    },
    ({ requestId }, failure) => Message.FailedListEntries({ requestId, failure }),
  );

  const SubmissionStatus = commandOf(
    "Submission.status",
    {
      args: SubmissionArgs,
      messages: [Message.SucceededSubmissionStatus, Message.FailedSubmissionStatus],
    },
    function* ({ conversationId, submissionId, requestId }) {
      const running = yield* client;
      const headers = yield* headersOf("Submission.status");

      const snapshot = yield* running
        .conversation(conversationId)
        .status(submissionId, callOptions(headers));

      return Message.SucceededSubmissionStatus({ requestId, snapshot });
    },
    ({ requestId }, failure) => Message.FailedSubmissionStatus({ requestId, failure }),
  );

  const SubmissionWait = commandOf(
    "Submission.wait",
    {
      args: SubmissionArgs,
      messages: [Message.SucceededSubmissionWait, Message.FailedSubmissionWait],
    },
    function* ({ conversationId, submissionId, requestId }) {
      const running = yield* client;
      const headers = yield* headersOf("Submission.wait");

      const snapshot = yield* running
        .conversation(conversationId)
        .wait(submissionId, callOptions(headers));

      return Message.SucceededSubmissionWait({ requestId, snapshot });
    },
    ({ requestId }, failure) => Message.FailedSubmissionWait({ requestId, failure }),
  );

  const ListConversations = commandOf(
    "Conversations.list",
    {
      args: ListConversationsArgs,
      messages: [Message.SucceededListConversations, Message.FailedListConversations],
    },
    function* ({ requestId }) {
      const running = yield* client;
      const headers = yield* headersOf("Conversations.list");

      const conversations = yield* running.Conversations.list(callOptions(headers));

      return Message.SucceededListConversations({
        requestId,
        conversations: [...conversations],
      });
    },
    ({ requestId }, failure) => Message.FailedListConversations({ requestId, failure }),
  );

  const subscriptionOf = <Model, WatchMessage, Dependencies extends { isEnabled: boolean }>(
    dependenciesSchema: Schema.Schema<Dependencies> & {
      readonly fields: Schema.Struct.Fields;
    },
    modelToDependencies: (model: Model) => Dependencies,
    watch: (dependencies: Dependencies) => Stream.Stream<WatchMessage, never, ClientKey<Name>>,
  ): Subscription.EntryWithoutKeepAlive<Model, WatchMessage, Dependencies, ClientKey<Name>> => ({
    dependenciesSchema,
    modelToDependencies,
    dependenciesToStream: (dependencies) =>
      dependencies.isEnabled ? watch(dependencies) : Stream.empty,
  });

  const watchConversation = <Model, WatchMessage>(
    options: ConversationWatchOptions<Model, WatchMessage, Rpcs>,
  ) =>
    subscriptionOf<Model, WatchMessage, ConversationDependencies>(
      ConversationDependencies,
      (model) => ({
        conversationId: options.conversationId(model),
        isEnabled: options.isEnabled?.(model) ?? true,
      }),
      ({ conversationId }) =>
        Stream.unwrap(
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
              );
          }),
        ).pipe(catchReadCause(options, denials)),
    );

  const watchActivity = <Model, WatchMessage>(
    options: ActivityWatchOptions<Model, WatchMessage, Rpcs>,
  ) =>
    subscriptionOf<Model, WatchMessage, EnabledDependencies>(
      EnabledDependencies,
      (model) => ({ isEnabled: options.isEnabled?.(model) ?? true }),
      () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const running = yield* client;
            const headers = yield* headersOf("Activity.watch");

            return running.Activity.watch(callOptions(headers)).pipe(
              Stream.map((graph) => options.onGraph(graph)),
            );
          }),
        ).pipe(catchReadCause(options, denials)),
    );

  const watchConversations = <Model, WatchMessage>(
    options: ConversationsWatchOptions<Model, WatchMessage, Rpcs>,
  ) =>
    subscriptionOf<Model, WatchMessage, EnabledDependencies>(
      EnabledDependencies,
      (model) => ({ isEnabled: options.isEnabled?.(model) ?? true }),
      () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const running = yield* client;
            const headers = yield* headersOf("Conversations.watch");

            return running.Conversations.watch(callOptions(headers)).pipe(
              Stream.map((frame) =>
                frame.kind === "snapshot"
                  ? options.onSnapshot(frame.conversations)
                  : options.onChanged(frame.conversation),
              ),
            );
          }),
        ).pipe(catchReadCause(options, denials)),
    );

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
