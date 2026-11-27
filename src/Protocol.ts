import type { Op } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
  ConversationRecord,
  ConversationView,
  Cursor,
  EntryRecord,
  ModelRef,
  Page,
  SubmissionDraft,
  TaskGraph,
  TaskGraphNode,
  TaskGraphState,
} from "@earendil-works/pi-durable";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

/**
 * The wire values `AgentApi` publishes and decodes.
 *
 * pi-durable's records carry branded ids and pi-ai messages that have no
 * exported Schema at this pin. Each schema below validates the structural
 * shape the client reads, and the type it claims is the Harness's own type:
 * the Harness is the producer on the other side, so the boundary trusts it
 * the way an adapter trusts its upstream.
 */
const typed = <T>(schema: Schema.Top): Schema.Codec<T, T, never, never> =>
  // SAFETY: pi-durable's branded ids and pi-ai messages have no Schema at this pin; the structural shape is what the wire validates, and the claimed type is the Harness record type.
  schema as Schema.Codec<T, T, never, never>;

/** A positive integer id: every record id and id-valued query field on the wire. */
export const IdSchema = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));

const Message = Schema.Unknown;

const TextContent = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
  textSignature: Schema.optionalKey(Schema.String),
});

const ImageContent = Schema.Struct({
  type: Schema.Literal("image"),
  data: Schema.String,
  mimeType: Schema.String,
});

const UserInput = Schema.Union([
  Schema.String,
  Schema.Union([TextContent, ImageContent]).pipe(Schema.Array, Schema.mutable),
]);

const InputEntry = Schema.Struct({
  kind: Schema.String,
  data: Schema.optionalKey(Schema.MutableJson),
});

/**
 * The HTTP and RPC draft: the portable subset of `SubmissionDraft`. Entry
 * model messages and context edits belong to the in-process Harness, and ids
 * such as `notify.taskId` are not meaningful to a caller that does not own the
 * task.
 */
export const SubmissionDraftBody = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("input"),
    content: UserInput,
    requestId: Schema.optionalKey(Schema.String),
    whenBusy: Schema.optionalKey(Schema.Literals(["steer", "followUp", "reject"])),
    whenIdle: Schema.optionalKey(Schema.Literal("reject")),
    onAbort: Schema.optionalKey(Schema.Literals(["withdraw", "keep"])),
    entry: Schema.optionalKey(InputEntry),
  }),
  Schema.Struct({
    type: Schema.Literal("write"),
    requestId: Schema.optionalKey(Schema.String),
    entry: Schema.Struct({
      kind: Schema.String,
      data: Schema.optionalKey(Schema.MutableJson),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("continue"),
    requestId: Schema.optionalKey(Schema.String),
  }),
]) satisfies Schema.Schema<SubmissionDraft>;

export const ConversationRecordSchema: Schema.Codec<
  ConversationRecord,
  ConversationRecord,
  never,
  never
> = typed(
  Schema.Struct({
    id: IdSchema,
    parent: Schema.optionalKey(Schema.Struct({ conversationId: IdSchema, at: IdSchema })),
    owner: Schema.optionalKey(Schema.Struct({ conversationId: IdSchema, taskId: IdSchema })),
  }),
);

export const EntryRecordSchema: Schema.Codec<EntryRecord, EntryRecord, never, never> = typed(
  Schema.Struct({
    id: IdSchema,
    conversationId: IdSchema,
    kind: Schema.String,
    model: Schema.optionalKey(Message.pipe(Schema.Array)),
    data: Schema.optionalKey(Schema.MutableJson),
    head: Schema.optionalKey(IdSchema),
    edits: Schema.optionalKey(Schema.Unknown.pipe(Schema.Array)),
    byTaskId: Schema.optionalKey(IdSchema),
  }),
);

export const ConversationViewSchema: Schema.Codec<
  ConversationView,
  ConversationView,
  never,
  never
> = typed(
  Schema.Struct({
    conversation: ConversationRecordSchema,
    entries: EntryRecordSchema.pipe(Schema.Array),
    before: Schema.optionalKey(IdSchema),
    docs: Schema.Record(Schema.String, Schema.MutableJson),
  }),
);

const TaskGraphStateSchema: Schema.Codec<TaskGraphState, TaskGraphState, never, never> = typed(
  Schema.Union([
    Schema.Struct({
      status: Schema.Literals(["pending", "running"]),
      phase: Schema.String,
    }),
    Schema.Struct({
      status: Schema.Literal("waiting"),
      phase: Schema.String,
      on: IdSchema.pipe(Schema.Array),
      policy: Schema.Literals(["failFast", "allSettled", "any"]),
    }),
    Schema.Struct({
      status: Schema.Literal("sleeping"),
      phase: Schema.String,
      until: Schema.optionalKey(Schema.Finite),
      signals: Schema.optionalKey(
        Schema.Struct({ signal: Schema.String, key: Schema.String }).pipe(Schema.Array),
      ),
    }),
    Schema.Struct({
      status: Schema.Literal("completing"),
      outcome: Schema.Literals(["completed", "failed", "aborted", "orphaned", "faulted"]),
    }),
  ]),
);

const TaskGraphNodeSchema: Schema.Codec<TaskGraphNode, TaskGraphNode, never, never> = typed(
  Schema.Struct({
    id: IdSchema,
    kind: Schema.String,
    conversationId: IdSchema,
    owner: Schema.optionalKey(IdSchema),
    background: Schema.Boolean,
    abortRequested: Schema.Boolean,
    state: TaskGraphStateSchema,
    blocked: Schema.optionalKey(
      Schema.Literals(["missing_task", "task_too_old", "migration_failed"]),
    ),
    conversations: IdSchema.pipe(Schema.Array),
  }),
);

export const TaskGraphSchema: Schema.Codec<TaskGraph, TaskGraph, never, never> = typed(
  Schema.Struct({
    tasks: Schema.Record(Schema.String, TaskGraphNodeSchema),
  }),
);

export const CursorSchema: Schema.Codec<Cursor, Cursor, never, never> = typed(
  Schema.Record(Schema.String, Schema.MutableJson),
);

export const EntryPageSchema: Schema.Codec<
  Page<EntryRecord, Cursor>,
  Page<EntryRecord, Cursor>,
  never,
  never
> = typed(
  Schema.Struct({
    items: EntryRecordSchema.pipe(Schema.Array),
    next: Schema.optionalKey(CursorSchema),
  }),
);

/** The reply to a submit: the admitted submission and its conversation. */
export interface Accepted {
  readonly submissionId: number;
  readonly conversationId: number;
}

export const AcceptedSchema: Schema.Codec<Accepted, Accepted, never, never> = typed(
  Schema.Struct({ submissionId: IdSchema, conversationId: IdSchema }),
);

export const OpSchema: Schema.Codec<readonly Op[], readonly Op[], never, never> = typed(
  Schema.Unknown.pipe(Schema.Array),
);

/**
 * One conversation's live read. The first frame is the watch's current value;
 * each later frame is the Chord operations that turn the previous value into
 * the next one. A failure the watch recovers from is a frame, not the end of
 * the stream.
 */
export type ConversationFrame =
  | { readonly kind: "snapshot"; readonly view: ConversationView }
  | { readonly kind: "ops"; readonly ops: readonly Op[] }
  | { readonly kind: "failed"; readonly message: string };

export const ConversationFrameSchema: Schema.Codec<
  ConversationFrame,
  ConversationFrame,
  never,
  never
> = typed(
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("snapshot"), view: ConversationViewSchema }),
    Schema.Struct({ kind: Schema.Literal("ops"), ops: OpSchema }),
    Schema.Struct({ kind: Schema.Literal("failed"), message: Schema.String }),
  ]),
);

/**
 * Whether a watch's ops replace the whole view. A watch that recovers from a
 * source failure sends its next value as a root set (`[["r", value]]`); the
 * client applies it in place and clears any stale failure banner.
 */
export const isRootReplacement = (ops: ReadonlyArray<Op>): boolean =>
  Arr.some(ops, (op) => op[0] === "r");

/**
 * The live conversation list. The first frame is the full list; each later
 * frame is one committed conversation record to upsert by `id`.
 */
export type ConversationListFrame =
  | { readonly kind: "snapshot"; readonly conversations: ReadonlyArray<ConversationRecord> }
  | { readonly kind: "changed"; readonly conversation: ConversationRecord };

export const ConversationListFrameSchema: Schema.Codec<
  ConversationListFrame,
  ConversationListFrame,
  never,
  never
> = typed(
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("snapshot"),
      conversations: Schema.Array(ConversationRecordSchema),
    }),
    Schema.Struct({ kind: Schema.Literal("changed"), conversation: ConversationRecordSchema }),
  ]),
);

/**
 * The idempotency key a client sends with a write, carried as the submission's
 * `requestId`. Submission ids are scoped to their conversation; a create/fork
 * id is a session-wide receipt. The two ledgers are separate, so use a fresh id
 * per command.
 */
export const CommandId = Schema.String.pipe(Schema.check(Schema.isMinLength(1)));

/**
 * The portable subset of a durable `SubmissionRecord`: what a client needs to
 * render "accepted", "running", "done", or "unanswered" without reading the
 * Harness. Admission-only fields (`requestId`, `notify`, trace) stay private.
 */
export type SubmissionSnapshot = {
  readonly id: number;
  readonly conversationId: number;
  readonly type: "input" | "write" | "continue";
  readonly status: "queued" | "placed" | "done" | "unanswered";
  readonly entry?: number;
  readonly answer?: number;
  readonly reason?: string;
  readonly detail?: JsonValue;
};

export const SubmissionSnapshotSchema: Schema.Codec<
  SubmissionSnapshot,
  SubmissionSnapshot,
  never,
  never
> = typed(
  Schema.Struct({
    id: IdSchema,
    conversationId: IdSchema,
    type: Schema.Literals(["input", "write", "continue"]),
    status: Schema.Literals(["queued", "placed", "done", "unanswered"]),
    entry: Schema.optionalKey(IdSchema),
    answer: Schema.optionalKey(IdSchema),
    reason: Schema.optionalKey(Schema.String),
    detail: Schema.optionalKey(Schema.MutableJson),
  }),
);

/** A provider and model id, as `pi-durable` stores it in the conversation's `pi.agent` document. */
export const ModelRefSchema: Schema.Codec<ModelRef, ModelRef, never, never> = typed(
  Schema.Struct({ provider: Schema.String, modelId: Schema.String }),
);

export const ThinkingLevelSchema: Schema.Codec<
  ModelThinkingLevel,
  ModelThinkingLevel,
  never,
  never
> = typed(Schema.Literals(["off", "minimal", "low", "medium", "high", "xhigh", "max"]));

/** The configuration a conversation's agent resolved to: what a settings UI renders and edits. */
export type AgentInfo = {
  readonly model?: ModelRef;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly tools: readonly string[];
};

export const AgentInfoSchema: Schema.Codec<AgentInfo, AgentInfo, never, never> = typed(
  Schema.Struct({
    model: Schema.optionalKey(ModelRefSchema),
    thinkingLevel: ThinkingLevelSchema,
    tools: Schema.Array(Schema.String),
  }),
);
