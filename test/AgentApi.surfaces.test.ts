/* oxlint-disable effecttsgo/unstable-api-usage -- this suite reads the published group's RPC schemas to pin the one-shot surface; effect is pinned exactly. */
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import {
  AgentApi,
  AgentApiStreamTags,
  AgentOneShotTags,
  agentHeadersOf,
  agentRpcOf,
  isAgentOneShotTag,
  selectedAgentCalls,
  type AgentApiTag,
  type FetcherLike,
  type HttpEffect,
} from "../src/AgentApi.ts";
import { AgentApiConfigError } from "../src/Errors.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable } from "../src/PiDurable.ts";

const models = createModels();

/**
 * Answer one client request through an `HttpEffect`, the way a host's `fetch`
 * bridge does. The scope that built the server is supplied explicitly because
 * `HttpClient`'s callback must return an effect that needs nothing.
 */
const respond = (
  fetch: HttpEffect,
  scope: Scope.Scope,
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<HttpClientResponse.HttpClientResponse> =>
  Effect.gen(function* () {
    const web = yield* HttpClientRequest.toWeb(request);

    const response = yield* fetch.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(web)),
      Effect.provideService(Scope.Scope, scope),
    );

    return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
  }).pipe(Effect.orDie);

/** Route a typed client's calls into the `HttpEffect`, as a Worker's `fetch` does. */
const effectClient = (
  fetch: HttpEffect,
): Effect.Effect<HttpClient.HttpClient, never, Scope.Scope> =>
  Effect.map(Effect.scope, (scope) => HttpClient.make((request) => respond(fetch, scope, request)));

/** A service binding that records each request it forwards to the `HttpEffect`. */
const recordingFetcher = (
  fetch: HttpEffect,
  routed: Array<string>,
): Effect.Effect<FetcherLike, never, Scope.Scope> =>
  Effect.map(Effect.scope, (scope) => ({
    fetch: (request) => {
      routed.push(request.url);

      return respond(fetch, scope, request);
    },
  }));

describe("AgentApi.fetch", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("serves a write and its read through an HttpEffect", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const fetch = yield* AgentApi.fetch(agent);
          const http = yield* effectClient(fetch);

          const client = yield* Effect.provideService(
            AgentApi.clientHttp("http://agent.test/api/agent"),
            HttpClient.HttpClient,
            http,
          );

          yield* client.conversation(agent.conversationId).submit(
            {
              type: "write",
              entry: { kind: "app.note", data: { text: "through fetch" } },
            },
            { commandId: "fetch-write-1" },
          );

          const page = yield* client.conversation(agent.conversationId).entries();

          expect(page.items[0]?.kind).toBe("app.note");
          expect(page.items[0]?.data).toStrictEqual({ text: "through fetch" });
        }),
      ),
    );
  });
});

describe("AgentApi.clientFetcher", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("reaches the agent through a service binding, with no URL", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const fetch = yield* AgentApi.fetch(agent, { path: "/api/chat" });
          const routed: Array<string> = [];
          const fetcher = yield* recordingFetcher(fetch, routed);

          const client = yield* AgentApi.clientFetcher(fetcher, { path: "/api/chat" });

          const page = yield* client.conversation(agent.conversationId).entries();

          expect(page.items).toStrictEqual([]);
          expect(routed).toHaveLength(1);
          expect(routed[0]).toContain("/api/chat");
        }),
      ),
    );
  });
});

describe("AgentApi.Client", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("reads one client from the context layerClientInProcess builds", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const context = yield* Layer.build(AgentApi.layerClientInProcess(agent));
          const client = Context.get(context, AgentApi.Client);

          yield* client.conversation(agent.conversationId).submit({
            type: "write",
            entry: { kind: "app.note", data: { text: "from the service" } },
          });

          const page = yield* client.conversation(agent.conversationId).entries();

          expect(page.items[0]?.data).toStrictEqual({ text: "from the service" });
        }),
      ),
    );
  });
});

// --------------------------------------------------------- one-shot surface

const groupCalls = Array.from(AgentApi.group.requests.values());

const groupTagsWith = (stream: boolean): ReadonlyArray<string> =>
  Arr.map(
    Arr.filter(groupCalls, (rpc) => RpcSchema.isStreamSchema(rpc.successSchema) === stream),
    (rpc) => rpc._tag,
  );

/** The `AgentApiConfigError` a construction refused with, without asserting its wording. */
const failureOf = (run: () => void): AgentApiConfigError => {
  try {
    run();
  } catch (cause) {
    if (Schema.is(AgentApiConfigError)(cause)) return cause;

    throw cause;
  }

  throw new Error("The surface accepted an expose list it cannot publish");
};

describe("AgentApi one-shot surface", () => {
  it("derives the one-shot tags from the published group, not a second list", () => {
    expect(AgentOneShotTags).toStrictEqual(groupTagsWith(false));
    expect([...AgentApiStreamTags]).toStrictEqual(groupTagsWith(true));
  });

  it("agrees with isAgentOneShotTag for every published tag and an unknown one", () => {
    for (const rpc of groupCalls) {
      expect(isAgentOneShotTag(rpc._tag)).toBe(!RpcSchema.isStreamSchema(rpc.successSchema));
    }

    expect(isAgentOneShotTag("NotACall")).toBe(false);
  });

  it("returns the published RPC for a held tag and nothing for an unknown one", () => {
    expect(agentRpcOf("Submit")).toBe(AgentApi.group.requests.get("Submit"));
    // SAFETY: the suite passes a tag the group does not hold, which is the miss under test.
    expect(agentRpcOf("NotACall" as AgentApiTag)).toBeUndefined();
  });

  it("selects the exposed one-shot calls in the caller's order", () => {
    const selected = selectedAgentCalls("CLI", "It publishes only calls that return once", [
      "Entries.list",
      "Submit",
    ]);

    expect(Arr.map(selected, (rpc) => rpc._tag)).toStrictEqual(["Entries.list", "Submit"]);
  });

  it("reports a stream tag and an unknown tag instead of publishing them", () => {
    const stream = failureOf(() =>
      selectedAgentCalls("MCP server", "An MCP tool returns once", ["Activity.watch"]),
    );

    expect(stream._tag).toBe("AgentApiConfigError");

    const unknown = failureOf(() =>
      selectedAgentCalls("CLI", "It publishes only calls that return once", [
        // SAFETY: the suite passes a tag the group does not hold, which is the unknown under test.
        "NotACall" as AgentApiTag,
      ]),
    );

    expect(unknown._tag).toBe("AgentApiConfigError");

    const both = failureOf(() =>
      selectedAgentCalls("CLI", "It publishes only calls that return once", [
        "Activity.watch",
        // SAFETY: the suite passes a tag the group does not hold, which is the unknown under test.
        "NotACall" as AgentApiTag,
      ]),
    );

    expect(String(both.cause)).toContain("Activity.watch");
    expect(String(both.cause)).toContain("NotACall");
  });

  it.effect("resolves a header thunk, plain or effectful, to the call's headers", () =>
    Effect.gen(function* () {
      const absent = yield* agentHeadersOf(undefined);
      const plain = yield* agentHeadersOf({ authorization: "Bearer plain" });
      const effectful = yield* agentHeadersOf(Effect.succeed({ authorization: "Bearer effect" }));

      expect(absent).toBeUndefined();
      expect(plain).toStrictEqual({ authorization: "Bearer plain" });
      expect(effectful).toStrictEqual({ authorization: "Bearer effect" });
    }),
  );
});
