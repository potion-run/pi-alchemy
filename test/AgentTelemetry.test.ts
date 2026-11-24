import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { configure } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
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
