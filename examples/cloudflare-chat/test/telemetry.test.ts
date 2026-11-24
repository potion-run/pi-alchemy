import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { agentTelemetry } from "@potion.run/pi-alchemy";
import { ChatApi } from "../src/auth.ts";
import { env, exports } from "cloudflare:workers";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";
import { describe, expect, it } from "vitest";
import type { AgentEnv } from "../src/env.ts";
import { agentTracing } from "../src/telemetry.ts";
import worker from "../src/worker.ts";

const origin = "https://chat.example";

const OTLP_TRACES = {
  resourceSpans: [
    {
      resource: {
        attributes: [{ key: "service.name", value: { stringValue: "pi-durable-chat-web" } }],
      },
      scopeSpans: [
        {
          scope: { name: "pi-durable-chat" },
          spans: [
            {
              traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
              spanId: "00f067aa0ba902b7",
              name: "Submit",
              kind: 3,
              startTimeUnixNano: "1700000000000000000",
              endTimeUnixNano: "1700000000001000000",
            },
          ],
        },
      ],
    },
  ],
};

const relay = (path: string, init: RequestInit = {}): Promise<Response> =>
  exports.default.fetch(new Request(`${origin}${path}`, init));

const postTraces = (body: unknown = OTLP_TRACES): Promise<Response> =>
  relay("/api/telemetry/v1/traces", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/**
 * Runs the worker's own entry with an extra binding, as a deployment's `env`
 * would carry it. `exports.default.fetch` always gets the static test bindings,
 * so a destination can only be injected by calling the entry directly.
 */
const inEnv = <A>(
  bindings: Readonly<Record<string, string>>,
  run: (env: AgentEnv) => Promise<A>,
): Promise<A> => run({ ...env, ...bindings });

type ForwardedBatch = { readonly url: string; readonly headers: Headers; readonly body: string };

const originalFetch = globalThis.fetch;
let collectBatch: ((request: Request) => Response | Promise<Response>) | undefined;

// Installed at module scope, before the first outbound Effect request in this
// isolate: `FetchHttpClient` reads its `Fetch` default once and caches it, so a
// later patch would never reach the relay.
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  if (collectBatch === undefined) return originalFetch(input, init);

  return Promise.resolve(collectBatch(new Request(input as RequestInfo, init)));
}) as typeof fetch;

/** Routes the RPC client's HTTP requests through the Worker, as the browser does. */
const workerHttpClient = (): Layer.Layer<HttpClient.HttpClient> =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
        const response = yield* Effect.promise(() => exports.default.fetch(web));

        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );

/** Runs one span under the given tracer and returns the batches it exported. */
const exportedBy = async (
  tracing: Layer.Layer<Tracer.Tracer>,
): Promise<readonly ForwardedBatch[]> => {
  const forwarded: ForwardedBatch[] = [];

  collectBatch = async (request) => {
    forwarded.push({ url: request.url, headers: request.headers, body: await request.text() });
    return new Response(null, { status: 202 });
  };

  try {
    // `Effect.provide` builds the tracer's scope around this effect, so closing
    // it flushes the batch instead of waiting for the export interval.
    await Effect.runPromise(
      Effect.void.pipe(Effect.withSpan("agent.submit"), Effect.provide(tracing)),
    );
  } finally {
    collectBatch = undefined;
  }

  return forwarded;
};

describe("agentTracing", () => {
  it("is absent when no traces destination is configured", () => {
    expect(agentTracing({})).toBeUndefined();
  });

  it("exports to the destination in ALCHEMY_OTEL_EXPORTERS", async () => {
    const tracing = agentTracing({
      ALCHEMY_OTEL_EXPORTERS: JSON.stringify([
        {
          traces: {
            url: "https://collector.invalid/v1/traces",
            headers: { "x-otel-token": "alchemy-token" },
          },
        },
      ]),
    });

    if (tracing === undefined) throw new Error("ALCHEMY_OTEL_EXPORTERS produced no tracer");

    const forwarded = await exportedBy(tracing);

    expect(forwarded.length).toBeGreaterThan(0);
    expect(forwarded[0]?.url).toBe("https://collector.invalid/v1/traces");
    expect(forwarded[0]?.headers.get("x-otel-token")).toBe("alchemy-token");
  });

  it("provides the tracer the durable adapter records through", async () => {
    const tracing = agentTracing({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.invalid/v1/traces",
    });

    if (tracing === undefined) throw new Error("the test destination produced no tracer");

    const forwarded: ForwardedBatch[] = [];

    collectBatch = async (request) => {
      forwarded.push({ url: request.url, headers: request.headers, body: await request.text() });
      return new Response(null, { status: 202 });
    };

    const scope = Scope.makeUnsafe();

    try {
      const context = await Effect.runPromise(Layer.buildWithScope(tracing, scope));
      const tracer = Context.get(context, Tracer.Tracer);
      const telemetry = agentTelemetry({ tracer, serviceName: "pi-durable-chat-agent" });

      await telemetry.startSpan(
        { name: "pi.durable.submit", attributes: { "submission.type": "write" } },
        () => Promise.resolve(undefined),
      );

      await Effect.runPromise(Scope.close(scope, Exit.void));
    } finally {
      collectBatch = undefined;
    }

    expect(forwarded.length).toBeGreaterThan(0);
    expect(forwarded[0]?.body).toContain("pi.durable.submit");
  });

  it("falls back to the standard OTLP endpoint and headers", async () => {
    const tracing = agentTracing({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.invalid",
      OTEL_EXPORTER_OTLP_HEADERS: "x-otel-token=standard-token",
    });

    if (tracing === undefined) throw new Error("OTEL_EXPORTER_OTLP_ENDPOINT produced no tracer");

    const forwarded = await exportedBy(tracing);

    expect(forwarded[0]?.url).toBe("https://collector.invalid/v1/traces");
    expect(forwarded[0]?.headers.get("x-otel-token")).toBe("standard-token");
  });
});

describe("telemetry relay", () => {
  it("accepts a browser batch and drops it when no destination is configured", async () => {
    const response = await postTraces();

    expect(response.status).toBe(200);
  });

  it("rejects a non-POST with 405", async () => {
    const response = await relay("/api/telemetry/v1/traces", { method: "GET" });

    expect(response.status).toBe(405);
  });

  it("rejects a signal it does not relay with 404", async () => {
    const response = await relay("/api/telemetry/v1/logs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ resourceLogs: [] }),
    });

    expect(response.status).toBe(404);
  });

  it("rejects a batch over the size limit with 413", async () => {
    const response = await postTraces({ resourceSpans: [], padding: " ".repeat(1_048_576) });

    expect(response.status).toBe(413);
  });

  it("forwards a batch to the configured destination with its headers and body intact", async () => {
    const forwarded: ForwardedBatch[] = [];

    collectBatch = async (request) => {
      forwarded.push({ url: request.url, headers: request.headers, body: await request.text() });
      return new Response(null, { status: 202 });
    };

    try {
      const response = await inEnv(
        {
          ALCHEMY_OTEL_EXPORTERS: JSON.stringify([
            {
              traces: {
                url: "https://collector.invalid/v1/traces",
                headers: { "x-otel-token": "demo-ingest-token" },
              },
            },
          ]),
        },
        (telemetryEnv) =>
          worker.fetch(
            new Request(`${origin}/api/telemetry/v1/traces`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(OTLP_TRACES),
            }),
            telemetryEnv,
          ),
      );

      expect(response.status).toBe(200);
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0]?.url).toBe("https://collector.invalid/v1/traces");
      expect(forwarded[0]?.headers.get("x-otel-token")).toBe("demo-ingest-token");
      expect(JSON.parse(forwarded[0]?.body ?? "{}")).toEqual(OTLP_TRACES);
    } finally {
      collectBatch = undefined;
    }
  });

  it("still serves session creation and the AgentApi after the telemetry branch", async () => {
    const created = await exports.default.fetch(
      new Request(`${origin}/api/sessions`, { method: "POST" }),
    );
    expect(created.status).toBe(201);

    const { sessionId } = (await created.json()) as { sessionId: string };

    const conversations = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* ChatApi.clientHttp(
            `${origin}/api/sessions/${sessionId}/api/agent`,
          ).pipe(Effect.provide(workerHttpClient()));

          return yield* client.Conversations.list({ headers: { "x-chat-user": "Telemetry" } });
        }),
      ),
    );

    expect(conversations.map((conversation) => conversation.id)).toContain(ROOT_CONVERSATION_ID);
  });
});
