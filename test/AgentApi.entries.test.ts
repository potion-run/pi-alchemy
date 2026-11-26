// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { createModels } from "@earendil-works/pi-ai/models";
import type { Cursor } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AgentApi } from "../src/AgentApi.ts";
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
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 50, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

/** A page size a client may ask for; the wire rejects a non-positive take before the host clamps it. */
const Plan = Schema.Struct({
  entries: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 8 }))),
  take: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 6 }))),
  order: Schema.Literals(["ascending", "descending"]),
});

type Plan = typeof Plan.Type;

const plans = Arbitrary.schema(Plan);

const runPlan = (plan: Plan): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const agent = yield* PiDurable({ models }).pipe(Effect.orDie);
    const client = yield* AgentApi.clientInProcess(agent);
    const conversation = client.conversation(agent.conversationId);

    const committed: number[] = [];

    for (let index = 0; index < plan.entries; index++) {
      const accepted = yield* conversation
        .submit(
          { type: "write", entry: { kind: "app.note", data: { index } } },
          { commandId: `page-${index}` },
        )
        .pipe(Effect.orDie);

      const settled = yield* conversation.wait(accepted.submissionId).pipe(Effect.orDie);

      if (settled.entry === undefined) return false;

      committed.push(settled.entry);
    }

    const collected: number[] = [];
    let after = Option.none<Cursor>();
    let pages = 0;

    for (;;) {
      // An absent cursor is an absent key, not an `undefined` value: the wire schema rejects the latter.
      const query = Option.match(after, {
        onNone: () => ({ take: plan.take, order: plan.order }),
        onSome: (cursor) => ({ take: plan.take, order: plan.order, after: cursor }),
      });

      const page = yield* conversation.entries(query).pipe(Effect.orDie);

      if (page.items.length > plan.take) return false;

      for (const item of page.items) collected.push(item.id);

      if (page.next === undefined) break;

      after = Option.fromNullishOr(page.next);
      pages += 1;

      // A cursor that never advances would page forever; refuse it rather than hang.
      if (pages > plan.entries + 1) return false;
    }

    const expected = [...committed].sort((left, right) => left - right);
    const actual = [...collected].sort((left, right) => left - right);

    return (
      actual.length === expected.length && Arr.every(actual, (id, index) => id === expected[index])
    );
  }).pipe(Effect.provide(MemoryHost()), Effect.scoped);

describe("AgentApi entries pagination", () => {
  property(
    "pages every committed entry exactly once, whatever size or direction a client asks for",
    plans,
    runPlan,
  );
});
