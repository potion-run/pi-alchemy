// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as S from "effect/String";
import { AgentApi, AgentApiError } from "../src/AgentApi.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable } from "../src/PiDurable.ts";

const models = createModels();

/** Checks a law over generated inputs, each against a fresh Harness; a failure names the shrunk input. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A) => Effect.Effect<boolean>,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 100, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

/** One `CreateConversation` or `ForkConversation`, and the idempotency key it carries. */
const Command = Schema.Struct({
  kind: Schema.Literals(["create", "fork"]),
  key: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
  target: Schema.Literals(["first", "second"]),
});

type Command = typeof Command.Type;

interface Receipt {
  readonly kind: Command["kind"];
  readonly target: Command["target"];
  readonly conversationId: number;
}

const commands = Arbitrary.array(Arbitrary.schema(Command), { minLength: 1, maxLength: 6 });

const runCommands = (program: ReadonlyArray<Command>): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const agent = yield* PiDurable({ models }).pipe(Effect.orDie);
    const client = yield* AgentApi.clientInProcess(agent);
    const conversation = client.conversation(agent.conversationId);

    yield* conversation
      .submit(
        { type: "write", entry: { kind: "app.note", data: { text: "one" } } },
        { commandId: "seed-1" },
      )
      .pipe(Effect.orDie);
    yield* conversation
      .submit(
        { type: "write", entry: { kind: "app.note", data: { text: "two" } } },
        { commandId: "seed-2" },
      )
      .pipe(Effect.orDie);

    const page = yield* conversation.entries().pipe(Effect.orDie);
    const first = page.items[0]?.id;
    const second = page.items[1]?.id;

    if (first === undefined || second === undefined) return false;

    const targets = { first, second } as const;
    const receipts = new Map<number, Receipt>();

    for (const command of program) {
      const outcome = yield* (
        command.kind === "create"
          ? client.CreateConversation({ commandId: `command-${command.key}` })
          : client.ForkConversation({
              conversationId: agent.conversationId,
              entryId: targets[command.target],
              commandId: `command-${command.key}`,
            })
      ).pipe(Effect.result);

      const prior = receipts.get(command.key);

      if (prior === undefined) {
        if (Result.isFailure(outcome)) return false;

        receipts.set(command.key, {
          kind: command.kind,
          target: command.target,
          conversationId: outcome.success.conversationId,
        });

        continue;
      }

      const repeats =
        prior.kind === command.kind &&
        (command.kind === "create" || prior.target === command.target);

      if (repeats) {
        if (Result.isFailure(outcome) || outcome.success.conversationId !== prior.conversationId) {
          return false;
        }

        continue;
      }

      if (Result.isSuccess(outcome)) return false;

      const failure = outcome.failure;

      if (
        !Schema.is(AgentApiError)(failure) ||
        failure.reason !== "CommandConflict" ||
        !S.includes("Fix:")(failure.message)
      ) {
        return false;
      }
    }

    const conversations = yield* client.Conversations.list().pipe(Effect.orDie);

    return (
      conversations.length === 1 + receipts.size &&
      Arr.every(Arr.fromIterable(receipts.values()), (receipt) =>
        Arr.some(conversations, (conversation) => conversation.id === receipt.conversationId),
      )
    );
  }).pipe(Effect.provide(MemoryHost()), Effect.scoped);

describe("AgentApi command receipts", () => {
  property(
    "creates one conversation per command id, whatever a client retries",
    commands,
    runCommands,
  );
});

/** One write carrying an idempotency key and the text it asks for. */
const Write = Schema.Struct({
  key: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
  text: Schema.Literals(["one", "two"]),
});

const writes = Arbitrary.array(Arbitrary.schema(Write), { minLength: 1, maxLength: 6 });

const entryText = (data: Option.Option<Schema.Json>): Option.Option<string> =>
  Option.flatMap(data, (value) =>
    Option.map(
      Schema.decodeUnknownOption(Schema.Struct({ text: Schema.String }))(value),
      (decoded) => decoded.text,
    ),
  );

const runWrites = (program: ReadonlyArray<typeof Write.Type>): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const agent = yield* PiDurable({ models }).pipe(Effect.orDie);
    const client = yield* AgentApi.clientInProcess(agent);
    const conversation = client.conversation(agent.conversationId);

    const receipts = new Map<number, { readonly submissionId: number; readonly text: string }>();

    for (const write of program) {
      const outcome = yield* conversation
        .submit(
          { type: "write", entry: { kind: "app.note", data: { text: write.text } } },
          { commandId: `write-${write.key}` },
        )
        .pipe(Effect.result);

      const prior = receipts.get(write.key);

      if (prior === undefined) {
        if (Result.isFailure(outcome)) return false;

        receipts.set(write.key, { submissionId: outcome.success.submissionId, text: write.text });

        continue;
      }

      // A changed draft under the same command id is a conflict, never a
      // second admission and never the first submission silently returned.
      if (write.text !== prior.text) {
        if (Result.isSuccess(outcome)) return false;

        const failure = outcome.failure;

        if (!Schema.is(AgentApiError)(failure) || failure.reason !== "CommandConflict")
          return false;

        continue;
      }

      if (Result.isFailure(outcome) || outcome.success.submissionId !== prior.submissionId)
        return false;
    }

    const entries = new Map<number, number>();

    for (const [key, receipt] of receipts) {
      const settled = yield* conversation.wait(receipt.submissionId).pipe(Effect.orDie);

      if (settled.status !== "done" || settled.entry === undefined) return false;

      entries.set(key, settled.entry);
    }

    const page = yield* conversation.entries({ take: 100 }).pipe(Effect.orDie);

    if (page.items.length !== receipts.size) return false;

    for (const [key, entryId] of entries) {
      const receipt = receipts.get(key);
      const entry = Arr.findFirst(page.items, (item) => item.id === entryId);

      if (receipt === undefined || Option.isNone(entry)) return false;

      if (entry.value.kind !== "app.note") return false;

      const text = entryText(Option.fromNullishOr(entry.value.data));

      if (Option.isNone(text) || text.value !== receipt.text) return false;
    }

    return true;
  }).pipe(Effect.provide(MemoryHost()), Effect.scoped);

describe("AgentApi submission receipts", () => {
  property("commits one entry per command id, and conflicts on a changed draft", writes, runWrites);
});
