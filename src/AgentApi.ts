/* oxlint-disable effecttsgo/unstable-api-usage -- effect/rpc and effect/reactivity are this module's contract: the agent's published surface is an RPC group, and the typed client/atoms are generated from it. effect is pinned exactly, so the adapter moves with it. */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
  Agent as ResolvedAgent,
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
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRpc from "effect/reactivity/AtomRpc";
import * as Ref from "effect/Ref";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientTypes from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { AgentApiConfigError, AgentRequestError, AgentStartError } from "./Errors.ts";
import type { AgentHandle } from "./PiDurable.ts";
import {
  AgentInfoSchema,
  CommandId,
  ConversationFrameSchema,
  ConversationListFrameSchema,
  ConversationRecordSchema,
  CursorSchema,
  EntryPageSchema,
  ModelRefSchema,
  SubmissionDraftBody,
  SubmissionSnapshotSchema,
  TaskGraphSchema,
  ThinkingLevelSchema,
  type AgentInfo,
  type ConversationFrame,
  type ConversationListFrame,
  type SubmissionSnapshot,
} from "./Protocol.ts";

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

const apiError = (error: AgentRequestError | AgentStartError): AgentApiError =>
  AgentApiError.make({ reason: error._tag, message: error.message });

/** Map the seam's typed failures onto the one error the RPC surface declares. */
const mapErrors = <A>(
  effect: Effect.Effect<A, AgentRequestError | AgentStartError>,
): Effect.Effect<A, AgentApiError> => effect.pipe(Effect.mapError(apiError));

/**
 * A handler or `authorize` threw instead of failing. The RPC client must see a
 * typed error, so the defect becomes one; the message keeps the cause because
 * the client cannot read the server's logs.
 */
const apiDefect = (cause: Cause.Cause<unknown>): AgentApiError => {
  const defect = Cause.squash(cause);

  return AgentApiError.make({
    reason: "AgentApiDefect",
    message: `The agent API handler failed unexpectedly. Cause: ${Predicate.isError(defect) ? defect.message : String(defect)}. Fix: retry the call, then check the host's \`onReport\` output if the defect repeats.`,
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
): Effect.Effect<A, AgentApiError> =>
  mapErrors(
    Effect.tryPromise({
      try: call,
      catch: (cause) =>
        AgentRequestError.make({ message: `The agent ${what}. Fix: ${fix}`, cause }),
    }),
  );

const commit = <A>(
  agent: AgentHandle,
  what: string,
  fix: string,
  change: (tx: Tx) => Promise<A>,
): Effect.Effect<A, AgentApiError> =>
  requestOf(what, fix, () => agent.harness.commit(change, BACKGROUND_CONTEXT));

// ------------------------------------------------------------------ surface

const Id = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));

const Accepted = Schema.Struct({
  submissionId: Id,
  conversationId: Id,
});

const ConversationIdPayload = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));

const SubmissionPayload = {
  conversationId: ConversationIdPayload,
  submissionId: ConversationIdPayload,
};

/** Admit one submission. `commandId` becomes the durable `requestId`, so a retry is idempotent. */
const Submit = Rpc.make("Submit", {
  payload: {
    conversationId: ConversationIdPayload,
    draft: SubmissionDraftBody,
    commandId: Schema.optionalKey(CommandId),
  },
  success: Accepted,
  error: AgentApiError,
});

/**
 * Create an ownerless conversation. With `commandId`, the creation is retry
 * safe: the same id returns the conversation the first call created. Without
 * one, each call creates a new conversation.
 */
const CreateConversation = Rpc.make("CreateConversation", {
  payload: { commandId: Schema.optionalKey(CommandId) },
  success: Schema.Struct({ conversationId: Id }),
  error: AgentApiError,
});

/**
 * Fork a conversation at one visible entry. With `commandId`, the fork is
 * retry safe: the same id and target return the fork the first call created.
 * Without one, each call creates a new fork.
 */
const ForkConversation = Rpc.make("ForkConversation", {
  payload: {
    conversationId: ConversationIdPayload,
    entryId: ConversationIdPayload,
    commandId: Schema.optionalKey(CommandId),
  },
  success: Schema.Struct({ conversationId: Id }),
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
  payload: { conversationId: ConversationIdPayload },
  success: AgentInfoSchema,
  error: AgentApiError,
});

/** One conversation's snapshot, then the operations that advance it. */
const WatchConversation = Rpc.make("Conversation.watch", {
  payload: {
    conversationId: ConversationIdPayload,
    from: Schema.optionalKey(ConversationIdPayload),
    min: Schema.optionalKey(Id),
    max: Schema.optionalKey(Id),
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
    conversationId: ConversationIdPayload,
    model: Schema.optionalKey(ModelRefSchema.pipe(Schema.NullOr)),
    thinkingLevel: Schema.optionalKey(ThinkingLevelSchema.pipe(Schema.NullOr)),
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
    conversationId: ConversationIdPayload,
    minEntryId: Schema.optionalKey(ConversationIdPayload),
    maxEntryId: Schema.optionalKey(ConversationIdPayload),
    order: Schema.optionalKey(Schema.Literals(["ascending", "descending"])),
    take: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)))),
    after: Schema.optionalKey(CursorSchema),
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
const FullAgentApi = RpcGroup.make(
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
);

/** Every tag the full agent language publishes. */
export type AgentApiTag = RpcGroup.Rpcs<typeof FullAgentApi>["_tag"];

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

export interface AgentApiSubsetOptions<Expose extends ReadonlyArray<AgentApiTag>> {
  /** The calls to publish. Nothing is exposed unless it is named. */
  readonly expose: Expose;
}

type AgentApiRpc<Expose extends ReadonlyArray<AgentApiTag>> =
  RpcGroup.Rpcs<typeof FullAgentApi> extends infer R
    ? R extends Rpc.Any
      ? Rpc.Tag<R> extends Expose[number]
        ? R
        : never
      : never
    : never;

/** The typed group `AgentApi.subset` returns: only the named calls. */
export type AgentApiSubset<Expose extends ReadonlyArray<AgentApiTag>> = RpcGroup.RpcGroup<
  AgentApiRpc<Expose>
>;

const subsetOf = <const Expose extends ReadonlyArray<AgentApiTag>>(
  group: typeof FullAgentApi,
  options: AgentApiSubsetOptions<Expose>,
): AgentApiSubset<Expose> => {
  const known = new Set(group.requests.keys());
  const unknown = Arr.filter(options.expose, (tag) => !known.has(tag));

  if (unknown.length > 0) {
    throw AgentApiConfigError.make({
      message: `The agent API cannot expose ${Arr.join(
        Arr.map(unknown, (tag) => `"${tag}"`),
        ", ",
      )}. ${unknown.length === 1 ? "It is" : "They are"} not a call in AgentApi, and a subset publishes only calls the group holds. Fix: list tags from ${Arr.join(
        Arr.map(Array.from(group.requests.keys()), (tag) => `"${tag}"`),
        ", ",
      )}.`,
      cause: new Error(`Unknown AgentApi tags: ${Arr.join(unknown, ", ")}`),
    });
  }

  const exposed = new Set(options.expose);

  const selected = Arr.filter(Arr.fromIterable(group.requests.values()), (rpc) =>
    exposed.has(rpc._tag),
  );

  const built: unknown = RpcGroup.make(...selected);

  // SAFETY: every selected RPC was read from `group.requests`, and `Expose` is constrained to its tags; `RpcGroup.make` preserves the RPC types.
  return built as AgentApiSubset<Expose>;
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
 *
 * `AgentApi.subset({ expose })` publishes only the named calls; an unknown tag
 * fails at construction with `AgentApiConfigError` instead of silently
 * narrowing the surface.
 */
export const AgentApi = Object.assign(FullAgentApi, {
  subset: <const Expose extends ReadonlyArray<AgentApiTag>>(
    options: AgentApiSubsetOptions<Expose>,
  ): AgentApiSubset<Expose> => subsetOf(FullAgentApi, options),
});

export type AgentApi = typeof AgentApi;

/** The subset helper without the `AgentApi.` prefix, for callers that already import it. */
export const agentApi = <const Expose extends ReadonlyArray<AgentApiTag>>(
  options: AgentApiSubsetOptions<Expose>,
): AgentApiSubset<Expose> => subsetOf(FullAgentApi, options);

export type AgentRpcs = RpcGroup.Rpcs<typeof AgentApi>;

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

interface ConversationWindowPayload {
  readonly conversationId: number;
  readonly from?: number;
  readonly min?: number;
  readonly max?: number;
}

interface AgentConversationWindow {
  from?: EntryId;
  min: number;
  max: number;
}

interface ConversationWindowOf {
  readonly conversationId: ConversationId;
  readonly window: AgentConversationWindow;
}

const windowOf = (payload: ConversationWindowPayload): ConversationWindowOf => {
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
  payload: ConversationWindowPayload,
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

interface EntryListPayload {
  readonly conversationId: number;
  readonly minEntryId?: number;
  readonly maxEntryId?: number;
  readonly order?: "ascending" | "descending";
  readonly take?: number;
  readonly after?: Cursor;
}

interface EntryQueryFields {
  minEntryId?: EntryId;
  maxEntryId?: EntryId;
  order?: "ascending" | "descending";
}

const entryQueryOf = (payload: EntryListPayload): EntryQueryFields => {
  const query: EntryQueryFields = {};

  if (payload.minEntryId !== undefined) query.minEntryId = entryIdOf(payload.minEntryId);

  if (payload.maxEntryId !== undefined) query.maxEntryId = entryIdOf(payload.maxEntryId);

  if (payload.order !== undefined) query.order = payload.order;

  return query;
};

interface ForkCommandPayload {
  readonly conversationId: number;
  readonly entryId: number;
  readonly commandId?: string;
}

interface CreateConversationInput {
  readonly commandId?: string;
}

interface SubmissionInput {
  readonly conversationId: number;
  readonly submissionId: number;
}

interface ConfigureConversationInput {
  readonly conversationId: number;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- `null` clears a stored field and an absent key leaves it unchanged; `Option` cannot carry that three-way wire contract.
  readonly model?: ModelRef | null;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- `null` clears a stored field and an absent key leaves it unchanged; `Option` cannot carry that three-way wire contract.
  readonly thinkingLevel?: ModelThinkingLevel | null;
}

interface AgentInfoFields {
  model?: ModelRef;
  thinkingLevel: ModelThinkingLevel;
  tools: readonly string[];
}

interface SubmissionSnapshotFields {
  id: number;
  conversationId: number;
  type: SubmissionSnapshot["type"];
  status: SubmissionSnapshot["status"];
  entry?: number;
  answer?: number;
  reason?: string;
  detail?: Exclude<SubmissionSnapshot["detail"], undefined>;
}

interface AgentChangeFields {
  // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors pi-durable's `AgentChange`, where `null` clears and an absent key leaves the stored value.
  model?: ModelRef | null;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- mirrors pi-durable's `AgentChange`, where `null` clears and an absent key leaves the stored value.
  thinkingLevel?: ModelThinkingLevel | null;
}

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
  input: CreateConversationInput,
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
  payload: ForkCommandPayload,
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
  payload: ForkCommandPayload,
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

const submissionSnapshot = (record: SubmissionRecord): SubmissionSnapshot => {
  const snapshot: SubmissionSnapshotFields = {
    id: record.id,
    conversationId: record.conversationId,
    type: record.type,
    status: record.status,
  };

  if (record.entry !== undefined) snapshot.entry = record.entry;

  if (record.answer !== undefined) snapshot.answer = record.answer;

  if (record.reason !== undefined) snapshot.reason = record.reason;

  if (record.detail !== undefined) snapshot.detail = record.detail;

  return snapshot;
};

const submissionRecordOf = (
  agent: AgentHandle,
  input: SubmissionInput,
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
  input: SubmissionInput,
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
  input: SubmissionInput,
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

// ------------------------------------------------------------------- agent

const agentInfoOf = (resolved: ResolvedAgent): AgentInfo => {
  const info: AgentInfoFields = {
    thinkingLevel: resolved.thinkingLevel,
    tools: Arr.map(resolved.tools, (tool) => tool.name),
  };

  if (resolved.model !== undefined) info.model = resolved.model;

  return info;
};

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
  input: ConfigureConversationInput,
): Effect.Effect<AgentInfo, AgentApiError> =>
  Effect.gen(function* () {
    const conversation = yield* mapErrors(
      agent.conversation(conversationIdOf(input.conversationId)),
    );

    const change: AgentChangeFields = {};

    if (input.model !== undefined) change.model = input.model;

    if (input.thinkingLevel !== undefined) change.thinkingLevel = input.thinkingLevel;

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

/**
 * What `authorize` sees: the RPC tag being called and the request's own
 * headers. It validates only, so it cannot rewrite the payload.
 */
export interface AgentApiRequest {
  readonly tag: string;
  readonly headers: Headers.Headers;
}

export interface AgentApiOptions {
  /** The route `agentApiHandler` mounts. `agentApiLayer` registers no route and ignores it. */
  readonly path?: HttpRouter.PathInput;
  /** The published group. Default: the full `AgentApi`; pass `AgentApi.subset({ expose })` to narrow it. */
  readonly group?: RpcGroup.Any;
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
  /**
   * Runs before every handler, including every stream before it opens. Refuse a
   * call with `AgentApiError`; the handler never runs.
   *
   * The caller's actor lives in the request's headers and is verified here.
   * AgentApi does not persist an actor into conversation configuration because
   * pi-durable's `SubmissionDraft` has no actor field: an inferred actor would
   * be a durable record the Harness never agreed to. An app that needs durable
   * attribution writes its own entry or document in its own layer, keyed by the
   * `commandId` it sent.
   */
  readonly authorize?: (request: AgentApiRequest) => Effect.Effect<void, AgentApiError>;
}

const handlers = (
  agent: AgentHandle,
  options: Pick<AgentApiOptions, "authorize">,
): RpcGroup.HandlersFrom<AgentRpcs> => {
  const authorize = (tag: string, headers: Headers.Headers): Effect.Effect<void, AgentApiError> =>
    options.authorize === undefined ? Effect.void : options.authorize({ tag, headers });

  const serve = <A>(
    tag: string,
    headers: Headers.Headers,
    run: Effect.Effect<A, AgentApiError>,
  ): Effect.Effect<A, AgentApiError> => guard(Effect.andThen(authorize(tag, headers), run));

  const serveStream = <A>(
    tag: string,
    headers: Headers.Headers,
    stream: Stream.Stream<A, AgentApiError>,
  ): Stream.Stream<A, AgentApiError> =>
    Stream.unwrap(
      authorize(tag, headers).pipe(
        guard,
        Effect.map(() => guardStream(stream)),
      ),
    );

  return {
    Submit: (payload, { headers }) =>
      serve(
        "Submit",
        headers,
        mapErrors(
          agent
            .submitTo(
              conversationIdOf(payload.conversationId),
              payload.commandId === undefined
                ? payload.draft
                : { ...payload.draft, requestId: payload.commandId },
            )
            .pipe(
              Effect.map((submission) => ({
                submissionId: submission.id,
                conversationId: payload.conversationId,
              })),
            ),
        ),
      ),
    CreateConversation: (payload, { headers }) =>
      serve("CreateConversation", headers, createConversationOf(agent, payload)),
    ForkConversation: (payload, { headers }) =>
      serve("ForkConversation", headers, forkConversationOf(agent, payload)),
    "Submission.status": (payload, { headers }) =>
      serve("Submission.status", headers, submissionStatus(agent, payload)),
    "Submission.wait": (payload, { headers }) =>
      serve("Submission.wait", headers, submissionWait(agent, payload)),
    "Agent.get": (payload, { headers }) =>
      serve("Agent.get", headers, readAgent(agent, payload.conversationId)),
    "Conversation.watch": (payload, { headers }) =>
      serveStream("Conversation.watch", headers, frameStream(agent, payload)),
    "Conversation.configure": (payload, { headers }) =>
      serve("Conversation.configure", headers, configureConversationOf(agent, payload)),
    "Activity.watch": (_payload, { headers }) =>
      serveStream("Activity.watch", headers, activityStream(agent)),
    "Entries.list": (payload, { headers }) =>
      serve(
        "Entries.list",
        headers,
        mapErrors(
          agent.entriesPage(
            conversationIdOf(payload.conversationId),
            entryQueryOf(payload),
            takeOf(Option.fromNullishOr(payload.take)),
            payload.after,
          ),
        ),
      ),
    "Conversations.list": (_payload, { headers }) =>
      serve("Conversations.list", headers, mapErrors(agent.conversations)),
    "Conversations.watch": (_payload, { headers }) =>
      serveStream("Conversations.watch", headers, conversationListStream(agent)),
  };
};

/** The RPC handlers of `AgentApi` for one open agent. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the layer binds one open agent, which is not a pipe input; alchemy's own resource layers take (name, options) the same way.
export const agentApiLayer = (
  agent: AgentHandle,
  options: AgentApiOptions = {},
): Layer.Layer<Rpc.ToHandler<AgentRpcs>> => {
  const implemented: RpcGroup.HandlersFrom<AgentRpcs> = handlers(agent, options);

  // SAFETY: every handler closes over `agent`; the layer needs no request-scoped service.
  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- `toLayer` widens a mapped handler record's services to `any`; every handler is captured from `agent` and needs no request-scoped service, so the layer is service-free.
  return AgentApi.toLayer(implemented) as Layer.Layer<Rpc.ToHandler<AgentRpcs>>;
};

/**
 * Serve `AgentApi` over HTTP (NDJSON), for a Worker, a Durable Object, or an
 * Effect server. The handler is self-contained: provide it with nothing else.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the handler binds one open agent, which is not a pipe input; alchemy's own resource calls take (name, options) the same way.
export const agentApiHandler = (agent: AgentHandle, options: AgentApiOptions = {}) => {
  const chosenGroup: unknown = options.group ?? AgentApi;

  // SAFETY: the fallback is the full group, and a caller's subset is built from the same RPC definitions; the server only dispatches the tags the chosen group holds.
  const group = chosenGroup as RpcGroup.RpcGroup<AgentRpcs>;

  // SAFETY: `toWebHandler` needs the router, which it provides; the server layer itself produces no service the caller reads.
  const server = RpcServer.layerHttp({
    group,
    path: options.path ?? "/api/agent",
    protocol: "http",
  }).pipe(
    Layer.provide(agentApiLayer(agent, options)),
    Layer.provide(RpcSerialization.layerNdjson),
  ) as Layer.Layer<never, never, HttpRouter.HttpRouter>;

  const tracing = options.tracing;

  // Merging exposes the tracer in the built handler context, which is the
  // environment every RPC handler runs under; providing it to `server` would
  // instead ask the server layer to require it just to produce nothing.
  const layer = tracing === undefined ? server : Layer.merge(server, tracing);

  return HttpRouter.toWebHandler(layer, { disableLogger: true });
};

// ------------------------------------------------------------------ client

export interface AgentClientOptions {
  /** The HTTP client the RPC protocol uses. Default: the global `fetch`. */
  readonly httpClient?: Layer.Layer<HttpClient.HttpClient>;
}

/** The RPC protocol of `AgentApi`: NDJSON over HTTP, so stream RPCs stay open. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the URL is the resource the protocol names, as `protocolHttp(url)` in alchemy's domain; a pipeable form would have no self to pipe.
export const agentProtocol = (
  url: string,
  options: AgentClientOptions = {},
): Layer.Layer<RpcClient.Protocol, never, never> =>
  RpcClient.layerProtocolHttp({ url }).pipe(
    Layer.provide(RpcSerialization.layerNdjson),
    Layer.provide(options.httpClient ?? FetchHttpClient.layer),
  );

/**
 * Serve `AgentApi` in the caller's process over the same encoded protocol the
 * HTTP transport uses. No socket is opened: the client's writes go straight to
 * the server's protocol, and the handlers close over `agent`.
 */
const makeProtocolInProcess = (
  agent: AgentHandle,
  options: AgentApiOptions = {},
): Layer.Layer<RpcClient.Protocol, never, never> =>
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

      yield* RpcServer.make(AgentApi).pipe(
        Effect.provide([Layer.succeed(RpcServer.Protocol, server), agentApiLayer(agent, options)]),
        Effect.forkScoped,
      );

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

export interface Accepted {
  readonly submissionId: number;
  readonly conversationId: number;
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

/** One call's transport error, as the RPC client reports it. */
export type AgentClientFailure = AgentApiError | RpcClientError.RpcClientError;

/** The shaped client: commands, then reads grouped by the thing they read. */
export interface AgentClient {
  readonly Submit: (
    payload: SubmitPayload,
    options?: AgentCallOptions,
  ) => Effect.Effect<Accepted, AgentClientFailure>;
  readonly CreateConversation: (
    payload?: CreateConversationPayload,
    options?: AgentCallOptions,
  ) => Effect.Effect<{ readonly conversationId: number }, AgentClientFailure>;
  readonly ForkConversation: (
    payload: ForkConversationPayload,
    options?: AgentCallOptions,
  ) => Effect.Effect<{ readonly conversationId: number }, AgentClientFailure>;
  readonly Submission: {
    readonly status: (
      payload: SubmissionPayload,
      options?: AgentCallOptions,
    ) => Effect.Effect<SubmissionSnapshot, AgentClientFailure>;
    readonly wait: (
      payload: SubmissionPayload,
      options?: AgentCallOptions,
    ) => Effect.Effect<SubmissionSnapshot, AgentClientFailure>;
  };
  readonly Agent: {
    readonly get: (
      payload: GetAgentPayload,
      options?: AgentCallOptions,
    ) => Effect.Effect<AgentInfo, AgentClientFailure>;
  };
  readonly Conversation: {
    readonly watch: (
      payload: ConversationWatchPayload,
      options?: AgentCallOptions,
    ) => Stream.Stream<ConversationFrame, AgentClientFailure>;
    readonly configure: (
      payload: ConfigureConversationPayload,
      options?: AgentCallOptions,
    ) => Effect.Effect<AgentInfo, AgentClientFailure>;
  };
  readonly Activity: {
    readonly watch: (options?: AgentCallOptions) => Stream.Stream<TaskGraph, AgentClientFailure>;
  };
  readonly Entries: {
    readonly list: (
      payload: EntriesPayload,
      options?: AgentCallOptions,
    ) => Effect.Effect<Page<EntryRecord, Cursor>, AgentClientFailure>;
  };
  readonly Conversations: {
    readonly list: (
      options?: AgentCallOptions,
    ) => Effect.Effect<ReadonlyArray<ConversationRecord>, AgentClientFailure>;
    readonly watch: (
      options?: AgentCallOptions,
    ) => Stream.Stream<ConversationListFrame, AgentClientFailure>;
  };
}

type Flat = RpcClientTypes.RpcClient.Flat<AgentRpcs, RpcClientError.RpcClientError>;

const nested = (flat: Flat): AgentClient => ({
  Submit: (payload, options) => flat("Submit", payload, options),
  CreateConversation: (payload = {}, options) => flat("CreateConversation", payload, options),
  ForkConversation: (payload, options) => flat("ForkConversation", payload, options),
  Submission: {
    status: (payload, options) => flat("Submission.status", payload, options),
    wait: (payload, options) => flat("Submission.wait", payload, options),
  },
  Agent: {
    get: (payload, options) => flat("Agent.get", payload, options),
  },
  Conversation: {
    watch: (payload, options) => flat("Conversation.watch", payload, options),
    configure: (payload, options) => flat("Conversation.configure", payload, options),
  },
  Activity: {
    watch: (options) => flat("Activity.watch", undefined, options),
  },
  Entries: {
    list: (payload, options) => flat("Entries.list", payload, options),
  },
  Conversations: {
    list: (options) => flat("Conversations.list", undefined, options),
    watch: (options) => flat("Conversations.watch", undefined, options),
  },
});

/**
 * A typed client for one `AgentApi` URL. It needs a `Scope`, because the RPC
 * client holds one for the life of its transport:
 *
 * ```typescript
 * yield* Effect.scoped(
 *   Effect.gen(function* () {
 *     const client = yield* agentClient("https://app.example/api/agent");
 *     const frame = yield* client.Conversation.watch({ conversationId }).pipe(
 *       Stream.take(1),
 *       Stream.runHead,
 *     );
 *
 *     // The first frame is the snapshot; later frames are Chord ops.
 *     return Option.isSome(frame) && frame.value.kind === "snapshot"
 *       ? frame.value.view
 *       : undefined;
 *   }),
 * );
 * ```
 */
/** The flat `(tag, payload)` client `Registry.fromRpcGroup` and a hand-written bridge consume. */
export type AgentRpcClient = Flat;

/**
 * The shaped `AgentClient` over any flat client. Every transport in this package
 * returns this shape (`agentClient`, `agentClientInProcess`,
 * `agentWebSocketClient`), so a caller swaps transports without rewriting its
 * call sites.
 */
export const nestAgentClient = (flat: AgentRpcClient): AgentClient => nested(flat);

/**
 * The flat HTTP client for `AgentApi`. `agentClient` is this shape nested by
 * resource; a `Registry.fromRpcGroup` bridge wants the flat form.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the URL names the Api to connect to; a pipeable form would have no self to pipe.
export const agentRpcClient = (
  url: string,
  options: AgentClientOptions = {},
): Effect.Effect<AgentRpcClient, never, Scope.Scope> =>
  RpcClient.make(AgentApi, { flatten: true }).pipe(Effect.provide(agentProtocol(url, options)));

/**
 * The flat client served in the caller's process. Use this to give another
 * in-process agent, MCP server, or CLI the agent's published language without
 * an HTTP round trip.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the agent is the resource the client connects to; a pipeable form would make it the `this`, not a value.
export const agentRpcClientInProcess = (
  agent: AgentHandle,
  options: AgentApiOptions = {},
): Effect.Effect<AgentRpcClient, never, Scope.Scope> =>
  Effect.flatMap(Layer.build(makeProtocolInProcess(agent, options)), (context) =>
    RpcClient.make(AgentApi, { flatten: true }).pipe(Effect.provide(context)),
  );

/**
 * A typed client for one `AgentApi` URL. It needs a `Scope`, because the RPC
 * client holds one for the life of its transport:
 *
 * ```typescript
 * yield* Effect.scoped(
 *   Effect.gen(function* () {
 *     const client = yield* agentClient("https://app.example/api/agent");
 *     const frame = yield* client.Conversation.watch({ conversationId }).pipe(
 *       Stream.take(1),
 *       Stream.runHead,
 *     );
 *
 *     // The first frame is the snapshot; later frames are Chord ops.
 *     return Option.isSome(frame) && frame.value.kind === "snapshot"
 *       ? frame.value.view
 *       : undefined;
 *   }),
 * );
 * ```
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the URL names the Api to connect to, as `clientWebSocket(url)` in alchemy's domain; a pipeable form would have no self to pipe.
export const agentClient = (
  url: string,
  options: AgentClientOptions = {},
): Effect.Effect<AgentClient, never, Scope.Scope> =>
  agentRpcClient(url, options).pipe(Effect.map(nested));

/** The typed in-process client: the same calls, no HTTP server or socket. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the agent is the resource the client connects to; a pipeable form would make it the `this`, not a value.
export const agentClientInProcess = (
  agent: AgentHandle,
  options: AgentApiOptions = {},
): Effect.Effect<AgentClient, never, Scope.Scope> =>
  agentRpcClientInProcess(agent, options).pipe(Effect.map(nested));

/**
 * The `AgentClient` service for long-lived processes: the layer owns the
 * transport's scope, and every consumer shares one client.
 */
export class AgentClientService extends Context.Service<AgentClientService, AgentClient>()(
  "@potion.run/pi-alchemy/AgentApi/AgentClientService",
) {}

/** Provide `AgentClientService` over an in-process agent. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the agent is the resource the service connects to; a pipeable form would make it the `this`, not a value.
export const agentClientInProcessLayer = (
  agent: AgentHandle,
  options: AgentApiOptions = {},
): Layer.Layer<AgentClientService> =>
  // oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- the layer needs the agent it serves, so this service has no static, agent-free layer.
  Layer.effect(AgentClientService, agentClientInProcess(agent, options));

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
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the client is the resource the helper streams through, as `agentClient(url)` takes the URL; a pipeable form would make the client the `this`, not a value.
export const resumableConversation = (
  client: AgentClient,
  payload: ConversationWatchPayload,
  options: ResumableConversationOptions = {},
): Stream.Stream<ConversationFrame, AgentClientFailure> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const cursor = yield* Ref.make(payload.from);

      const attempt = Stream.unwrap(
        Effect.gen(function* () {
          const from = yield* Ref.get(cursor);

          return client.Conversation.watch(
            from === undefined ? payload : { ...payload, from },
            options.call,
          );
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
        Stream.retry(options.retry ?? RESUME_RETRY),
      );
    }),
  );

export interface AgentAtoms extends AtomRpc.AtomRpcClient<AgentAtoms, string, AgentRpcs> {}

export interface AgentAtomsOptions extends AgentClientOptions {
  /**
   * The atom runtime factory (`Atom.RuntimeFactory`), when the app needs
   * services or tracing in every atom. Build one with `Atom.context()`, then
   * `addGlobalLayer(OtlpTracer.layer(...))`. Default: the atom registry's own
   * runtime.
   */
  readonly runtime?: Atom.RuntimeFactory;
}

/**
 * The same typed surface as `effect/reactivity` atoms, for a React app. Use it
 * once per origin at module scope:
 *
 * ```typescript
 * const Agent = makeAgentAtoms("/api/agent");
 * const submit = Agent.mutation("Submit");
 * const frames = Agent.query("Conversation.watch", { conversationId });
 *
 * // A stream query is a pull atom, not a live view: `useAtom` returns
 * // `[AsyncResult<PullResult<ConversationFrame>>, pull]`, and each `pull()`
 * // requests the next chunk.
 * submit({ payload: { conversationId, commandId: crypto.randomUUID(), draft } });
 * ```
 *
 * `items` accumulates every frame since the first snapshot. Fold `snapshot`
 * then `ops` with Chord's `applyImmutable`. A mutation is written with its
 * `{ payload }` envelope; `commandId` becomes the durable `requestId`.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the URL names the Api the atom runtime connects to; a pipeable form would have no self to pipe.
export const makeAgentAtoms = (url: string, options: AgentAtomsOptions = {}) => {
  const make = AtomRpc.Service<AgentAtoms>();
  const protocol = agentProtocol(url, options);
  const runtime = options.runtime;

  return runtime === undefined
    ? make<`AgentClient:${string}`, AgentRpcs, never, RpcClient.Protocol>(`AgentClient:${url}`, {
        group: AgentApi,
        protocol,
      })
    : make<`AgentClient:${string}`, AgentRpcs, never, RpcClient.Protocol>(`AgentClient:${url}`, {
        group: AgentApi,
        protocol,
        runtime,
      });
};
