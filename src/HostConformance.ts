import { createModels } from "@earendil-works/pi-ai/models";
import type { EntryRecord, SubmissionDraft } from "@earendil-works/pi-durable";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Agent from "./Agent.ts";
import type { AgentHost } from "./AgentHost.ts";
import type { AgentError } from "./Errors.ts";
import { PiDurable } from "./PiDurable.ts";

/** One behaviour every host promises, and the cases that prove it. */
export type HostCapability =
  /** Two `PiDurable` calls on one host share the Harness it opened. */
  | "memoizedHarness"
  /** A host serving one definition refuses a second, different one. */
  | "definitionConflict"
  /** Anonymous `PiDurable({ models })` callers keep first-wins behavior. */
  | "anonymousFirstWins"
  /** The host serves conversations beyond its root, through `submitTo` and `entriesPage`. */
  | "manyConversations";

/** A host failed a case in the contract every host implements. */
export class HostConformanceFailure extends Schema.TaggedError<
  HostConformanceFailure,
  { readonly brand: unique symbol }
>()("HostConformanceFailure", {
  message: Schema.String,
}) {}

/** One runner-independent case, driven through `AgentHost` and `PiDurable`. */
export interface HostConformanceCase {
  readonly name: string;
  /** Cases that need a capability the host may not have. */
  readonly requires: ReadonlyArray<HostCapability>;
  /** The case itself; the caller provides its host layer. */
  readonly run: Effect.Effect<void, AgentError | HostConformanceFailure, AgentHost>;
}

/** Which behaviours the host being tested promises. Default: every case. */
export interface HostConformanceOptions {
  readonly capabilities?: ReadonlyArray<HostCapability>;
}

const ALL: ReadonlyArray<HostCapability> = [
  "memoizedHarness",
  "definitionConflict",
  "anonymousFirstWins",
  "manyConversations",
];

const models = createModels();

const First = Agent.define("ConformanceFirst", { models });

const Second = Agent.define("ConformanceSecond", { models });

const NOTE_KIND = "conformance.note";

const note = (text: string): SubmissionDraft => ({
  type: "write",
  entry: { kind: NOTE_KIND, data: { text } },
});

const failure = (what: string, fix: string) =>
  HostConformanceFailure.make({
    message: `The host conformance case failed. ${what}. Fix: ${fix}.`,
  });

const expect = (condition: boolean, what: string, fix: string) =>
  condition ? Effect.void : Effect.fail(failure(what, fix));

const kindOf = (entries: ReadonlyArray<EntryRecord>): Option.Option<string> =>
  Option.fromNullishOr(entries[0]?.kind);

const RowWithText = Schema.Struct({ text: Schema.String });

const textOf = (data: EntryRecord["data"]): Option.Option<string> =>
  Schema.is(RowWithText)(data) ? Option.some(data.text) : Option.none();

const roundTripsAWrite: HostConformanceCase = {
  name: "round-trips a committed write",
  requires: [],
  run: Effect.gen(function* () {
    const agent = yield* PiDurable(First);

    yield* agent.submit(note("hello"));

    const entries = yield* agent.entries();

    yield* expect(
      Option.contains(kindOf(entries), NOTE_KIND),
      `The newest entry was ${Option.getOrElse(kindOf(entries), () => "absent")}, not ${NOTE_KIND}`,
      "`submit` a passive write and read it back with `entries`",
    );

    yield* expect(
      Option.contains(textOf(entries[0]?.data), "hello"),
      "The committed entry did not hold the submitted text",
      "commit the draft's `data` unchanged",
    );
  }),
};

const sharesOneHarness: HostConformanceCase = {
  name: "shares one Harness between two callers",
  requires: ["memoizedHarness"],
  run: Effect.gen(function* () {
    const first = yield* PiDurable(First);
    const second = yield* PiDurable(First);

    yield* expect(
      first.conversationId === second.conversationId,
      `Two callers opened different conversations (${first.conversationId} and ${second.conversationId})`,
      "memoize the Harness per host instance and return it from every `acquire`",
    );

    yield* first.submit(note("shared"));

    const entries = yield* second.entries();

    yield* expect(
      Option.contains(kindOf(entries), NOTE_KIND),
      "The second caller did not see the first caller's committed write",
      "return the already-open Harness from `acquire`, never a fresh one",
    );
  }),
};

const servesTheSameDefinition: HostConformanceCase = {
  name: "serves one definition to every caller",
  requires: [],
  run: Effect.gen(function* () {
    const first = yield* PiDurable(First);
    const second = yield* PiDurable(First);

    yield* expect(
      first.conversationId === second.conversationId,
      "The same definition opened two conversations",
      "compare the definition identity, not the config object, and reuse the open Harness",
    );
  }),
};

const rejectsAnotherDefinition: HostConformanceCase = {
  name: "rejects a second, different definition",
  requires: ["definitionConflict"],
  run: Effect.gen(function* () {
    yield* PiDurable(First);

    const conflict = yield* PiDurable(Second).pipe(
      Effect.match({
        onFailure: (error) => Option.some(error),
        onSuccess: () => Option.none(),
      }),
    );

    yield* expect(
      Option.exists(conflict, (error) => Predicate.isTagged(error, "AgentHostConflict")),
      `A second definition did not fail with AgentHostConflict`,
      "fail `acquire` with `AgentHostConflict` when the requested definition differs from the hosted one",
    );

    yield* expect(
      Option.exists(conflict, (error) => Str.includes("Fix:")(error.message)),
      "The conflict did not name a fix",
      "word the failure as `<what happened>. <why>. Fix: <a command, file, or replacement>`",
    );
  }),
};

const keepsAnonymousCallersFirstWins: HostConformanceCase = {
  name: "keeps anonymous callers first-wins",
  requires: ["anonymousFirstWins"],
  run: Effect.gen(function* () {
    const first = yield* PiDurable({ models });
    const second = yield* PiDurable({ models });

    yield* expect(
      first.conversationId === second.conversationId,
      "Anonymous callers opened different conversations",
      "when no definition was ever recorded, return the first open Harness",
    );
  }),
};

const servesAnotherConversation: HostConformanceCase = {
  name: "serves another conversation through submitTo and entriesPage",
  requires: ["manyConversations"],
  run: Effect.gen(function* () {
    const agent = yield* PiDurable(First);
    const created = yield* agent.createConversation;

    yield* agent.submitTo(created.id, note("other"));

    const page = yield* agent.entriesPage(created.id, {}, 10);

    yield* expect(
      Option.contains(kindOf(page.items), NOTE_KIND),
      `The created conversation's newest entry was ${Option.getOrElse(kindOf(page.items), () => "absent")}, not ${NOTE_KIND}`,
      "route `submitTo` and `entriesPage` through the conversation id the caller named",
    );
  }),
};

const cases: ReadonlyArray<HostConformanceCase> = [
  roundTripsAWrite,
  sharesOneHarness,
  servesTheSameDefinition,
  rejectsAnotherDefinition,
  keepsAnonymousCallersFirstWins,
  servesAnotherConversation,
];

/**
 * The host contract as runner-independent cases. Register them with the test
 * vocabulary you already use:
 *
 * ```ts
 * it.layer(MemoryHost(), { buildPerTest: true })((it) => {
 *   for (const testCase of HostConformance.hostConformance()) {
 *     it.effect(testCase.name, () => testCase.run);
 *   }
 * });
 * ```
 *
 * Pass `capabilities` only for a host that genuinely cannot express one; a
 * host that can and does not is the bug the suite exists to find.
 */
export const hostConformance = (
  options: HostConformanceOptions = {},
): ReadonlyArray<HostConformanceCase> => {
  const declared = new Set(options.capabilities ?? ALL);

  return Arr.filter(cases, (testCase) =>
    Arr.every(testCase.requires, (capability) => declared.has(capability)),
  );
};
