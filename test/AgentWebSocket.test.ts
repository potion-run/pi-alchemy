import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { AgentApi, agentHybridClient, type HttpEffect } from "../src/AgentApi.ts";
import {
  agentSocketUrl,
  agentWebSocketClient,
  agentWebSocketHandler,
} from "../src/AgentWebSocket.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable } from "../src/PiDurable.ts";
import { apiConformance } from "./fixtures/ApiConformance.ts";
import { constructorOf, linkedConnections } from "./fixtures/WebSocketPair.ts";

const models = createModels();

const PATH = "/api/agent/live";

/** Routes one client request through an HttpEffect, recording the route it used. */
const recordingClient = (
  fetch: HttpEffect,
  routes: Array<string>,
  scope: Scope.Scope,
): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      routes.push(request.url);

      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);

      const response = yield* fetch.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(web)),
        Effect.provideService(Scope.Scope, scope),
      );

      return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
    }).pipe(Effect.orDie),
  );

describe("agentWebSocket", () => {
  it.layer(MemoryHost(), { buildPerTest: true, excludeTestServices: true })((it) => {
    it.effect("rejects a plain request with 426, and an upgrade it cannot serve with 501", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler, dispose } = agentWebSocketHandler(agent, { path: PATH });

        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const plain = yield* Effect.promise(() => handler(new Request(`http://test${PATH}`)));

        expect(plain.status).toBe(426);
        expect(plain.headers.get("upgrade")).toBe("websocket");

        const upgrade = yield* Effect.promise(() =>
          handler(new Request(`http://test${PATH}`, { headers: { Upgrade: "websocket" } })),
        );

        expect(upgrade.status).toBe(501);
      }),
    );

    it.effect("sends one-shot calls over HTTP and live reads over the socket", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const routes: Array<string> = [];

          const scope = yield* Effect.scope;

          const served = yield* AgentApi.fetch(agent);

          const http = yield* AgentApi.clientHttp("http://test/api/agent").pipe(
            Effect.provideService(HttpClient.HttpClient, recordingClient(served, routes, scope)),
          );

          const clients = yield* linkedConnections(agent, 1);

          const live = yield* agentWebSocketClient("http://test/api/agent/live", {
            webSocketConstructor: constructorOf(clients),
          });

          const client = agentHybridClient(http, live);

          yield* client.conversation(agent.conversationId).submit(
            {
              type: "write",
              entry: { kind: "app.note", data: { text: "hybrid write" } },
            },
            { commandId: "hybrid-write" },
          );

          expect(routes).toHaveLength(1);

          const first = yield* client
            .conversation(agent.conversationId)
            .watch()
            .pipe(Stream.take(1), Stream.runHead);

          expect(Option.isSome(first)).toBe(true);
          expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");
          expect(routes).toHaveLength(1);

          const page = yield* client.conversation(agent.conversationId).entries();

          expect(page.items[0]?.kind).toBe("app.note");
          expect(routes).toHaveLength(2);
        }),
      ),
    );

    it.effect("streams a snapshot first over a socket, and calls ride the same socket", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const clients = yield* linkedConnections(agent, 1);

          const client = yield* agentWebSocketClient("http://test/api/agent/live", {
            webSocketConstructor: constructorOf(clients),
          });

          const accepted = yield* client.conversation(agent.conversationId).submit(
            {
              type: "write",
              entry: { kind: "app.note", data: { text: "pushed over a socket" } },
            },
            { commandId: "websocket-write" },
          );

          expect(accepted.conversationId).toBe(agent.conversationId);

          const first = yield* client
            .conversation(agent.conversationId)
            .watch()
            .pipe(Stream.take(1), Stream.runHead);

          expect(Option.isSome(first)).toBe(true);
          expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");

          const entries = yield* client.conversation(agent.conversationId).entries();

          expect(entries.items[0]?.kind).toBe("app.note");
          expect(entries.items[0]?.data).toStrictEqual({ text: "pushed over a socket" });
        }),
      ),
    );

    for (const testCase of apiConformance()) {
      it.effect(`over a socket: ${testCase.name}`, () =>
        Effect.scoped(
          Effect.gen(function* () {
            const agent = yield* PiDurable({ models });
            // The RPC client dials again when it reconnects, so leave spare pairs.
            const clients = yield* linkedConnections(agent, 4);

            const client = yield* agentWebSocketClient("http://test/api/agent/live", {
              webSocketConstructor: constructorOf(clients),
            });

            yield* testCase.run({ client, root: agent.conversationId });
          }),
        ),
      );
    }
  });
});

describe("agentSocketUrl", () => {
  it("resolves a relative route and converts an absolute HTTP URL", () => {
    expect(agentSocketUrl("/api/agent/live")).toBe("ws://localhost/api/agent/live");
    expect(agentSocketUrl("https://app.test/api/agent/live")).toBe("wss://app.test/api/agent/live");
    expect(agentSocketUrl("http://app.test/api/agent/live")).toBe("ws://app.test/api/agent/live");
    expect(agentSocketUrl("wss://app.test/api/agent/live")).toBe("wss://app.test/api/agent/live");
  });
});
