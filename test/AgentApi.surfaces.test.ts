import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { AgentApi, type FetcherLike, type HttpEffect } from "../src/AgentApi.ts";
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
