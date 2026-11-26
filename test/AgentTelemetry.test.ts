// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { configure } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as S from "effect/String";
import * as Tracer from "effect/Tracer";
import { Agent, agentTelemetry, MemoryHost, PiDurable } from "../src/index.ts";

const recordingTracer = () => {
  const spans: Tracer.NativeSpan[] = [];

  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);

      return span;
    },
  });

  return { spans, tracer };
};

const attributeOf = (span: Tracer.NativeSpan, key: string) => span.attributes.get(key);

const spanAt = (spans: ReadonlyArray<Tracer.NativeSpan>, index: number) =>
  Option.getOrThrow(Arr.get(spans, index));

describe("agentTelemetry", () => {
  it.effect("records a span, its attributes, events, and a traceparent parent", () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer();
      const telemetry = agentTelemetry({ tracer, serviceName: "agent-test" });

      const carrier = yield* Effect.promise(() =>
        telemetry.startSpan(
          { name: "pi.durable.submit", attributes: { "submission.type": "write" } },
          (span) => {
            span.setAttributes({ "conversation.id": 7 });
            span.addEvent("pi.durable.submission", { status: "done" });

            return Promise.resolve(span.propagation?.inject(span));
          },
        ),
      );

      const submit = spanAt(spans, 0);

      expect(spans).toHaveLength(1);
      expect(submit.name).toBe("pi.durable.submit");
      expect(attributeOf(submit, "service.name")).toBe("agent-test");
      expect(attributeOf(submit, "submission.type")).toBe("write");
      expect(attributeOf(submit, "conversation.id")).toBe(7);
      expect(Arr.map(submit.events, ([name]) => name)).toStrictEqual(["pi.durable.submission"]);
      expect(submit.status._tag).toBe("Ended");

      const parent = Option.getOrThrow(Option.fromNullishOr(carrier));

      expect(parent.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

      const downstream = Option.getOrThrow(
        Option.fromNullishOr(telemetry.propagation?.extract(parent)),
      );

      yield* Effect.promise(() => downstream.startSpan({ name: "child" }, () => undefined));

      const childParent = Option.getOrThrow(spanAt(spans, 1).parent);

      expect(childParent.traceId).toBe(submit.traceId);
    }),
  );

  it.effect("gives the Harness a tracer span for a durable input admission", () =>
    Effect.gen(function* () {
      const faux = fauxProvider();
      faux.setResponses([fauxAssistantMessage([fauxText("traced answer")])]);

      const storyModels = createModels();
      storyModels.setProvider(faux.provider);

      const { spans, tracer } = recordingTracer();

      const Assistant = Agent.define("Telemetry", {
        models: storyModels,
        telemetry: agentTelemetry({ tracer, serviceName: "agent-test" }),
        conversationCreated: (tx, conversation) =>
          configure(tx, conversation.id, { model: { provider: "faux", modelId: "faux-1" } }),
      });

      const agent = yield* PiDurable(Assistant);
      const submission = yield* agent.submit({ type: "input", content: "trace me" });

      yield* agent.wait(submission);

      const submit = Option.getOrThrow(
        Arr.findFirst(spans, (span) => span.name === "pi.durable.submit"),
      );

      expect(attributeOf(submit, "service.name")).toBe("agent-test");
      expect(attributeOf(submit, "submission.type")).toBe("input");
      expect(submit.status._tag).toBe("Ended");
    }).pipe(Effect.provide(MemoryHost())),
  );

  it.effect("marks a span with an explicit error status as failed", () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer();
      const telemetry = agentTelemetry({ tracer });

      yield* Effect.promise(() =>
        telemetry.startSpan({ name: "failing" }, (span) => {
          span.setStatus({ status: "error", error: { name: "Test", message: "expected" } });

          return Promise.resolve(undefined);
        }),
      );

      const status = spanAt(spans, 0).status;

      expect(status._tag).toBe("Ended");

      if (!Predicate.isTagged(status, "Ended")) throw new Error("the span did not end");

      expect(Exit.isFailure(status.exit)).toBe(true);
    }),
  );
});

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A) => boolean | Effect.Effect<boolean>,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 100, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

/** A W3C `traceparent`: version 00, 32-digit trace id, 16-digit span id, 2-digit flags. */
const traceparent = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

const hex = (length: number) =>
  Arbitrary.array(Arbitrary.schema(Schema.Literals(["0", "1", "9", "a", "b", "f"])), {
    minLength: length,
    maxLength: length,
  }).pipe(Arbitrary.map((digits) => Arr.join(digits, "")));

const carrier = Arbitrary.all({
  traceId: hex(32),
  spanId: hex(16),
  flags: Arbitrary.schema(Schema.Literals(["00", "01", "02", "ff", "3c"])),
}).pipe(
  Arbitrary.map(({ traceId, spanId, flags }) => ({
    traceId,
    spanId,
    sampled: (Number.parseInt(flags, 16) & 1) === 1,
    text: `00-${traceId}-${spanId}-${flags}`,
  })),
);

/** Every child span the extraction built, so the parent it attached is observable. */
const childParent = (carrierText: string) =>
  Effect.gen(function* () {
    const { spans, tracer } = recordingTracer();

    const downstream = agentTelemetry({ tracer }).propagation?.extract({
      traceparent: carrierText,
    });

    if (downstream === undefined) return undefined;

    yield* Effect.promise(() => downstream.startSpan({ name: "child" }, () => undefined));

    return spanAt(spans, 0);
  });

describe("agentTelemetry propagation", () => {
  property("extracts the trace, span, and sampling a valid carrier names", carrier, (value) =>
    Effect.gen(function* () {
      const child = yield* childParent(value.text);

      if (child === undefined) return false;

      return Option.match(child.parent, {
        onNone: () => false,
        onSome: (parent) =>
          parent.traceId === value.traceId &&
          parent.spanId === value.spanId &&
          parent.sampled === value.sampled,
      });
    }),
  );

  property(
    "injects a carrier that names the span it came from",
    Arbitrary.schema(Schema.String),
    (name) =>
      Effect.gen(function* () {
        const { spans, tracer } = recordingTracer();
        const telemetry = agentTelemetry({ tracer });

        const injected = yield* Effect.promise(() =>
          telemetry.startSpan({ name }, (span) => Promise.resolve(span.propagation?.inject(span))),
        );

        const span = spanAt(spans, 0);
        const match = traceparent.exec(injected?.traceparent ?? "");

        return match !== null && match[1] === span.traceId && match[2] === span.spanId;
      }),
  );

  const corruption = Arbitrary.schema(
    Schema.Literals([
      "valid",
      "version",
      "uppercase",
      "short-trace",
      "long-span",
      "suffix",
      "prefix",
      "no-flags",
      "wrong-separators",
    ]),
  );

  const candidate = Arbitrary.all({ carrier, corruption }).pipe(
    Arbitrary.map(({ carrier, corruption: kind }) => {
      switch (kind) {
        case "version":
          return `01-${S.slice(3)(carrier.text)}`;
        case "uppercase":
          return S.toUpperCase(carrier.text);
        case "short-trace":
          return `00-${S.slice(1)(carrier.traceId)}-${carrier.spanId}-01`;
        case "long-span":
          return `00-${carrier.traceId}-${carrier.spanId}0-01`;
        case "suffix":
          return `${carrier.text}-00`;
        case "prefix":
          return `x${carrier.text}`;
        case "no-flags":
          return S.slice(0, -3)(carrier.text);
        case "wrong-separators":
          return S.replaceAll("-", "_")(carrier.text);
        default:
          return carrier.text;
      }
    }),
  );

  property("recognizes exactly the carriers the W3C grammar names", candidate, (text) =>
    Effect.gen(function* () {
      const child = yield* childParent(text);

      if (child === undefined) return false;

      const match = traceparent.exec(text);

      if (Option.isSome(child.parent) !== (match !== null)) return false;

      if (match === null) return true;

      const [, traceId, spanId, flags] = match;
      const parent = Option.getOrThrow(child.parent);

      return (
        parent.traceId === traceId &&
        parent.spanId === spanId &&
        parent.sampled === ((Number.parseInt(flags ?? "00", 16) & 1) === 1)
      );
    }),
  );
});
