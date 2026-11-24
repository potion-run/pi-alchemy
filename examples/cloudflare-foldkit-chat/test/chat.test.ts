/* oxlint-disable effecttsgo/unstable-api-usage -- the Workerd suite drives the published RPC surface, whose effect/http and effect/rpc types are pinned exactly. */
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { evictDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import { Chat, ChatApi } from "../src/client/api.ts";
import { Message, init, subscriptions, update } from "../src/client/main.ts";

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

const clientOf = () =>
  ChatApi.layerClientHttp("https://example.com/api/agent").pipe(Layer.provide(workerHttpClient()));

const note = (text: string) =>
  ({ type: "write", entry: { kind: "app.note", data: { text } } }) as const;

describe("Cloudflare Foldkit chat", () => {
  it("serves the Foldkit command through the Worker and keeps the note across eviction", async () => {
    const result = await Effect.runPromise(
      Chat.Submit({
        conversationId: ROOT_CONVERSATION_ID,
        draft: note("through the Worker"),
        commandId: "foldkit:0",
      }).effect.pipe(Effect.provide(clientOf())),
    );

    expect(result).toMatchObject({ _tag: "SucceededSubmit" });

    await evictDurableObject(env.SESSIONS.getByName("demo"));

    const page = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* ChatApi.clientHttp("https://example.com/api/agent").pipe(
            Effect.provide(workerHttpClient()),
          );

          return yield* client.conversation(ROOT_CONVERSATION_ID).entries();
        }),
      ),
    );

    expect(page.items[0]?.kind).toBe("app.note");
    expect(page.items[0]?.data).toStrictEqual({ text: "through the Worker" });
  });

  it("folds the conversation subscription into the app's view", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const layer = clientOf();
          const queue = yield* Queue.unbounded<Message>();

          const fiber = yield* subscriptions.conversation
            .dependenciesToStream({ conversationId: ROOT_CONVERSATION_ID, isEnabled: true })
            .pipe(
              Stream.runForEach((message) => Queue.offer(queue, message).pipe(Effect.asVoid)),
              Effect.provide(layer),
              Effect.forkChild,
            );

          const first = yield* Queue.take(queue);

          const submitted = yield* Chat.Submit({
            conversationId: ROOT_CONVERSATION_ID,
            draft: note("from the live view"),
            commandId: "foldkit:1",
          }).effect.pipe(Effect.provide(layer));

          const second = yield* Queue.take(queue).pipe(Effect.timeout("5 seconds"));

          yield* Fiber.interrupt(fiber);

          return { first, submitted, second };
        }),
      ),
    );

    expect(Predicate.isTagged(result.first, "ReceivedConversation")).toBe(true);
    expect(Predicate.isTagged(result.submitted, "SucceededSubmit")).toBe(true);
    expect(Predicate.isTagged(result.second, "ReceivedConversation")).toBe(true);
    expect(
      Predicate.isTagged(result.second, "ReceivedConversation")
        ? Arr.some(result.second.view.entries, (entry) => entry.kind === "app.note")
        : false,
    ).toBe(true);
  });

  it("allocates a command id and turns the draft into a write command", () => {
    const model = init({ session: "test" }).model;
    const typed = update(model, Message.UpdatedDraft({ value: "hello" }));
    const sent = update(typed.model, Message.SubmittedDraft());
    const command = sent.commands?.[0];

    expect(command?.name).toBe("Submit");
    expect(command?.args).toMatchObject({
      commandId: "test:0",
      draft: { type: "write", entry: { kind: "app.note", data: { text: "hello" } } },
    });
  });
});
