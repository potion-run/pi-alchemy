// oxlint-disable enfect/prefer-option-over-null -- the story and transcript vocabulary mirrors pi-durable, where an absent answer and a missing entry are `undefined`; wrapping that absence in `Option` would force every `then` callback to unwrap a value the Harness already models as absent.
import {
  ToolResultEntry,
  type EntryRecord,
  type HarnessOptions,
  type SubmissionDraft,
} from "@earendil-works/pi-durable";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { AgentDefinition } from "./Agent.ts";
import type { AgentRequestError } from "./Errors.ts";
import { MemoryHost } from "./MemoryHost.ts";
import { PiDurable, type AgentHandle } from "./PiDurable.ts";
import { textOf, toolResultOf, toolTextOf } from "./Transcript.ts";

/**
 * A story step did not match the transcript its host committed.
 *
 * The message names the step, what the transcript held instead (the first few
 * entries with their kinds), and the change that makes the story pass.
 */
export class StoryFailure extends Schema.TaggedError<
  StoryFailure,
  { readonly brand: unique symbol }
>()("StoryFailure", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** The committed transcript a story asserts against. Entries are newest first, as the Harness returns them. */
export interface Transcript {
  readonly entries: ReadonlyArray<EntryRecord>;
  readonly toolResults: ReadonlyArray<EntryRecord>;
  /** The entry the turn under test answered with; absent before a `when` or after one that failed. */
  readonly answer?: EntryRecord;
  /** `Transcript.textOf`, carried on the value so a `then` callback needs no second import. */
  readonly textOf: (entry: EntryRecord | undefined) => string | undefined;
}

/** Options for one story run. */
export interface StoryOptions {
  /**
   * Replaces the definition's model catalog, usually with `Agent.script`.
   * Default: the definition's own `models`.
   */
  readonly models?: HarnessOptions["models"];
}

/** One assertion or action in a story, built by the helpers below. */
export type Step =
  | { readonly type: "given"; readonly draft: SubmissionDraft }
  | { readonly type: "givenEntries"; readonly drafts: ReadonlyArray<SubmissionDraft> }
  | { readonly type: "when"; readonly text: string }
  | { readonly type: "then"; readonly assert: (transcript: Transcript) => void }
  | { readonly type: "replied"; readonly expected: string | RegExp }
  | { readonly type: "repliedWith"; readonly predicate: (entry: EntryRecord) => boolean }
  | { readonly type: "toolCalled"; readonly name: string }
  | { readonly type: "toolReplied"; readonly name: string; readonly text: string }
  | { readonly type: "rejected"; readonly reason?: string };

/** A story's execution: steps in order against a fresh in-process host and one transcript. */
export type StoryRunner = (
  ...steps: ReadonlyArray<Step>
) => Effect.Effect<void, StoryFailure, never>;

/** A write admitted before the first `when`, so the turn under test has history. */
export const given = (draft: SubmissionDraft): Step => ({ type: "given", draft });

/** Several history drafts, admitted in order before the turn under test. */
export const givenEntries = (...drafts: ReadonlyArray<SubmissionDraft>): Step => ({
  type: "givenEntries",
  drafts,
});

/** The turn under test: ask the agent, then assert on what it committed. */
export const when = (text: string): Step => ({ type: "when", text });

/** Assert on the whole committed transcript. A failed turn fails this step. */
const thenStepBuilder = (assert: (transcript: Transcript) => void): Step => ({
  type: "then",
  assert,
});

/** The answer's text: a string is exact, a RegExp must match. */
export const replied = (expected: string | RegExp): Step => ({ type: "replied", expected });

/** The answer entry satisfies a predicate. */
export const repliedWith = (predicate: (entry: EntryRecord) => boolean): Step => ({
  type: "repliedWith",
  predicate,
});

/** A committed `pi.tool-result` names the tool. */
export const toolCalled = (name: string): Step => ({ type: "toolCalled", name });

/** A committed `pi.tool-result` for the tool carries exactly this text. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the tool name and its expected text are both required; a data-last form would make the name the `this`, not a value.
export const toolReplied = (name: string, text: string): Step => ({
  type: "toolReplied",
  name,
  text,
});

/**
 * The turn failed with a typed agent failure. With `reason`, the failure's
 * message must name it, for example `model_error` or `turn_limit`.
 */
export const rejected = (reason?: string): Step =>
  reason === undefined ? { type: "rejected" } : { type: "rejected", reason };

/**
 * Every step in one value, including `then`.
 *
 * `then` stays off the module's top level: an ESM namespace with a `then`
 * export is a thenable, so `import("…/AgentStory.ts")` would call that step as
 * a promise resolver and never settle. The object keeps the Story vocabulary
 * (`steps.then(...)`) without breaking dynamic import of this module or a
 * barrel that re-exports it.
 */
export const steps = {
  given,
  givenEntries,
  when,
  // oxlint-disable-next-line unicorn/no-thenable -- the Story vocabulary names this assertion `then`; keeping it on the object, never the module's top level, is what stops the namespace from becoming thenable.
  then: thenStepBuilder,
  replied,
  repliedWith,
  toolCalled,
  toolReplied,
  rejected,
} as const;

interface StoryState {
  readonly agent: AgentHandle;
  readonly turn: Option.Option<Result.Result<EntryRecord, AgentRequestError>>;
}

const causeText = (cause: unknown): string =>
  Predicate.isError(cause) ? cause.message : String(cause);

/** The reason part of an inner failure, without a second `Fix:` sentence in this one. */
const withoutFix = (message: string): string => {
  const index = Str.indexOf(". Fix:")(message);

  return Option.isSome(index) ? Str.slice(0, index.value)(message) : message;
};

const quoted = (value: string): string => `"${value}"`;

const describeEntries = (entries: ReadonlyArray<EntryRecord>): string =>
  entries.length === 0
    ? "no committed entries"
    : Arr.join(
        Arr.map(Arr.take(entries, 5), (entry) => `#${entry.id} ${entry.kind}`),
        ", ",
      );

const storyFailure = (
  step: string,
  why: string,
  transcript: Transcript,
  fix: string,
  cause: unknown,
): StoryFailure =>
  StoryFailure.make({
    message: `The story step ${step} failed. ${why} The transcript held: ${describeEntries(transcript.entries)}. Fix: ${fix}`,
    cause,
  });

const makeTranscript = (
  entries: ReadonlyArray<EntryRecord>,
  answer: EntryRecord | undefined,
): Transcript => {
  const toolResults = Arr.filter(entries, (entry) => entry.kind === ToolResultEntry.kind);

  return answer === undefined
    ? { entries, toolResults, textOf }
    : { entries, toolResults, answer, textOf };
};

const readTranscript = (
  agent: AgentHandle,
  answer: EntryRecord | undefined,
): Effect.Effect<Transcript, StoryFailure> =>
  Effect.mapBoth(agent.entries(100), {
    onFailure: (cause) =>
      StoryFailure.make({
        message: `The story could not read the transcript (${cause._tag}: ${withoutFix(cause.message)}). Fix: keep the story's host scope open and retry; \`agent.entries(...)\` reads the durable transcript.`,
        cause,
      }),
    onSuccess: (entries) => makeTranscript(entries, answer),
  });

const failWithTranscript = (
  agent: AgentHandle,
  answer: EntryRecord | undefined,
  step: string,
  why: string,
  fix: string,
  cause: unknown,
): Effect.Effect<never, StoryFailure> =>
  Effect.flatMap(readTranscript(agent, answer), (transcript) =>
    Effect.fail(storyFailure(step, why, transcript, fix, cause)),
  );

const optionalAnswer = (
  state: StoryState,
  step: string,
): Effect.Effect<EntryRecord | undefined, StoryFailure> =>
  Option.match(state.turn, {
    onNone: () => Effect.undefined,
    onSome: (turn) =>
      Result.match(turn, {
        onFailure: (failure) =>
          failWithTranscript(
            state.agent,
            undefined,
            step,
            `The turn under test failed (${failure._tag}: ${withoutFix(failure.message)}).`,
            "assert the failure with `rejected(...)`, or script a response that answers the turn",
            failure,
          ),
        onSuccess: (answer) => Effect.succeed(answer),
      }),
  });

const turnAnswer = (state: StoryState, step: string): Effect.Effect<EntryRecord, StoryFailure> =>
  Effect.filterOrElse(
    optionalAnswer(state, step),
    (answer): answer is EntryRecord => answer !== undefined,
    () =>
      failWithTranscript(
        state.agent,
        undefined,
        step,
        "No `when` ran before it.",
        "add a `when(...)` step before this assertion",
        new Error("The story has no turn"),
      ),
  );

const admit = (
  state: StoryState,
  draft: SubmissionDraft,
  step: string,
): Effect.Effect<StoryState, StoryFailure> =>
  Effect.gen(function* () {
    const submission = yield* Effect.mapError(state.agent.submit(draft), (cause) =>
      StoryFailure.make({
        message: `The story step ${step} failed. The history draft was not admitted: ${withoutFix(cause.message)}. Fix: check the draft and that the story's host scope is still open.`,
        cause,
      }),
    );

    const settled = yield* Effect.mapError(state.agent.wait(submission), (cause) =>
      StoryFailure.make({
        message: `The story step ${step} failed. The history draft was admitted but never settled: ${withoutFix(cause.message)}. Fix: check the harness and retry the story.`,
        cause,
      }),
    );

    if (settled.status === "unanswered") {
      return yield* failWithTranscript(
        state.agent,
        undefined,
        step,
        `The history draft settled unanswered (reason: ${settled.reason}).`,
        "script a response for the draft, or use a passive write as history",
        new Error(`History draft settled unanswered: ${settled.reason}`),
      );
    }

    return state;
  });

const givenStep = (
  state: StoryState,
  draft: SubmissionDraft,
  step: string,
): Effect.Effect<StoryState, StoryFailure> =>
  Option.isSome(state.turn)
    ? failWithTranscript(
        state.agent,
        undefined,
        step,
        "A history draft ran after the turn under test.",
        "move every `given` before the first `when`",
        new Error("History draft after the turn"),
      )
    : admit(state, draft, step);

const givenEntriesStep = (
  state: StoryState,
  drafts: ReadonlyArray<SubmissionDraft>,
): Effect.Effect<StoryState, StoryFailure> =>
  Effect.reduce(
    drafts,
    () => state,
    (current, draft) => givenStep(current, draft, "`givenEntries(...)`"),
  );

const runTurn = (state: StoryState, text: string): Effect.Effect<StoryState, StoryFailure> =>
  Effect.gen(function* () {
    if (Option.isSome(state.turn)) {
      return yield* failWithTranscript(
        state.agent,
        undefined,
        "`when(...)`",
        "The story already ran its turn under test.",
        "keep one `when` per story and put earlier input in `given(...)`",
        new Error("The story already ran a turn"),
      );
    }

    const turn = yield* Effect.result(state.agent.ask(text));

    return { agent: state.agent, turn: Option.some(turn) };
  });

const thenStep = (
  state: StoryState,
  assert: (transcript: Transcript) => void,
): Effect.Effect<StoryState, StoryFailure> =>
  Effect.gen(function* () {
    const answer = yield* optionalAnswer(state, "`then(...)`");
    const transcript = yield* readTranscript(state.agent, answer);

    return yield* Effect.try({
      try: () => {
        assert(transcript);

        return state;
      },
      catch: (cause) =>
        storyFailure(
          "`then(...)`",
          `The assertion threw: ${causeText(cause)}.`,
          transcript,
          "make the assertion match the scripted transcript, or script the responses it expects with `Agent.script([...])`",
          cause,
        ),
    });
  });

const repliedStep = (
  state: StoryState,
  expected: string | RegExp,
): Effect.Effect<StoryState, StoryFailure> =>
  Effect.gen(function* () {
    const answer = yield* turnAnswer(state, "`replied(...)`");
    const answerText = textOf(answer);

    if (answerText === undefined) {
      return yield* failWithTranscript(
        state.agent,
        answer,
        "`replied(...)`",
        "The answer entry carries no assistant text.",
        'script the answer with an assistant text part, such as `fauxAssistantMessage([fauxText("...")])`',
        new Error("The answer entry carries no assistant text"),
      );
    }

    const matches = Predicate.isString(expected)
      ? answerText === expected
      : Option.isSome(Str.match(expected)(answerText));

    if (matches) return state;

    const expectedLabel = Predicate.isString(expected) ? quoted(expected) : String(expected);

    return yield* failWithTranscript(
      state.agent,
      answer,
      "`replied(...)`",
      `The answer text was ${quoted(answerText)}, which does not match ${expectedLabel}.`,
      "change the expected text, or change the response the model is scripted to give",
      new Error(`Answer text ${answerText} did not match ${expectedLabel}`),
    );
  });

const repliedWithStep = (
  state: StoryState,
  predicate: (entry: EntryRecord) => boolean,
): Effect.Effect<StoryState, StoryFailure> =>
  Effect.gen(function* () {
    const answer = yield* turnAnswer(state, "`repliedWith(...)`");

    const matches = yield* Effect.try({
      try: () => predicate(answer),
      catch: (cause) =>
        StoryFailure.make({
          message: `The story step \`repliedWith(...)\` failed. The predicate threw: ${causeText(cause)}. Fix: make the predicate total over the answer entry.`,
          cause,
        }),
    });

    if (matches) return state;

    return yield* failWithTranscript(
      state.agent,
      answer,
      "`repliedWith(...)`",
      "The answer entry did not satisfy the predicate.",
      "widen the predicate, or change the response the model is scripted to give",
      new Error("The answer entry did not satisfy the predicate"),
    );
  });

const toolStep = (
  state: StoryState,
  name: string,
  step: string,
): Effect.Effect<{ transcript: Transcript; entry: EntryRecord | undefined }, StoryFailure> =>
  Effect.gen(function* () {
    const answer = yield* turnAnswer(state, step);
    const transcript = yield* readTranscript(state.agent, answer);

    return { transcript, entry: toolResultOf(transcript.entries, name) };
  });

const toolCalledStep = (state: StoryState, name: string): Effect.Effect<StoryState, StoryFailure> =>
  Effect.gen(function* () {
    const { transcript, entry } = yield* toolStep(state, name, "`toolCalled(...)`");

    if (entry !== undefined) return state;

    return yield* storyFailure(
      "`toolCalled(...)`",
      `No \`pi.tool-result\` names the tool "${name}".`,
      transcript,
      "script the tool call with `fauxToolCall(...)` and register a tool with that name",
      new Error(`No tool result names ${name}`),
    );
  });

const toolRepliedStep = (
  state: StoryState,
  name: string,
  expected: string,
): Effect.Effect<StoryState, StoryFailure> =>
  Effect.gen(function* () {
    const { transcript, entry } = yield* toolStep(state, name, "`toolReplied(...)`");

    if (entry === undefined) {
      return yield* storyFailure(
        "`toolReplied(...)`",
        `No \`pi.tool-result\` names the tool "${name}".`,
        transcript,
        "script the tool call with `fauxToolCall(...)` and register a tool with that name",
        new Error(`No tool result names ${name}`),
      );
    }

    const toolText = toolTextOf(entry);

    if (toolText === expected) return state;

    return yield* storyFailure(
      "`toolReplied(...)`",
      `The "${name}" tool result was ${quoted(toolText ?? "")}, not ${quoted(expected)}.`,
      transcript,
      "change the expected text, or change what the tool returns",
      new Error(`Tool result ${toolText ?? "(none)"} did not match ${expected}`),
    );
  });

const rejectedStep = (
  state: StoryState,
  reason: string | undefined,
): Effect.Effect<StoryState, StoryFailure> =>
  Option.match(state.turn, {
    onNone: () =>
      failWithTranscript(
        state.agent,
        undefined,
        "`rejected(...)`",
        "No `when` ran before it.",
        "add a `when(...)` step before `rejected(...)`",
        new Error("The story has no turn"),
      ),
    onSome: (turn) =>
      Result.match(turn, {
        onFailure: (failure) => {
          const matches = reason === undefined || Str.includes(reason)(failure.message);

          if (matches) return Effect.succeed(state);

          return failWithTranscript(
            state.agent,
            undefined,
            "`rejected(...)`",
            `The turn failed (${failure._tag}: ${withoutFix(failure.message)}), which does not name "${reason}".`,
            "assert the reason the failure message names, or remove `rejected(...)`",
            failure,
          );
        },
        onSuccess: (answer) =>
          failWithTranscript(
            state.agent,
            answer,
            "`rejected(...)`",
            `The turn answered with ${quoted(textOf(answer) ?? "no assistant text")}.`,
            "use `replied(...)` for an answered turn, or script a failing response",
            new Error("The turn answered instead of failing"),
          ),
      }),
  });

const runStep = (state: StoryState, step: Step): Effect.Effect<StoryState, StoryFailure> => {
  switch (step.type) {
    case "given":
      return givenStep(state, step.draft, "`given(...)`");
    case "givenEntries":
      return givenEntriesStep(state, step.drafts);
    case "when":
      return runTurn(state, step.text);
    case "then":
      return thenStep(state, step.assert);
    case "replied":
      return repliedStep(state, step.expected);
    case "repliedWith":
      return repliedWithStep(state, step.predicate);
    case "toolCalled":
      return toolCalledStep(state, step.name);
    case "toolReplied":
      return toolRepliedStep(state, step.name, step.text);
    case "rejected":
      return rejectedStep(state, step.reason);
  }
};

const runSteps = (
  state: StoryState,
  steps: ReadonlyArray<Step>,
): Effect.Effect<void, StoryFailure> =>
  Effect.asVoid(
    Effect.reduce(
      steps,
      () => state,
      (current, step) => runStep(current, step),
    ),
  );

/**
 * Build a story runner for one definition. Each run opens a fresh
 * `MemoryHost` in its own scope, acquires the agent, and runs the steps in
 * order, so a story needs no `it.layer`.
 *
 * ```typescript
 * const story = AgentStory.make(Assistant, {
 *   models: Agent.script([fauxAssistantMessage([fauxText("Hi.")])]),
 * });
 *
 * yield* story(AgentStory.when("hello"), AgentStory.replied("Hi."));
 * ```
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the definition and its story options are the whole input; a data-last form would make the definition the `this`, not a value.
export const make = (definition: AgentDefinition, options: StoryOptions = {}): StoryRunner => {
  const models = options.models ?? definition.config.models;

  return (...steps) =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* Layer.build(MemoryHost());

        const agent = yield* PiDurable({ ...definition.config, models }).pipe(
          Effect.provideContext(host),
          Effect.mapError((cause) =>
            StoryFailure.make({
              message: `The story could not open its agent (${cause._tag}: ${withoutFix(cause.message)}). Fix: check the definition's models, or pass \`{ models: Agent.script([...]) }\` to \`AgentStory.make\`.`,
              cause,
            }),
          ),
        );

        yield* runSteps({ agent, turn: Option.none() }, steps);
      }),
    );
};
