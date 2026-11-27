import { createModels } from "@earendil-works/pi-ai/models";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as Agent from "../src/Agent.ts";
import { AgentApi, AgentApiError, type HttpEffect } from "../src/AgentApi.ts";
import { AgentConversations } from "../src/AgentConversations.ts";
import { agentRoutes } from "../src/AgentRoutes.ts";
import { agentWebSocketClient } from "../src/AgentWebSocket.ts";
import { AgentPlatformError } from "../src/Errors.ts";
import {
  MemoryAgentPlatform,
  memoryAgentSockets,
  type MemoryAgentObjectOptions,
} from "../src/MemoryAgentObject.ts";

const models = createModels();

const Assistant = Agent.define("Assistant", { models });

const options: MemoryAgentObjectOptions = { live: {} };

const withApi: MemoryAgentObjectOptions = { ...options, api: {} };

const routes = agentRoutes({
  prefix: "/api/sessions",
  pagePrefix: "/sessions",
  apiPath: "/api/agent",
  livePath: "/api/agent/live",
});

class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()(
  "Unauthorized",
  {},
) {}

// oxlint-disable-next-line effecttsgo/unstable-api-usage -- the Api's middleware is effect/rpc's service; effect is pinned exactly, so the adapter moves with it.
class Session extends RpcMiddleware.Service<Session>()("test/PlatformSession", {
  error: Unauthorized,
}) {}

const GuardedApi = AgentApi.make("GuardedApi", { middleware: [Session] });

/** Answer one client request through an `HttpEffect`, as a Worker's fetch does. */
const respond = (
  fetch: HttpEffect,
  scope: Scope.Scope,
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<HttpClientResponse.HttpClientResponse> =>
  Effect.gen(function* () {
    const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
    const absolute = new URL(web.url, "http://agent.test");
    const routed = new Request(absolute, web);

    const response = yield* fetch.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(routed)),
      Effect.provideService(Scope.Scope, scope),
    );

    return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
  }).pipe(Effect.orDie);

/** Route the typed client's calls through the platform's forwarded request. */
const platformClient = (
  fetch: HttpEffect,
): Effect.Effect<HttpClient.HttpClient, never, Scope.Scope> =>
  Effect.map(Effect.scope, (scope) => HttpClient.make((request) => respond(fetch, scope, request)));

describe("Agent platform", () => {
  it.effect("routes a public session path to the conversation's object", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const conversations = yield* MemoryAgentPlatform(Assistant, withApi);

        const forward = AgentApi.forward(conversations, {
          // The public shape names the conversation; the object never sees this prefix.
          conversationOf: (request) =>
            /\/api\/sessions\/([^/]+)/.exec(
              new URL(request.url, "http://agent.test").pathname,
            )?.[1] ?? "demo",
          pathOf: (_request, stub) => stub.path,
        });

        const http = yield* platformClient(forward);

        const client = yield* AgentApi.clientHttp(
          "http://agent.test/api/sessions/demo/api/agent",
        ).pipe(Effect.provideService(HttpClient.HttpClient, http));

        yield* client.conversation(ROOT_CONVERSATION_ID).submit(
          {
            type: "write",
            entry: { kind: "app.note", data: { text: "through the platform" } },
          },
          { commandId: "platform-write-1" },
        );

        const page = yield* client.conversation(ROOT_CONVERSATION_ID).entries();

        expect(page.items[0]?.kind).toBe("app.note");
        expect(page.items[0]?.data).toStrictEqual({ text: "through the platform" });
      }),
    ),
  );

  it.effect("serves the Api in the worker over the platform client", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const conversations = yield* MemoryAgentPlatform(Assistant, options);

        const serve = AgentApi.serve(conversations, {
          conversationOf: () => "demo",
          path: "/api/agent",
        });

        const http = yield* platformClient(serve);

        const client = yield* AgentApi.clientHttp("https://agent.test/api/agent").pipe(
          Effect.provideService(HttpClient.HttpClient, http),
        );

        yield* client.conversation(ROOT_CONVERSATION_ID).submit(
          {
            type: "write",
            entry: { kind: "app.note", data: { text: "served in the worker" } },
          },
          { commandId: "served-write-1" },
        );

        const page = yield* client.conversation(ROOT_CONVERSATION_ID).entries();

        expect(page.items[0]?.kind).toBe("app.note");
        expect(page.items[0]?.data).toStrictEqual({ text: "served in the worker" });
      }),
    ),
  );

  it.effect("runs the Api's middleware in the worker", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const conversations = yield* MemoryAgentPlatform(Assistant, options);
        const seen: Array<string> = [];

        const guard = Layer.succeed(Session, (effect, { rpc, headers }) => {
          const actor = headers["x-actor"];

          seen.push(`${rpc._tag}:${actor ?? "none"}`);

          return actor === "alice" ? effect : Effect.fail(Unauthorized.make());
        });

        const serve = AgentApi.serve(conversations, {
          conversationOf: () => "demo",
          group: GuardedApi.group,
          provide: guard,
        });

        const http = yield* platformClient(serve);

        const client = yield* GuardedApi.clientHttp("https://agent.test/api/agent").pipe(
          Effect.provideService(HttpClient.HttpClient, http),
        );

        yield* client.conversation(ROOT_CONVERSATION_ID).submit(
          {
            type: "write",
            entry: { kind: "app.note", data: { text: "guarded in the worker" } },
          },
          { commandId: "guarded-write-1", headers: { "x-actor": "alice" } },
        );

        expect(seen).toContain("Submit:alice");

        const refused = yield* client
          .conversation(ROOT_CONVERSATION_ID)
          .submit(
            { type: "write", entry: { kind: "app.note", data: { text: "refused" } } },
            { commandId: "guarded-write-2" },
          )
          .pipe(Effect.flip);

        expect(refused._tag).toBe("Unauthorized");
      }),
    ),
  );

  it.effect("forwards a live upgrade to the conversation's object", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sockets = memoryAgentSockets();

        const conversations = yield* MemoryAgentPlatform(Assistant, {
          ...options,
          sockets,
        });

        const forward = AgentApi.forward(conversations, { conversationOf: () => "demo" });

        const upgrade = new Request("https://agent.test/api/agent/live", {
          headers: { Upgrade: "websocket" },
        });

        const scope = yield* Effect.scope;

        yield* forward.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(upgrade),
          ),
          Effect.provideService(Scope.Scope, scope),
        );

        const pair = sockets.accepted()[0];

        if (pair === undefined) throw new Error("the live route accepted no in-memory socket");

        const client = yield* agentWebSocketClient("https://agent.test/api/agent/live", {
          // oxlint-disable-next-line effecttsgo/unstable-api-usage -- the in-memory pair is an effect/socket `WebSocketLike`; effect is pinned exactly, so the adapter moves with it.
          webSocketConstructor: Layer.succeed(Socket.WebSocketConstructor, () => pair.client),
        });

        const first = yield* client
          .conversation(ROOT_CONVERSATION_ID)
          .watch()
          .pipe(Stream.take(1), Stream.runHead);

        expect(Option.isSome(first)).toBe(true);
        expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");
      }),
    ),
  );

  it.effect("answers a platform transport failure with a 502", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const conversations = yield* MemoryAgentPlatform(Assistant, options);
        const stub = conversations.getByName("demo");

        const failing = {
          ...stub,
          fetch: () =>
            Effect.fail(
              AgentPlatformError.make({
                message: "The test object could not answer. Fix: retry.",
                cause: new Error("gateway"),
              }),
            ),
        };

        const scope = yield* Effect.scope;

        const response = yield* AgentApi.forward(
          { getByName: () => failing },
          { conversationOf: () => "demo" },
        ).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request("https://agent.test/api/agent")),
          ),
          Effect.provideService(Scope.Scope, scope),
        );

        expect(response.status).toBe(502);
      }),
    ),
  );

  it.effect("forwards an app-owned object route", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const conversations = yield* MemoryAgentPlatform(Assistant, {
          ...options,
          fetch: () => Effect.succeed(HttpServerResponse.text("workspace")),
        });

        const serve = AgentApi.serve(conversations, {
          conversationOf: () => "demo",
          path: "/api/agent",
          forward: (request) =>
            Str.endsWith("/api/workspace/files")(new URL(request.url, "http://worker").pathname)
              ? Option.some("/api/workspace/files")
              : Option.none(),
        });

        const scope = yield* Effect.scope;

        const response = yield* serve.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://agent.test/api/sessions/demo/api/workspace/files"),
            ),
          ),
          Effect.provideService(Scope.Scope, scope),
        );

        const body = yield* Effect.promise(() => HttpServerResponse.toWeb(response).text());

        expect(response.status).toBe(200);
        expect(body).toBe("workspace");
      }),
    ),
  );

  it.effect("keeps the public query on a forwarded app-owned route", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen: Array<string> = [];

        const conversations = yield* MemoryAgentPlatform(Assistant, {
          ...options,
          fetch: (request) => {
            seen.push(request.url);

            return Effect.succeed(HttpServerResponse.text("workspace"));
          },
        });

        const serve = AgentApi.serve(conversations, {
          routes,
        });

        const scope = yield* Effect.scope;

        const response = yield* serve.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://agent.test/api/sessions/demo/api/workspace/file?path=README.md"),
            ),
          ),
          Effect.provideService(Scope.Scope, scope),
        );

        expect(response.status).toBe(200);

        const forwarded = new URL(seen[0] ?? "http://agent.test");

        expect(forwarded.pathname).toBe("/api/workspace/file");
        expect(forwarded.search).toBe("?path=README.md");
      }),
    ),
  );

  it.effect("serves the Api at a session-prefixed public path", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const conversations = yield* MemoryAgentPlatform(Assistant, options);

        const serve = AgentApi.serve(conversations, { routes });

        const http = yield* platformClient(serve);

        const client = yield* AgentApi.clientHttp(
          "https://agent.test/api/sessions/demo/api/agent",
        ).pipe(Effect.provideService(HttpClient.HttpClient, http));

        yield* client.conversation(ROOT_CONVERSATION_ID).submit(
          {
            type: "write",
            entry: { kind: "app.note", data: { text: "through the session routes" } },
          },
          { commandId: "routes-write-1" },
        );

        const page = yield* client.conversation(ROOT_CONVERSATION_ID).entries();

        expect(page.items[0]?.kind).toBe("app.note");
        expect(page.items[0]?.data).toStrictEqual({ text: "through the session routes" });
      }),
    ),
  );

  it.effect("answers 404 outside the session prefix without naming an object", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const conversations = yield* MemoryAgentPlatform(Assistant, options);
        const named: Array<string> = [];

        const serve = AgentApi.serve(
          {
            getByName: (name, getOptions) => {
              named.push(name);

              return conversations.getByName(name, getOptions);
            },
          },
          { routes },
        );

        const scope = yield* Effect.scope;

        const response = yield* serve.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request("https://agent.test/health")),
          ),
          Effect.provideService(Scope.Scope, scope),
        );

        const body = yield* Effect.promise(() => HttpServerResponse.toWeb(response).text());

        expect(response.status).toBe(404);
        expect(body).toBe('{"error":"Not found"}');
        expect(named).toStrictEqual([]);
      }),
    ),
  );

  it.effect("answers 404 for a session segment that does not parse", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const conversations = yield* MemoryAgentPlatform(Assistant, options);
        const named: Array<string> = [];

        const serve = AgentApi.serve(
          {
            getByName: (name, getOptions) => {
              named.push(name);

              return conversations.getByName(name, getOptions);
            },
          },
          { routes },
        );

        const scope = yield* Effect.scope;

        const response = yield* serve.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request("https://agent.test/api/sessions/%ZZ/api/agent")),
          ),
          Effect.provideService(Scope.Scope, scope),
        );

        expect(response.status).toBe(404);
        expect(named).toStrictEqual([]);
      }),
    ),
  );

  it.effect("forwards the live route to the object's live path", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sockets = memoryAgentSockets();

        const conversations = yield* MemoryAgentPlatform(Assistant, { ...options, sockets });

        const serve = AgentApi.serve(conversations, { routes });

        const scope = yield* Effect.scope;

        yield* serve.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://agent.test/api/sessions/demo/api/agent/live", {
                headers: { Upgrade: "websocket" },
              }),
            ),
          ),
          Effect.provideService(Scope.Scope, scope),
        );

        expect(sockets.accepted()).toHaveLength(1);
      }),
    ),
  );

  it.effect("lets an explicit forward override the session routes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen: Array<string> = [];

        const conversations = yield* MemoryAgentPlatform(Assistant, {
          ...options,
          fetch: (request) => {
            seen.push(request.url);

            return Effect.succeed(HttpServerResponse.text("override"));
          },
        });

        const serve = AgentApi.serve(conversations, {
          routes,
          forward: () => Option.some("/api/workspace/override"),
        });

        const scope = yield* Effect.scope;

        const response = yield* serve.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://agent.test/api/sessions/demo/api/workspace/file"),
            ),
          ),
          Effect.provideService(Scope.Scope, scope),
        );

        expect(response.status).toBe(200);
        expect(new URL(seen[0] ?? "http://agent.test").pathname).toBe("/api/workspace/override");
      }),
    ),
  );

  it.effect("refuses a live upgrade before forwarding", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const conversations = yield* MemoryAgentPlatform(Assistant, options);

        const serve = AgentApi.serve(conversations, {
          conversationOf: () => "demo",
          authorizeUpgrade: () =>
            Effect.fail(
              AgentApiError.make({
                reason: "Unauthorized",
                message: "The live read needs a session. Fix: sign in first.",
              }),
            ),
        });

        const scope = yield* Effect.scope;

        const response = yield* serve.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://agent.test/api/agent/live", {
                headers: { Upgrade: "websocket" },
              }),
            ),
          ),
          Effect.provideService(Scope.Scope, scope),
        );

        expect(response.status).toBe(403);
      }),
    ),
  );

  it.effect("exposes the typed client and the root conversation on the stub", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const conversations = yield* MemoryAgentPlatform(Assistant, withApi);

        const fromLayer = yield* AgentConversations.pipe(
          Effect.provide(AgentConversations.layer(conversations)),
        );

        expect(fromLayer).toBe(conversations);

        const stub = conversations.getByName("demo");
        const client = yield* stub.client;
        const root = yield* stub.root;

        expect(root.id).toBe(ROOT_CONVERSATION_ID);

        const page = yield* client.conversation(ROOT_CONVERSATION_ID).entries();

        expect(page.items).toStrictEqual([]);
      }),
    ),
  );
});
