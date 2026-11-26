import { createModels } from "@earendil-works/pi-ai/models";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { Agent, AgentApi, type AgentClient, type HttpEffect } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { describe, expect, it } from "vitest";
import { MemoryAgentPlatform } from "../../../src/MemoryAgentObject.ts";
import { assistantOptions } from "../src/agent.ts";

/** No model is called: the test writes an entry and reads it back. */
const Assistant = Agent.define("Assistant", assistantOptions(createModels()));

/** The same routes the deployed Worker serves. */
const options = {
  live: { path: "/api/agent/live" },
} as const;

/** Answer one client request through the Worker's forwarded `HttpEffect`. */
const objectClient = (
  fetch: HttpEffect,
): Effect.Effect<HttpClient.HttpClient, never, Scope.Scope> =>
  Effect.map(Effect.scope, (scope) =>
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);

        const response = yield* fetch.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(web),
          ),
          Effect.provideService(Scope.Scope, scope),
        );

        return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
      }).pipe(Effect.orDie),
    ),
  );

describe("cloudflare-object", () => {
  it("serves `AgentApi` at the declared route", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const conversations = yield* MemoryAgentPlatform(Assistant, options);

          const serve = AgentApi.serve(conversations, {
            conversationOf: () => "demo",
            path: "/api/agent",
          });
          const http = yield* objectClient(serve);

          const client: AgentClient = yield* AgentApi.clientHttp(
            "https://agent.test/api/agent",
          ).pipe(Effect.provideService(HttpClient.HttpClient, http));

          yield* client.conversation(ROOT_CONVERSATION_ID).submit(
            {
              type: "write",
              entry: { kind: "app.note", data: { text: "through the object" } },
            },
            { commandId: "object-write-1" },
          );

          const page = yield* client.conversation(ROOT_CONVERSATION_ID).entries();

          expect(page.items[0]?.kind).toBe("app.note");
          expect(page.items[0]?.data).toStrictEqual({ text: "through the object" });
        }),
      ),
    ) as Promise<void>);
});
