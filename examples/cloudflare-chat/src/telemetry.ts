import * as Telemetry from "alchemy/Telemetry";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import * as Tracer from "effect/Tracer";

/**
 * The Worker path the browser exports OTLP/JSON traces to. `src/client/telemetry.ts`
 * builds its tracer URL from the same route (it cannot import this module: this
 * one pulls in alchemy, which must stay out of the browser bundle).
 */
export const TELEMETRY_RELAY_PATH = "/api/telemetry";

/**
 * Collect the browser's spans on the app's own origin and forward each batch to
 * the deployment's configured telemetry, where the ingest credentials live, so
 * no token ever reaches the browser. With no destination configured the relay
 * accepts the batch and drops it, so the demo works without a collector.
 *
 * No middleware guards this relay because the demo has no credential: `x-chat-user` is a
 * display name, not a session. A real deployment should gate this public
 * endpoint (a session cookie or a signed client token).
 */
export const chatTelemetryRelay = Telemetry.relay({ signals: ["traces"] });

/**
 * The Worker's `env` as an Effect `ConfigProvider`. Workerd hands bindings to
 * the `fetch` handler rather than through `process.env`, and the relay reads
 * the same `ALCHEMY_OTEL_EXPORTERS` / `OTEL_EXPORTER_OTLP_*` values alchemy's
 * own exporter writes, so the provider is rebuilt from each request's `env`.
 */
export const telemetryConfigProvider = (
  env: Readonly<Record<string, unknown>>,
): ConfigProvider.ConfigProvider =>
  ConfigProvider.fromEnvRecord(
    Object.fromEntries(
      Object.entries(env).flatMap(([key, value]) =>
        typeof value === "string" ? [[key, value] as const] : [],
      ),
    ),
  );

/** The per-request context that lets the relay read this request's `env`. */
export const telemetryRequestContext = (
  env: Readonly<Record<string, unknown>>,
): Context.Context<never> =>
  Context.make(ConfigProvider.ConfigProvider, telemetryConfigProvider(env));

/** Where the agent exports its own spans: an OTLP/HTTP traces endpoint and the headers to send it. */
interface TracesDestination {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

const recordOf = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;

const bindingOf = (env: Readonly<Record<string, unknown>>, key: string): string | undefined => {
  const value = env[key];

  return typeof value === "string" && value !== "" ? value : undefined;
};

const jsonOf = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

const decodeHeaderValue = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** `key=value,key=value` with URL-encoded values, the format the OTEL header variables use. */
const otlpHeadersOf = (raw: string | undefined): Readonly<Record<string, string>> | undefined => {
  if (raw === undefined) return undefined;

  const entries = raw.split(",").flatMap((entry) => {
    const separator = entry.indexOf("=");
    const key = separator === -1 ? "" : entry.slice(0, separator).trim();

    return key === "" ? [] : [[key, decodeHeaderValue(entry.slice(separator + 1).trim())] as const];
  });

  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

const headerRecordOf = (value: unknown): Readonly<Record<string, string>> | undefined => {
  const record = recordOf(value);

  if (record === undefined) return undefined;

  const entries = Object.entries(record).flatMap(([key, entry]) =>
    typeof entry === "string" ? [[key, entry] as const] : [],
  );

  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

/** The first `traces` destination in alchemy's bound exporters list, if any. */
const alchemyTracesOf = (env: Readonly<Record<string, unknown>>): TracesDestination | undefined => {
  const raw = bindingOf(env, "ALCHEMY_OTEL_EXPORTERS");
  const parsed = raw === undefined ? undefined : jsonOf(raw);
  const marker = recordOf(parsed);
  // A `layerOtlp` destination with a secret header is bound as a packed Redacted marker.
  const list = marker?.["_tag"] === "Redacted" ? jsonOf(String(marker["value"])) : parsed;

  if (!Array.isArray(list)) return undefined;

  for (const candidate of list) {
    const traces = recordOf(recordOf(candidate)?.traces);
    const url = traces === undefined ? undefined : bindingOf(traces, "url");

    if (traces === undefined || url === undefined) continue;

    return { url, headers: headerRecordOf(traces["headers"]) };
  }

  return undefined;
};

/** The standard OTEL tracing variables, as an implicit destination like alchemy's own exporter. */
const standardTracesOf = (
  env: Readonly<Record<string, unknown>>,
): TracesDestination | undefined => {
  const endpoint = bindingOf(env, "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT");
  const base = bindingOf(env, "OTEL_EXPORTER_OTLP_ENDPOINT");
  const url = endpoint ?? (base === undefined ? undefined : `${base.replace(/\/$/, "")}/v1/traces`);

  if (url === undefined) return undefined;

  const headers =
    bindingOf(env, "OTEL_EXPORTER_OTLP_TRACES_HEADERS") ??
    bindingOf(env, "OTEL_EXPORTER_OTLP_HEADERS");

  return { url, headers: otlpHeadersOf(headers) };
};

/**
 * The agent's own OTLP tracer, or `undefined` when no traces destination is
 * configured. `agentApiHandler` merges it into the RPC server layer for the
 * handler's lifetime, so the server span and every handler run under it and the
 * browser's trace context continues through the RPC envelope into the Harness.
 * The destination is the one the relay forwards to: alchemy's bound exporters
 * list first, then the standard OTEL variables.
 */
export const agentTracing = (
  env: Readonly<Record<string, unknown>>,
): Layer.Layer<Tracer.Tracer> | undefined => {
  const destination = alchemyTracesOf(env) ?? standardTracesOf(env);

  if (destination === undefined) return undefined;

  // SAFETY: `OtlpTracer.layer` provides `Tracer.Tracer` and merges the
  // exporter's `Flusher`; its declaration names only the Flusher output.
  return OtlpTracer.layer({
    url: destination.url,
    headers: destination.headers,
    resource: { serviceName: "pi-durable-chat-agent" },
  }).pipe(
    Layer.provide(OtlpSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
  ) as unknown as Layer.Layer<Tracer.Tracer>;
};
