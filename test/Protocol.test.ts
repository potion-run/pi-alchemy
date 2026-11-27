// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import type { Op } from "@earendil-works/chord/delta";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  AcceptedSchema,
  AgentInfoSchema,
  ConversationFrameSchema,
  ConversationListFrameSchema,
  ConversationRecordSchema,
  ConversationViewSchema,
  CursorSchema,
  EntryPageSchema,
  EntryRecordSchema,
  SubmissionDraftBody,
  SubmissionSnapshotSchema,
  TaskGraphSchema,
  isRootReplacement,
} from "../src/Protocol.ts";

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A) => boolean | Effect.Effect<boolean, unknown>,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 100, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

/**
 * The wire is JSON text between a host and every client it serves, so the law
 * is encode-then-decode: a value the schema publishes must survive the wire,
 * not merely a structural copy.
 */
const wireRoundTrips = <A>(name: string, schema: Schema.Codec<A, A, never, never>): void =>
  it.effect(`round-trips ${name} through its JSON text form`, () =>
    Effect.gen(function* () {
      const text = Schema.fromJsonString(schema);
      const encode = Schema.encodeEffect(text);
      const decode = Schema.decodeEffect(text);
      const equivalence = Schema.toEquivalence(schema);

      const result = yield* Arbitrary.checkEffect(
        Arbitrary.schema(schema),
        (value) =>
          Effect.gen(function* () {
            const encoded = yield* encode(value);
            const decoded = yield* decode(encoded);

            return equivalence(value, decoded);
          }),
        { runs: 100, seed: name },
      );

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

describe("Protocol wire schemas", () => {
  wireRoundTrips("AcceptedSchema", AcceptedSchema);
  wireRoundTrips("AgentInfoSchema", AgentInfoSchema);
  wireRoundTrips("ConversationFrameSchema", ConversationFrameSchema);
  wireRoundTrips("ConversationListFrameSchema", ConversationListFrameSchema);
  wireRoundTrips("ConversationRecordSchema", ConversationRecordSchema);
  wireRoundTrips("ConversationViewSchema", ConversationViewSchema);
  wireRoundTrips("CursorSchema", CursorSchema);
  wireRoundTrips("EntryPageSchema", EntryPageSchema);
  wireRoundTrips("EntryRecordSchema", EntryRecordSchema);
  wireRoundTrips("SubmissionDraftBody", SubmissionDraftBody);
  wireRoundTrips("SubmissionSnapshotSchema", SubmissionSnapshotSchema);
  wireRoundTrips("TaskGraphSchema", TaskGraphSchema);
});

describe("Protocol boundaries", () => {
  it("recognizes a root replacement and nothing else", () => {
    const replace: Op[] = [["r", { entries: [] }]];
    const set: Op[] = [["s", ["entries"], []]];

    expect(isRootReplacement(replace)).toBe(true);
    expect(isRootReplacement(set)).toBe(false);
  });

  const entryWithId = Arbitrary.all({
    entry: Arbitrary.schema(EntryRecordSchema),
    id: Arbitrary.schema(Schema.Int),
  }).pipe(Arbitrary.map(({ entry, id }) => ({ ...entry, id })));

  property(
    "accepts an entry id exactly when it is a positive integer",
    entryWithId,
    (entry) => Schema.is(EntryRecordSchema)(entry) === entry.id > 0,
  );

  const acceptedWithIds = Arbitrary.all({
    accepted: Arbitrary.schema(AcceptedSchema),
    submissionId: Arbitrary.schema(Schema.Int),
    conversationId: Arbitrary.schema(Schema.Int),
  }).pipe(
    Arbitrary.map(({ accepted, submissionId, conversationId }) => ({
      ...accepted,
      submissionId,
      conversationId,
    })),
  );

  property(
    "accepts an accepted reply exactly when both ids are positive integers",
    acceptedWithIds,
    (accepted) =>
      Schema.is(AcceptedSchema)(accepted) ===
      (accepted.submissionId > 0 && accepted.conversationId > 0),
  );

  const bareDraft = Arbitrary.schema(Schema.String).pipe(Arbitrary.map((type) => ({ type })));

  property(
    "accepts a bare draft exactly for the continue type",
    bareDraft,
    (draft) => Schema.is(SubmissionDraftBody)(draft) === (draft.type === "continue"),
  );

  property(
    "keeps a conversation frame's discriminant across the wire",
    Arbitrary.schema(ConversationFrameSchema),
    (frame) =>
      Effect.gen(function* () {
        const text = yield* Schema.encodeEffect(Schema.fromJsonString(ConversationFrameSchema))(
          frame,
        );

        const decoded = yield* Schema.decodeEffect(Schema.fromJsonString(ConversationFrameSchema))(
          text,
        );

        return decoded.kind === frame.kind;
      }),
  );

  property(
    "keeps every conversation in a list frame",
    Arbitrary.schema(ConversationListFrameSchema),
    (frame) =>
      Effect.gen(function* () {
        const text = yield* Schema.encodeEffect(Schema.fromJsonString(ConversationListFrameSchema))(
          frame,
        );

        const decoded = yield* Schema.decodeEffect(
          Schema.fromJsonString(ConversationListFrameSchema),
        )(text);

        if (frame.kind === "snapshot") {
          return (
            decoded.kind === "snapshot" &&
            decoded.conversations.length === frame.conversations.length &&
            Arr.every(
              decoded.conversations,
              (conversation, index) => conversation.id === frame.conversations[index]?.id,
            )
          );
        }

        return decoded.kind === "changed" && decoded.conversation.id === frame.conversation.id;
      }),
  );
});
