import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { AgentApi, type AgentClient, type AgentClientFailure } from "@potion.run/pi-alchemy";
import { agentWebSocketClient } from "@potion.run/pi-alchemy/AgentWebSocket";
import { evictDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";

/** Routes the RPC client's HTTP requests through the Worker, as a browser does. */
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

const withAgent = <A>(
  use: (client: AgentClient) => Effect.Effect<A, AgentClientFailure>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* AgentApi.clientHttp("https://example.com/api/agent").pipe(
          Effect.provide(workerHttpClient()),
        );

        return yield* use(client);
      }),
    ),
  );

describe("CloudflareAgentObject", () => {
  it("serves hibernating live reads across eviction", async () => {
    const response = await exports.default.fetch(
      new Request("https://example.com/api/agent/live", {
        headers: { Upgrade: "websocket" },
      }),
    );

    expect(response.status).toBe(101);

    const socket = response.webSocket;

    if (socket === null) throw new Error("the live route returned no WebSocket");

    socket.accept();

    const first = await Effect.runPromise(
      Effect.scoped(
        agentWebSocketClient("https://example.com/api/agent/live", {
          webSocketConstructor: Layer.succeed(Socket.WebSocketConstructor, () => socket),
        }).pipe(
          Effect.flatMap((client) =>
            client.Conversation.watch({ conversationId: ROOT_CONVERSATION_ID }).pipe(
              Stream.take(1),
              Stream.runHead,
            ),
          ),
        ),
      ),
    );

    expect(Option.isSome(first)).toBe(true);
    expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");

    await evictDurableObject(env.ASSISTANT.getByName("demo"));

    const reopened = await exports.default.fetch(
      new Request("https://example.com/api/agent/live", {
        headers: { Upgrade: "websocket" },
      }),
    );
    const reopenedSocket = reopened.webSocket;

    if (reopenedSocket === null) throw new Error("the live route returned no WebSocket after wake");

    reopenedSocket.accept();

    const snapshot = await Effect.runPromise(
      Effect.scoped(
        agentWebSocketClient("https://example.com/api/agent/live", {
          webSocketConstructor: Layer.succeed(Socket.WebSocketConstructor, () => reopenedSocket),
        }).pipe(
          Effect.flatMap((client) =>
            client.Conversation.watch({ conversationId: ROOT_CONVERSATION_ID }).pipe(
              Stream.take(1),
              Stream.runHead,
            ),
          ),
        ),
      ),
    );

    expect(Option.isSome(snapshot)).toBe(true);
    expect(Option.isSome(snapshot) ? snapshot.value.kind : undefined).toBe("snapshot");
  });

  it("serves AgentApi and keeps the transcript across eviction", async () => {
    await withAgent((client) =>
      client.Submit({
        conversationId: ROOT_CONVERSATION_ID,
        commandId: "object-write-1",
        draft: {
          type: "write",
          entry: { kind: "app.note", data: { text: "through the object" } },
        },
      }),
    );

    // Evict the object; the next request must reopen the host from SQLite.
    await evictDurableObject(env.ASSISTANT.getByName("demo"));

    const page = await withAgent((client) =>
      client.Entries.list({ conversationId: ROOT_CONVERSATION_ID }),
    );

    expect(page.items[0]?.kind).toBe("app.note");
    expect(page.items[0]?.data).toStrictEqual({ text: "through the object" });
  });
});
