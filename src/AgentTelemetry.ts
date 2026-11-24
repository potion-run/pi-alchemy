import type { HarnessOptions } from "@earendil-works/pi-durable";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Tracer from "effect/Tracer";

/** The adapter type the Harness accepts; kept structural so this module adds no peer. */
type Telemetry = NonNullable<HarnessOptions["telemetry"]>;

type StartSpan = Telemetry["startSpan"];

type TelemetryOptions = Parameters<StartSpan>[0];

type TelemetrySpan = Parameters<Parameters<StartSpan>[1]>[0];

type TelemetryStatus = Parameters<TelemetrySpan["setStatus"]>[0];

type AttributeValue = NonNullable<TelemetryOptions["attributes"]>[string];

/**
 * The clock pi-durable uses for span times: wall-clock milliseconds at
 * microsecond resolution. `performance` keeps order and spacing within one
 * process; the wall clock anchors it to the trace backend's timestamps.
 */
const timestamp = (): bigint =>
  BigInt(Math.round((performance.timeOrigin + performance.now()) * 1_000_000));

const traceparent = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

const carrierOf = (span: Tracer.AnySpan) => ({
  traceparent: `00-${span.traceId}-${span.spanId}-${span.sampled ? "01" : "00"}`,
});

const parentOf = (
  // oxlint-disable-next-line enfect/prefer-option-over-null -- `TelemetryPropagation.extract` is a wire contract whose carrier is `undefined` when absent; wrapping the parameter would change the interface.
  carrier: Readonly<Record<string, string>> | undefined,
): Option.Option<Tracer.ExternalSpan> =>
  Option.flatMap(Option.fromNullishOr(carrier?.traceparent), (value) => {
    const match = traceparent.exec(value);

    if (match === null) return Option.none();

    const [, traceId, spanId, flags] = match;

    return traceId === undefined || spanId === undefined
      ? Option.none()
      : Option.some(
          Tracer.externalSpan({
            traceId,
            spanId,
            sampled: (Number.parseInt(flags ?? "00", 16) & 1) === 1,
          }),
        );
  });

const attributesOf = (
  // oxlint-disable-next-line enfect/prefer-option-over-null -- the options' attributes are an optional field by contract; an absent map is not the same as an empty one to the caller.
  values?: Readonly<Record<string, AttributeValue | undefined>>,
): ReadonlyArray<readonly [string, AttributeValue]> =>
  values === undefined
    ? []
    : Arr.flatMap(Record.toEntries(values), ([key, value]) =>
        value === undefined ? [] : [[key, value] as const],
      );

/**
 * A `TelemetryContext` over an Effect `Tracer`: every durable admission, phase,
 * and tool span pi-durable records becomes a native Effect span, so an
 * alchemy-provided tracer (`Cloudflare.Telemetry()`, `Axiom.Telemetry()`, an
 * OTLP exporter) sees the agent's work in the same waterfall as the request
 * that submitted it.
 *
 * Pass it where the host opens the Harness:
 *
 * ```typescript
 * const Assistant = Agent.define("Assistant", {
 *   models,
 *   telemetry: agentTelemetry({ tracer: yield* Tracer.Tracer, serviceName: "assistant" }),
 * });
 * ```
 *
 * `propagation` uses the W3C `traceparent` carrier, so a caller's trace joins
 * the durable run when its carrier is passed through.
 */
export interface AgentTelemetryOptions {
  /** The tracer that receives the durable spans, e.g. alchemy's `Cloudflare.Telemetry()`. */
  readonly tracer: Tracer.Tracer;
  /** Added to every span as `service.name`. */
  readonly serviceName?: string;
}

export const agentTelemetry = (options: AgentTelemetryOptions): Telemetry => {
  const parents = new WeakMap<object, Tracer.AnySpan>();

  const baseAttributes = attributesOf(
    options.serviceName === undefined ? undefined : { "service.name": options.serviceName },
  );

  const make = (parent: Option.Option<Tracer.AnySpan>): Telemetry => {
    const start = <A>(
      spanOptions: TelemetryOptions,
      callback: (span: TelemetrySpan) => A | Promise<A>,
    ): Promise<A> => {
      const span = options.tracer.span({
        name: spanOptions.name,
        parent,
        annotations: Context.empty(),
        links: [],
        startTime: timestamp(),
        kind: "internal",
        root: Option.isNone(parent),
        sampled: true,
      });

      for (const [key, value] of [...baseAttributes, ...attributesOf(spanOptions.attributes)]) {
        span.attribute(key, value);
      }

      const status = { value: Option.none<TelemetryStatus>() };

      const child = make(Option.some(span));

      const telemetrySpan: TelemetrySpan = {
        ...child,
        addLink: (link) => {
          const target = parents.get(link.context);

          if (target !== undefined) {
            span.addLinks([{ span: target, attributes: link.attributes ?? {} }]);
          }
        },
        addEvent: (name, attributes) =>
          span.event(name, timestamp(), attributes === undefined ? undefined : { ...attributes }),
        setAttributes: (attributes) => {
          for (const [key, value] of Record.toEntries(attributes)) span.attribute(key, value);
        },
        setStatus: (next) => {
          status.value = Option.some(next);
        },
      };

      parents.set(telemetrySpan, span);

      const finish = (exit: Exit.Exit<unknown, unknown>) => {
        const explicit = Option.getOrUndefined(status.value);

        if (explicit?.status === "error") {
          span.end(
            timestamp(),
            Exit.fail(explicit.error?.message ?? "The durable agent span failed."),
          );

          return;
        }

        span.end(timestamp(), exit);
      };

      return Promise.resolve()
        .then(() => callback(telemetrySpan))
        .then(
          (value) => {
            finish(Exit.succeed(value));

            return value;
          },
          // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a Promise rejection carries no typed domain value; the span only records that one happened and rethrows it unchanged.
          (error: unknown) => {
            finish(Exit.fail(error));
            throw error;
          },
        );
    };

    const telemetry: Telemetry = {
      startSpan: start,
      propagation: {
        inject: (context) => {
          const span = parents.get(context);

          return span === undefined ? undefined : carrierOf(span);
        },
        extract: (carrier) => make(parentOf(carrier)),
      },
    };

    return telemetry;
  };

  return make(Option.none());
};
