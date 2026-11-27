import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createRegistry,
  type AgentChange,
  type Conversation,
  type ConversationCreateOptions,
  type ConversationId,
  type ConversationRecord,
  type ConversationWatch,
  type ConversationWindow,
  type Cursor,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
  type Harness,
  type HarnessOptions,
  type Page,
  type SettledSubmissionRecord,
  type Submission,
  type SubmissionDraft,
  type TaskGraphWatch,
  type UserInput,
  type Wake,
} from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { AgentDefinition } from "./Agent.ts";
import { AgentHost, type AgentConfig, type AgentDefinitionRef } from "./AgentHost.ts";
import { type AgentHostConflict, type AgentStartError, AgentRequestError } from "./Errors.ts";

/** What `PiDurable` accepts: model access plus the Harness settings a host cannot supply. */
export interface PiDurableOptions {
  readonly models: HarnessOptions["models"];
  /** Installed extensions, tools, and tasks. Default: an empty registry. */
  readonly registry?: HarnessOptions["registry"];
  readonly settings?: HarnessOptions["settings"];
  readonly env?: HarnessOptions["env"];
  /** Runs in every commit that creates or forks a conversation. */
  readonly conversationCreated?: HarnessOptions["conversationCreated"];
  /**
   * The agent change a new conversation starts with, such as its model.
   * Applied by `harness.root`, `createConversation`, and `forkConversation`,
   * so a definition does not need a `conversationCreated` hook to set it.
   */
  readonly agent?: AgentChange;
  /** Receives failures that do not fail the calling operation. */
  readonly onReport?: HarnessOptions["onReport"];
  /**
   * Host-owned admission and tool telemetry. Supply an adapter whose
   * `propagation` reads the caller's span to join the agent's durable run to
   * the request that submitted it.
   */
  readonly telemetry?: HarnessOptions["telemetry"];
}

/** A durable agent, wired to the conversation its host opened. */
export interface AgentHandle {
  /** The conversation this handle drives; stable for the host's lifetime. */
  readonly conversationId: ConversationId;
  /** Escape hatch for calls this handle does not wrap (forks, tasks, signals). */
  readonly harness: Harness;
  /** Durably admit user input, a passive entry write, or a continue. */
  submit(draft: SubmissionDraft): Effect.Effect<Submission, AgentRequestError>;
  /**
   * Submit to another conversation in the same Harness, arming the host first
   * exactly as `submit` does for the host's root conversation.
   */
  submitTo(
    conversationId: ConversationId,
    draft: SubmissionDraft,
  ): Effect.Effect<Submission, AgentRequestError>;
  /** Hand the current wake to the platform before a call that can start work. */
  readonly arm: Effect.Effect<void, AgentRequestError>;
  /** Wait until the submission is answered (`done`) or failed (`unanswered`). */
  wait(submission: Submission): Effect.Effect<SettledSubmissionRecord, AgentRequestError>;
  /** Submit user input, wait for it, and return the entry the agent answered with. */
  ask(content: UserInput): Effect.Effect<EntryRecord, AgentRequestError>;
  /** The same against another conversation in this Harness. */
  askTo(
    conversationId: ConversationId,
    content: UserInput,
  ): Effect.Effect<EntryRecord, AgentRequestError>;
  /** The newest committed entries of the active transcript, newest first. */
  entries(limit?: number): Effect.Effect<ReadonlyArray<EntryRecord>, AgentRequestError>;
  /** One page of a conversation's fork-aware history, for transcript paging. */
  entriesPage(
    conversationId: ConversationId,
    query: Omit<EntryQuery, "conversationId">,
    limit: number,
    cursor?: Cursor,
  ): Effect.Effect<Page<EntryRecord, Cursor>, AgentRequestError>;
  /** Every conversation in this host's Harness, oldest first. */
  conversations: Effect.Effect<ReadonlyArray<ConversationRecord>, AgentRequestError>;
  /** The conversation's handle, or a typed failure when the id is not in this Harness. */
  conversation(conversationId: ConversationId): Effect.Effect<Conversation, AgentRequestError>;
  /** Create an ownerless conversation and return its handle. */
  createConversation: Effect.Effect<Conversation, AgentRequestError>;
  /** Fork a conversation at one visible entry and return the new handle. */
  forkConversation(
    conversationId: ConversationId,
    at: EntryId,
  ): Effect.Effect<Conversation, AgentRequestError>;
  /** The conversation's structural view: a snapshot, then each committed change. */
  watchConversation(
    conversationId: ConversationId,
    window?: ConversationWindow,
  ): Effect.Effect<ConversationWatch, AgentRequestError>;
  /** The live task graph of this Harness. */
  watchActivity: Effect.Effect<TaskGraphWatch, AgentRequestError>;
  /** Whether this agent needs a running process now, and the earliest sleep when it does not. */
  readonly wake: Effect.Effect<Wake, AgentRequestError>;
  /** Enable task scheduling: continue work a previous process left unfinished. */
  readonly resume: Effect.Effect<void, AgentRequestError>;
  /** Close the Harness. The platform also closes it when its scope ends. */
  readonly close: Effect.Effect<void, AgentRequestError>;
}

/** Wrap a Promise-returning Harness call as the typed failure the agent surface reports. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the failure's description, its fix, and the promise are the whole input; a pipeable form would make one of them the `this`.
export const agentRequestOf = <A>(
  what: string,
  fix: string,
  call: () => Promise<A>,
): Effect.Effect<A, AgentRequestError> =>
  Effect.tryPromise({
    try: call,
    catch: (cause) =>
      AgentRequestError.make({
        message: `The agent ${what}. Fix: ${fix}`,
        cause,
      }),
  });

const attempt = <A>(what: string, fix: string, call: () => A) =>
  Effect.try({
    try: call,
    catch: (cause) =>
      AgentRequestError.make({
        message: `The agent ${what}. Fix: ${fix}`,
        cause,
      }),
  });

/** Options, an already-normalized config, or a named definition. */
export type PiDurableInput =
  | (PiDurableOptions & { readonly definition?: AgentDefinitionRef })
  | AgentDefinition;

const isDefinition = (input: PiDurableInput): input is AgentDefinition =>
  "kind" in input && input.kind === "AgentDefinition";

/** Normalize any accepted input, preserving the definition identity a host compares. */
export const toAgentConfig = (input: PiDurableInput): AgentConfig => {
  if (isDefinition(input)) return input.config;

  const options = input;

  const base: AgentConfig = {
    models: options.models,
    registry: options.registry ?? createRegistry(),
  };

  const withDefinition =
    options.definition === undefined ? base : { ...base, definition: options.definition };

  const withSettings =
    options.settings === undefined
      ? withDefinition
      : { ...withDefinition, settings: options.settings };

  const withEnv = options.env === undefined ? withSettings : { ...withSettings, env: options.env };

  const withCreated =
    options.conversationCreated === undefined
      ? withEnv
      : { ...withEnv, conversationCreated: options.conversationCreated };

  const withAgent =
    options.agent === undefined ? withCreated : { ...withCreated, agent: options.agent };

  const withReport =
    options.onReport === undefined ? withAgent : { ...withAgent, onReport: options.onReport };

  return options.telemetry === undefined
    ? withReport
    : { ...withReport, telemetry: options.telemetry };
};

/**
 * Open the durable agent this host owns.
 *
 * Requires the platform layer: `MemoryHost()` opens it in this process, and
 * the Cloudflare and Rivet layers open it on the object that owns the
 * conversation. The Harness lives for the layer's lifetime, so a submit and
 * the entries read after it see one conversation.
 *
 * @layer
 * @requires @potion.run/pi-alchemy/AgentHost
 */
export const PiDurable = (
  input: PiDurableInput,
): Effect.Effect<AgentHandle, AgentStartError | AgentHostConflict, AgentHost> =>
  Effect.gen(function* () {
    const host = yield* AgentHost;
    const config = toAgentConfig(input);
    const { harness, conversation } = yield* host.acquire(config);

    const creationOptions: ConversationCreateOptions =
      config.agent === undefined
        ? { ownership: { kind: "ownerless" } }
        : { ownership: { kind: "ownerless" }, agent: config.agent };

    const missingConversation = (conversationId: ConversationId) =>
      AgentRequestError.make({
        message: `The agent has no conversation ${conversationId}. The id belongs to another Harness, or the conversation was never created. Fix: create it with \`agent.createConversation\`, or use one of the ids from \`agent.conversations\`.`,
        cause: new Error(`Conversation ${conversationId} does not exist`),
      });

    const requireConversation = (
      conversationId: ConversationId,
    ): Effect.Effect<Conversation, AgentRequestError> =>
      Effect.gen(function* () {
        const target = yield* Effect.map(
          agentRequestOf(
            "could not read the conversation",
            "check that the id belongs to this Harness and that its host scope is still open",
            () => harness.conversation(conversationId, BACKGROUND_CONTEXT),
          ),
          Option.fromNullishOr,
        );

        return Option.isNone(target) ? yield* missingConversation(conversationId) : target.value;
      });

    const scanConversations = (
      cursor: Option.Option<Cursor>,
      found: ReadonlyArray<ConversationRecord>,
    ): Effect.Effect<ReadonlyArray<ConversationRecord>, AgentRequestError> =>
      Effect.gen(function* () {
        const page = yield* agentRequestOf(
          "could not list its conversations",
          "check that the Harness is still open; a Host whose scope closed rejects every read",
          () =>
            harness.commit(
              (tx) => tx.scanConversations({}, 100, Option.getOrUndefined(cursor)),
              BACKGROUND_CONTEXT,
            ),
        );

        const all = [...found, ...page.items];

        const next = Option.fromNullishOr(page.next);

        return Option.isNone(next) ? all : yield* scanConversations(next, all);
      });

    const submitTo = (
      conversationId: ConversationId,
      draft: SubmissionDraft,
    ): Effect.Effect<Submission, AgentRequestError> =>
      Effect.gen(function* () {
        yield* host.arm;

        return yield* agentRequestOf(
          "could not accept the submission",
          "check that the conversation exists, is idle (`waitForIdle`), and belongs to this Harness; a missing, busy, or read-only conversation rejects new input",
          () =>
            harness.conversation(conversationId, BACKGROUND_CONTEXT).then((target) => {
              if (target === undefined) {
                throw new Error(`Conversation ${conversationId} does not exist`);
              }

              return target.submit(draft, BACKGROUND_CONTEXT);
            }),
        );
      });

    const wait = (submission: Submission) =>
      agentRequestOf(
        "could not wait for the submission",
        "check that the Harness is still open; reacquire the submission with `harness.submission(id)` after a reopen",
        () => submission.wait(BACKGROUND_CONTEXT),
      );

    const unanswered = (settled: SettledSubmissionRecord) =>
      AgentRequestError.make({
        message: `The agent's turn ended without an answer (reason: ${settled.reason}). The submission committed no answer entry to return. Fix: retry with \`agent.ask(...)\`, or read the committed transcript with \`Entries.list\` to see what the run reported.`,
        cause: new Error(`Submission ${settled.id} settled unanswered: ${settled.reason}`),
      });

    const notAnAnswer = (settled: SettledSubmissionRecord) =>
      AgentRequestError.make({
        message: `The agent settled its submission ${settled.id} as a \`${settled.type}\` record, not an input answer. Only a \`done\` input has an answer entry. Fix: read the committed transcript with \`Entries.list\`, or submit input with \`agent.ask(...)\`.`,
        cause: new Error(`Submission ${settled.id} settled as ${settled.type}`),
      });

    const readAnswer = (
      conversationId: ConversationId,
      answerId: EntryId,
    ): Effect.Effect<EntryRecord, AgentRequestError> =>
      Effect.gen(function* () {
        yield* requireConversation(conversationId);

        const entry = yield* agentRequestOf(
          "could not read the entry its answer committed",
          "read the conversation's committed transcript with `agent.entriesPage(...)`; a Harness whose scope closed needs a reopen",
          () => harness.commit((tx) => tx.entry(answerId), BACKGROUND_CONTEXT),
        );

        if (entry !== undefined) return entry;

        return yield* AgentRequestError.make({
          message: `The agent answered with entry ${answerId}, but that entry is not visible from conversation ${conversationId}. The transcript may have been compacted, or the id belongs to another conversation. Fix: read the conversation with \`agent.entriesPage(...)\` or \`Entries.list\`.`,
          cause: new Error(
            `Answer entry ${answerId} is not visible from conversation ${conversationId}`,
          ),
        });
      });

    const askTo = (
      conversationId: ConversationId,
      content: UserInput,
    ): Effect.Effect<EntryRecord, AgentRequestError> =>
      Effect.gen(function* () {
        const submission = yield* submitTo(conversationId, { type: "input", content });
        const settled = yield* wait(submission);

        if (settled.status === "unanswered") return yield* unanswered(settled);

        if (settled.type !== "input") return yield* notAnAnswer(settled);

        return yield* readAnswer(conversationId, settled.answer);
      });

    return {
      conversationId: conversation.id,
      harness,
      submit: (draft) => submitTo(conversation.id, draft),
      submitTo,
      arm: host.arm,
      wait,
      ask: (content) => askTo(conversation.id, content),
      askTo,
      entries: (limit = 50) =>
        agentRequestOf(
          "could not read the transcript",
          "check that the Harness is still open; a Host whose scope closed rejects every read",
          () =>
            conversation
              .entries({}, limit, undefined, BACKGROUND_CONTEXT)
              .then((page) => page.items),
        ),
      entriesPage: (conversationId, query, limit, cursor) =>
        Effect.gen(function* () {
          const target = yield* requireConversation(conversationId);

          return yield* agentRequestOf(
            "could not read the conversation's entries",
            "check that the conversation exists in this Harness and that the limit is at least 1",
            () => target.entries(query, limit, cursor, BACKGROUND_CONTEXT),
          );
        }),
      conversations: scanConversations(Option.none(), []),
      conversation: requireConversation,
      createConversation: agentRequestOf(
        "could not create a conversation",
        "check that the Harness is still open and writable; a read-only or closed Harness rejects new conversations",
        () => harness.createConversation(creationOptions, BACKGROUND_CONTEXT),
      ),
      forkConversation: (conversationId, at) =>
        Effect.gen(function* () {
          const target = yield* requireConversation(conversationId);

          return yield* agentRequestOf(
            "could not fork the conversation",
            "fork at an entry id the conversation can see; `agent.entriesPage` lists them oldest first",
            () => target.fork(at, creationOptions, BACKGROUND_CONTEXT),
          );
        }),
      watchConversation: (conversationId, window) =>
        Effect.gen(function* () {
          const target = yield* requireConversation(conversationId);

          return yield* agentRequestOf(
            "could not watch the conversation",
            "check that the Harness is still open; a Host whose scope closed cannot keep a watch alive",
            () => target.watch(BACKGROUND_CONTEXT, window),
          );
        }),
      watchActivity: agentRequestOf(
        "could not watch the task graph",
        "check that the Harness is still open; a Host whose scope closed cannot keep a watch alive",
        () => harness.watchTaskGraph(BACKGROUND_CONTEXT),
      ),
      wake: attempt(
        "could not read its wake state",
        "reopen the agent with a host whose scope is still open; `harness.wake()` throws after the Harness closes",
        () => harness.wake(),
      ),
      resume: Effect.gen(function* () {
        yield* host.arm;

        return yield* attempt(
          "could not resume its Harness",
          "reopen the agent with a host whose scope is still open; `harness.resume()` throws after the Harness closes",
          () => harness.resume(),
        );
      }),
      close: agentRequestOf(
        "could not close its Harness",
        "close the platform layer's scope instead, so its finalizer owns the close",
        () => harness.close(BACKGROUND_CONTEXT),
      ),
    } satisfies AgentHandle;
  }).pipe(Effect.withSpan("PiDurable.acquire"));
