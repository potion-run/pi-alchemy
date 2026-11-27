// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import * as S from "effect/String";
import { messageOf } from "../src/Message.ts";

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A) => boolean,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 200, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

/** Where a generated cause carries the message `messageOf` must find. */
type MessageLocation = "error" | "string" | "own" | "reason" | "cause";

interface MessageSource {
  readonly message?: string;
  readonly reason?: MessageSource;
  readonly cause?: unknown;
}

type Thrown = Error | string | MessageSource;

const causeCase = Arbitrary.schema(
  Schema.Struct({
    location: Schema.Literals(["error", "string", "own", "reason", "cause"]),
    message: Schema.String,
  }),
);

const causeOf = (location: MessageLocation, message: string): Thrown =>
  Match.value(location).pipe(
    Match.when("error", () => new Error(message)),
    Match.when("string", () => message),
    Match.when("own", () => ({ message })),
    Match.when("reason", () => ({ message: "", reason: { message } })),
    Match.orElse(() => ({ cause: { message } })),
  );

describe("messageOf", () => {
  it("reads an Error's own message", () => {
    expect(messageOf(new Error("boom"))).toBe("boom");
  });

  it("reads a thrown string as it is", () => {
    expect(messageOf("plain")).toBe("plain");
  });

  it("reads a nested reason's message", () => {
    expect(messageOf({ message: "", reason: { message: "inner" } })).toBe("inner");
  });

  it("walks a reason's cause when the reason has no message", () => {
    expect(messageOf({ reason: { cause: new Error("deep") } })).toBe("deep");
  });

  it("pretty-prints a value with no message", () => {
    const message = messageOf({ code: "unknown" });

    expect(message.length).toBeGreaterThan(0);
    expect(message).not.toContain("[object Object]");
  });

  property(
    "answers a non-blank message, preserving the first it finds",
    causeCase,
    ({ location, message }) => {
      const result = messageOf(causeOf(location, message));
      const nonBlank = S.isNonEmpty(S.trim(message));

      return S.isNonEmpty(S.trim(result)) && (!nonBlank || result === message);
    },
  );
});
