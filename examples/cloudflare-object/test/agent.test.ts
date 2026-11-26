import { createModels } from "@earendil-works/pi-ai/models";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { Agent, AgentApi, type AgentClient, type AgentClientFailure } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { MemoryAgentObject } from "../../../src/MemoryAgentObject.ts";
import { assistantOptions } from "../src/agent.ts";

/** No model is called: the test writes an entry and reads it back. */
const Assistant = Agent.define("Assistant", assistantOptions(createModels()));

/** Routes the typed client's calls into the object's own fetch, as the Worker does. */
const objectClient = (
  fetch: (request: Request) => Effect.Effect<HttpServerResponse.HttpServerResponse>,
): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const response = yield* fetch(web);

      return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
    }),
  );

describe("cloudflare-object", () => {
  it("serves `AgentApi` at the declared route", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const core = yield* MemoryAgentObject(Assistant, {
            api: { path: "/api/agent" },
            live: { path: "/api/agent/live" },
          });

          const client: AgentClient = yield* AgentApi.clientHttp(
            "https://agent.test/api/agent",
          ).pipe(Effect.provide(Layer.succeed(HttpClient.HttpClient, objectClient(core.fetch))));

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
