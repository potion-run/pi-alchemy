import { createModels } from "@earendil-works/pi-ai/models";
/* oxlint-disable effecttsgo/unstable-api-usage -- the test supplies effect/socket's constructor to dial the in-memory pair the object accepted; effect is pinned exactly. */
import type { SessionEnd } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as Agent from "../src/Agent.ts";
import { AgentApi } from "../src/AgentApi.ts";
import type { AgentObjectCore } from "../src/AgentObject.ts";
import { agentWebSocketClient } from "../src/AgentWebSocket.ts";
import { MemoryAgentObject, memoryAgentSockets } from "../src/MemoryAgentObject.ts";

const models = createModels();

const Assistant = Agent.define("Assistant", { models });

const API_PATH = "/api/agent";

const LIVE_PATH = "/api/agent/live";

/** Routes the typed client's requests into the object's own fetch, so the object's route is what runs. */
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

/** The core returns `HttpServerResponse`; read it as the web response a platform edge returns. */
const fetchWeb = (core: AgentObjectCore, request: Request) =>
  Effect.map(core.fetch(request), HttpServerResponse.toWeb);

const upgradeRequest = () =>
  new Request(`https://agent.test${LIVE_PATH}`, { headers: { Upgrade: "websocket" } });

describe("MemoryAgentObject", () => {
  it.effect(
    "serves `AgentApi` at the api path, the app's fetch elsewhere, and 404 for the rest",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const core = yield* MemoryAgentObject(Assistant, {
            api: { path: API_PATH },
            fetch: (request) =>
              Effect.succeed(
                HttpServerResponse.jsonUnsafe({ path: new URL(request.url).pathname }),
              ),
          });

          const client = yield* AgentApi.clientHttp("http://test/api/agent").pipe(
            Effect.provideService(HttpClient.HttpClient, objectClient(core.fetch)),
          );

          const listed = yield* client.conversation(core.session.agent.conversationId).entries();

          expect(listed.items).toStrictEqual([]);

          const app = yield* fetchWeb(core, new Request("https://agent.test/health"));
          const body = yield* Effect.promise(() => app.json());

          expect(body).toStrictEqual({ path: "/health" });

          const bare = yield* MemoryAgentObject(Assistant, { api: { path: API_PATH } });
          const missing = yield* fetchWeb(bare, new Request("https://agent.test/nowhere"));

          expect(missing.status).toBe(404);
        }),
      ),
  );

  it.effect("accepts a live socket and streams a `Conversation.watch` frame", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sockets = memoryAgentSockets();

        const core = yield* MemoryAgentObject(Assistant, {
          sockets,
          live: { path: LIVE_PATH },
        });

        const response = yield* fetchWeb(core, upgradeRequest());

        expect(response.status).toBe(200);

        const pair = sockets.accepted()[0];

        if (pair === undefined) throw new Error("the live route accepted no in-memory socket");

        const client = yield* agentWebSocketClient(`https://agent.test${LIVE_PATH}`, {
          webSocketConstructor: Layer.succeed(Socket.WebSocketConstructor, () => pair.client),
        });

        const first = yield* client
          .conversation(core.session.agent.conversationId)
          .watch()
          .pipe(Stream.take(1), Stream.runHead);

        expect(Option.isSome(first)).toBe(true);
        expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");
      }),
    ),
  );

  it.effect("exposes the conversation's environment", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // SAFETY: the test asserts identity; no file or process method is called.
        const env = {} as ExecutionEnv;
        const WithEnv = Agent.define("WithEnv", { models: Agent.script([]), env: () => env });
        const core = yield* MemoryAgentObject(WithEnv, {});

        const opened = yield* core.session.environment;

        expect(Option.isSome(opened)).toBe(true);
        expect(Option.getOrThrow(opened)).toBe(env);
      }),
    ),
  );

  it.effect("calls `onHarnessClosed` instead of resetting when the Harness ends", () =>
    Effect.gen(function* () {
      const ends: Array<SessionEnd> = [];
      const reported = Deferred.makeUnsafe<void>();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const core = yield* MemoryAgentObject(Assistant, {
            onHarnessClosed: (end) => {
              ends.push(end);
              Deferred.doneUnsafe(reported, Effect.void);
            },
          });

          yield* Effect.exit(core.session.agent.close);

          yield* Deferred.await(reported);
        }),
      );

      expect(Arr.map(ends, (end) => end.kind)).toStrictEqual(["closed"]);
    }),
  );
});
