// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` generates the cases, and `effect/rpc` middleware is the group surface this suite reads; effect is pinned exactly.
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as Schema from "effect/Schema";
import { AgentApi, AgentApiError, AgentApiUnavailableReason } from "../src/AgentApi.ts";
import {
  classifyAgentFailure,
  denialsOf,
  failureSchemaOf,
  readFailureOf,
  type AgentFailure,
} from "../src/AgentFailure.ts";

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

/** The classifier's codec declares no decoding services; its public type only names `Type`. */
const codecOf = <A>(schema: Schema.Schema<A>): Schema.Codec<A, A, never, never> =>
  // SAFETY: `failureSchemaOf` builds tagged structs over the pinned Effect and needs no decoding services; `Schema.Schema` only names `Type`.
  schema as Schema.Codec<A, A, never, never>;

/** A middleware refusal the client must not retry. */
class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()(
  "Unauthorized",
  {},
) {}

/** A second refusal, so a cause can carry more than one declared denial. */
class RateLimited extends Schema.TaggedError<RateLimited, { readonly brand: unique symbol }>()(
  "RateLimited",
  { message: Schema.String },
) {}

class Session extends RpcMiddleware.Service<Session>()("test/FailureSession", {
  error: Unauthorized,
}) {}

class Limit extends RpcMiddleware.Service<Limit>()("test/FailureLimit", {
  error: RateLimited,
}) {}

/** An Api whose every call declares both refusals, in order. */
const GuardedApi = AgentApi.make("FailureGuardedApi", {
  middleware: [Session, Limit],
});

const denials: ReadonlyArray<Schema.Top> = [Unauthorized, RateLimited];

const deny = (
  scenario: Readonly<{
    readonly denial: "unauthorized" | "rate-limited";
    readonly message: string;
  }>,
): Unauthorized | RateLimited =>
  scenario.denial === "unauthorized"
    ? Unauthorized.make()
    : RateLimited.make({ message: scenario.message });

const Scenario = Schema.Struct({
  kind: Schema.Literals([
    "api",
    "denial",
    "defect",
    "defect-and-api",
    "interrupt",
    "empty",
    "stranger",
  ]),
  denial: Schema.Literals(["unauthorized", "rate-limited"]),
  reason: Schema.String,
  message: Schema.String,
  text: Schema.String,
});

type Scenario = typeof Scenario.Type;

type Classification = "Denied" | "Rejected" | "Unknown";

interface ExpectedCause {
  readonly cause: Cause.Cause<unknown>;
  readonly expected: Classification;
}

/** The cause each row builds, and the classification its contract requires. */
const causeOf = (scenario: Scenario): ExpectedCause => {
  const api = AgentApiError.make({ reason: scenario.reason, message: scenario.message });

  switch (scenario.kind) {
    case "api":
      return {
        cause: Cause.fail(api),
        expected: scenario.reason === AgentApiUnavailableReason ? "Unknown" : "Rejected",
      };
    case "denial":
      return { cause: Cause.fail(deny(scenario)), expected: "Denied" };
    case "defect":
      return { cause: Cause.die(new Error(scenario.text)), expected: "Unknown" };
    case "defect-and-api":
      return {
        cause: Cause.combine(Cause.die(new Error(scenario.text)), Cause.fail(api)),
        expected: "Unknown",
      };
    case "interrupt":
      return { cause: Cause.interrupt(), expected: "Unknown" };
    case "empty":
      return { cause: Cause.empty, expected: "Unknown" };
    default:
      return { cause: Cause.fail(scenario.text), expected: "Unknown" };
  }
};

const scenarios = Arbitrary.schema(Scenario);

type Denial = RateLimited | Unauthorized;

const sameDenial = (left: Denial, right: Denial): boolean =>
  (Schema.is(Unauthorized)(left) && Schema.is(Unauthorized)(right)) ||
  (Schema.is(RateLimited)(left) && Schema.is(RateLimited)(right));

describe("classifyAgentFailure", () => {
  property("answers the decision table for every cause shape", scenarios, (scenario) => {
    const { cause, expected } = causeOf(scenario);
    const result = classifyAgentFailure(denials, cause);

    return Predicate.isTagged(expected)(result);
  });

  property("carries the Api error it decided on", scenarios, (scenario) => {
    const result = classifyAgentFailure(denials, causeOf(scenario).cause);

    return Match.value(result).pipe(
      Match.tag(
        "Rejected",
        (rejected) =>
          rejected.rejection.reason === scenario.reason &&
          rejected.rejection.message === scenario.message,
      ),
      Match.tag("Denied", () => true),
      Match.tag("Unknown", () => true),
      Match.exhaustive,
    );
  });

  property("carries the middleware refusal it decided on", scenarios, (scenario) => {
    if (scenario.kind !== "denial") return true;

    const expected = deny(scenario);
    const result = classifyAgentFailure(denials, Cause.fail(expected));

    return Match.value(result).pipe(
      Match.tag("Rejected", () => false),
      Match.tag("Denied", (denied) => denied.error === expected),
      Match.tag("Unknown", () => false),
      Match.exhaustive,
    );
  });

  property("never answers Denied when the group declares no refusals", scenarios, (scenario) => {
    const result = classifyAgentFailure([], causeOf(scenario).cause);

    return !Predicate.isTagged("Denied")(result);
  });

  property(
    "decides a middleware error is Unknown when the group does not declare it",
    scenarios,
    (scenario) => {
      if (scenario.kind !== "denial") return true;

      return Predicate.isTagged("Unknown")(classifyAgentFailure([], Cause.fail(deny(scenario))));
    },
  );
});

describe("failureSchemaOf", () => {
  const schema = codecOf(failureSchemaOf(denials));
  const unguarded = codecOf(failureSchemaOf([]));

  property("decodes every classification it can produce", scenarios, (scenario) => {
    const result = classifyAgentFailure(denials, causeOf(scenario).cause);
    const decoded = Schema.decodeOption(schema)(result);

    if (Option.isNone(decoded)) return false;

    return Match.value(decoded.value).pipe(
      Match.tag("Rejected", (rejected) =>
        Match.value(result).pipe(
          Match.tag(
            "Rejected",
            (original) => rejected.rejection.reason === original.rejection.reason,
          ),
          Match.tag("Denied", () => false),
          Match.tag("Unknown", () => false),
          Match.exhaustive,
        ),
      ),
      Match.tag("Denied", (denied) =>
        Match.value(result).pipe(
          Match.tag("Rejected", () => false),
          Match.tag("Denied", (original) => sameDenial(denied.error, original.error)),
          Match.tag("Unknown", () => false),
          Match.exhaustive,
        ),
      ),
      Match.tag("Unknown", () =>
        Match.value(result).pipe(
          Match.tag("Rejected", () => false),
          Match.tag("Denied", () => false),
          Match.tag("Unknown", () => true),
          Match.exhaustive,
        ),
      ),
      Match.exhaustive,
    );
  });

  property("refuses a Denied value the group did not declare", scenarios, (scenario) =>
    Option.isNone(
      Schema.decodeUnknownOption(unguarded)(
        // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- this literal is an invalid wire payload the schema must refuse, not an `AgentFailure` the package constructs.
        { _tag: "Denied", error: deny(scenario) },
      ),
    ),
  );
});

describe("readFailureOf", () => {
  const ReadScenario = Schema.Struct({
    kind: Schema.Literals(["api", "denial", "stranger"]),
    denial: Schema.Literals(["unauthorized", "rate-limited"]),
    reason: Schema.String,
    message: Schema.String,
    text: Schema.String,
  });

  const errorOf = (
    scenario: typeof ReadScenario.Type,
  ): AgentApiError | Unauthorized | RateLimited | string => {
    switch (scenario.kind) {
      case "api":
        return AgentApiError.make({ reason: scenario.reason, message: scenario.message });
      case "denial":
        return deny(scenario);
      default:
        return scenario.text;
    }
  };

  property(
    "agrees with the cause classifier on every decided error",
    Arbitrary.schema(ReadScenario),
    (scenario) => {
      const error = errorOf(scenario);
      const read: unknown = readFailureOf(denials, error);
      const classified: AgentFailure = classifyAgentFailure(denials, Cause.fail(error));

      if (read !== error) return false;

      return Match.value(classified).pipe(
        Match.tag("Rejected", (rejected) =>
          Schema.is(AgentApiError)(error) ? rejected.rejection.reason === error.reason : false,
        ),
        Match.tag("Denied", (denied) => read === denied.error),
        Match.tag("Unknown", () => read === error),
        Match.exhaustive,
      );
    },
  );
});

describe("denialsOf", () => {
  const tags = Arr.fromIterable(GuardedApi.group.requests.keys());

  const masks = Arbitrary.all(Arr.map(tags, () => Arbitrary.schema(Schema.Boolean)));

  property("reports each declared refusal once for the selected calls", masks, (mask) => {
    const selected = new Set(Arr.filter(tags, (_tag, index) => mask[index] === true));
    const declared = denialsOf(GuardedApi.group, selected);
    const expected = selected.size === 0 ? 0 : denials.length;

    return declared.length === expected && Arr.dedupe(declared).length === declared.length;
  });

  it("reports nothing for an Api that declares no middleware", () => {
    expect(denialsOf(AgentApi.group)).toStrictEqual([]);
  });
});
