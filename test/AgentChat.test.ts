/* oxlint-disable effecttsgo/unstable-api-usage -- the atom registry and its AsyncResult values are this test's subject: `makeAgentChat` is built on `effect/reactivity`, which effect marks unstable at this exact pin, so the test must use the same surface it proves. */
import { createModels } from "@earendil-works/pi-ai/models";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type * as Scope from "effect/Scope";
import { AgentApi, agentApiHandler, agentProtocolHttp } from "../src/AgentApi.ts";
import { makeAgentChat } from "../src/AgentChat.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable, type AgentHandle } from "../src/PiDurable.ts";

const models = createModels();

/** Routes the atom runtime's RPC requests into the in-process `agentApiHandler`. */
const handlerClient = (handler: (request: Request) => Promise<Response>): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const response = yield* Effect.promise(() => handler(web));

      return HttpClientResponse.fromWeb(request, response);
    }),
  );

/**
 * Subscribe before reading: a value that lands between the read and the wait
 * would otherwise be missed, and the failure would be a five second hang.
 */
const awaitSettled = <A, B>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  settle: (value: A) => Option.Option<B>,
  expectation: string,
): Effect.Effect<B, never, Scope.Scope> =>
  Effect.gen(function* () {
    const settled = yield* Deferred.make<B>();

    const unsubscribe = registry.subscribe(atom, (value) => {
      const accepted = settle(value);

      if (Option.isSome(accepted)) {
        Deferred.doneUnsafe(settled, Effect.succeed(accepted.value));
      }
    });

    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

    const current = settle(registry.get(atom));

    if (Option.isSome(current)) return current.value;

    return yield* Deferred.await(settled).pipe(
      Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () => Effect.die(new Error(`Timed out waiting for ${expectation}.`)),
      }),
    );
  });

const openChat = (agent: AgentHandle) =>
  Effect.gen(function* () {
    const { handler, dispose } = agentApiHandler(agent);
    yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

    const chat = makeAgentChat(
      AgentApi,
      agentProtocolHttp("http://test/api/agent").pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, handlerClient(handler))),
      ),
    );

    const registry = AtomRegistry.make();

    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

    return { chat, registry };
  });

const isNote = (entry: EntryRecord, text: string): boolean =>
  entry.kind === "app.note" && Predicate.isObject(entry.data) && entry.data.text === text;

const noteView = (view: ConversationView, text: string): boolean =>
  Arr.some(view.entries, (entry) => isNote(entry, text));

describe("AgentChat", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect(
      "reaches the conversation snapshot and sees a conversation created through the atom",
      () =>
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const { chat, registry } = yield* openChat(agent);

          yield* Effect.sync(() => registry.mount(chat.conversations));
          yield* Effect.sync(() => registry.mount(chat.CreateConversation));

          const snapshot = yield* awaitSettled(
            registry,
            chat.conversations,
            AsyncResult.value,
            "the Conversations.watch snapshot",
          );

          expect(Arr.length(snapshot)).toBeGreaterThan(0);

          yield* Effect.sync(() =>
            registry.set(chat.CreateConversation, { commandId: "chat-create-1" }),
          );

          const created = yield* awaitSettled(
            registry,
            chat.CreateConversation,
            AsyncResult.value,
            "the CreateConversation result",
          );

          expect(created.conversationId).toBeGreaterThan(0);

          yield* awaitSettled(
            registry,
            chat.conversations,
            (value) =>
              AsyncResult.isSuccess(value) &&
              Arr.some(value.value, (conversation) => conversation.id === created.conversationId)
                ? Option.some(value.value)
                : Option.none(),
            "the committed conversation in the live list",
          );
        }),
    );

    it.effect("forks a conversation at a committed entry through the fork atom", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { chat, registry } = yield* openChat(agent);

        yield* agent.submit({
          type: "write",
          entry: { kind: "app.note", data: { text: "fork me" } },
        });

        const entries = yield* agent.entries();
        const entryId = entries[0]?.id;

        if (entryId === undefined) throw new Error("the note did not land");

        yield* Effect.sync(() => registry.mount(chat.ForkConversation));
        yield* Effect.sync(() =>
          registry.set(chat.ForkConversation, {
            conversationId: agent.conversationId,
            entryId,
            commandId: "chat-fork-1",
          }),
        );

        const forked = yield* awaitSettled(
          registry,
          chat.ForkConversation,
          AsyncResult.value,
          "the ForkConversation result",
        );

        expect(forked.conversationId).toBeGreaterThan(agent.conversationId);

        const copied = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* AgentApi.clientInProcess(agent);

            return yield* client.conversation(forked.conversationId).entries();
          }),
        );

        expect(copied.items[0]?.kind).toBe("app.note");
        expect(copied.items[0]?.data).toStrictEqual({ text: "fork me" });
      }),
    );

    it.effect("folds a snapshot and a committed app.note into the live conversation view", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { chat, registry } = yield* openChat(agent);
        const conversation = chat.conversation(agent.conversationId);

        yield* Effect.sync(() => {
          registry.mount(conversation.view);
          registry.mount(chat.Submit);
        });

        const initial = yield* awaitSettled(
          registry,
          conversation.view,
          AsyncResult.value,
          "the Conversation.watch snapshot",
        );

        expect(initial.conversation.id).toBe(agent.conversationId);

        yield* Effect.sync(() =>
          registry.set(chat.Submit, {
            conversationId: agent.conversationId,
            commandId: "chat-submit-1",
            draft: {
              type: "write",
              entry: { kind: "app.note", data: { text: "from agent chat" } },
            },
          }),
        );

        const accepted = yield* awaitSettled(
          registry,
          chat.Submit,
          AsyncResult.value,
          "the Submit result",
        );

        expect(Number.isInteger(accepted.submissionId)).toBe(true);
        expect(accepted.conversationId).toBe(agent.conversationId);

        const view = yield* awaitSettled(
          registry,
          conversation.view,
          (value) =>
            AsyncResult.isSuccess(value) && noteView(value.value, "from agent chat")
              ? Option.some(value.value)
              : Option.none(),
          "the committed app.note in the live view",
        );

        expect(noteView(view, "from agent chat")).toBe(true);
      }),
    );

    it.effect(
      "caches the entries atom per conversation and query and reads back a committed app.note",
      () =>
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const { chat, registry } = yield* openChat(agent);
          const conversation = chat.conversation(agent.conversationId);

          yield* Effect.sync(() => {
            registry.mount(conversation.view);
            registry.mount(chat.Submit);
          });

          yield* awaitSettled(
            registry,
            conversation.view,
            AsyncResult.value,
            "the Conversation.watch snapshot",
          );

          yield* Effect.sync(() =>
            registry.set(chat.Submit, {
              conversationId: agent.conversationId,
              commandId: "chat-entries-1",
              draft: {
                type: "write",
                entry: { kind: "app.note", data: { text: "from the entries atom" } },
              },
            }),
          );

          yield* awaitSettled(registry, chat.Submit, AsyncResult.value, "the Submit result");

          yield* awaitSettled(
            registry,
            conversation.view,
            (value) =>
              AsyncResult.isSuccess(value) && noteView(value.value, "from the entries atom")
                ? Option.some(value.value)
                : Option.none(),
            "the committed app.note in the live view",
          );

          const entries = chat.entries(agent.conversationId);
          const paged = chat.entries(agent.conversationId, { take: 5 });

          expect(chat.entries(agent.conversationId)).toBe(entries);
          expect(chat.entries(agent.conversationId, { take: 5 })).toBe(paged);
          expect(paged).not.toBe(entries);

          yield* Effect.sync(() => registry.mount(entries));

          const page = yield* awaitSettled(
            registry,
            entries,
            AsyncResult.value,
            "the Entries.list page",
          );

          expect(
            Arr.some(
              page.items,
              (entry) =>
                entry.kind === "app.note" &&
                Predicate.isObject(entry.data) &&
                entry.data.text === "from the entries atom",
            ),
          ).toBe(true);
        }),
    );

    it.effect("builds live atoms on liveClient while writes stay on the main runtime", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const mainAgent = yield* PiDurable({ models });

          // A second host gives the live client its own conversation ids and transcript.
          const liveHost = yield* Layer.build(MemoryHost());
          const liveAgent = yield* PiDurable({ models }).pipe(Effect.provideContext(liveHost));

          const main = agentApiHandler(mainAgent);
          const live = agentApiHandler(liveAgent);
          yield* Effect.addFinalizer(() =>
            Effect.promise(() => main.dispose()).pipe(Effect.ignore),
          );
          yield* Effect.addFinalizer(() =>
            Effect.promise(() => live.dispose()).pipe(Effect.ignore),
          );

          const chat = makeAgentChat(
            AgentApi,
            agentProtocolHttp("http://main/api/agent").pipe(
              Layer.provide(Layer.succeed(HttpClient.HttpClient, handlerClient(main.handler))),
            ),
            {
              liveClient: AgentApi.clientHttp("http://live/api/agent").pipe(
                Effect.provide(Layer.succeed(HttpClient.HttpClient, handlerClient(live.handler))),
              ),
            },
          );

          const registry = AtomRegistry.make();
          yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

          const liveConversation = yield* liveAgent.createConversation;

          // The two agents must not share a Harness, or this test would pass without liveClient.
          const missing = yield* Effect.flip(mainAgent.entriesPage(liveConversation.id, {}, 10));
          expect(missing._tag).toBe("AgentRequestError");

          yield* liveAgent.submitTo(liveConversation.id, {
            type: "write",
            entry: { kind: "app.note", data: { text: "read live from the second host" } },
          });

          yield* Effect.sync(() => registry.mount(chat.conversations));

          yield* awaitSettled(
            registry,
            chat.conversations,
            (value) =>
              AsyncResult.isSuccess(value) &&
              Arr.some(value.value, (conversation) => conversation.id === liveConversation.id)
                ? Option.some(value.value)
                : Option.none(),
            "the conversations snapshot from liveClient",
          );

          const view = chat.conversation(liveConversation.id);
          yield* Effect.sync(() => registry.mount(view.view));

          const snapshot = yield* awaitSettled(
            registry,
            view.view,
            (value) =>
              AsyncResult.isSuccess(value) &&
              noteView(value.value, "read live from the second host")
                ? Option.some(value.value)
                : Option.none(),
            "the conversation view from liveClient",
          );

          expect(snapshot.conversation.id).toBe(liveConversation.id);

          yield* Effect.sync(() => registry.mount(chat.Submit));

          yield* Effect.sync(() =>
            registry.set(chat.Submit, {
              conversationId: mainAgent.conversationId,
              commandId: "chat-live-split-1",
              draft: {
                type: "write",
                entry: { kind: "app.note", data: { text: "written through the main runtime" } },
              },
            }),
          );

          yield* awaitSettled(registry, chat.Submit, AsyncResult.value, "the Submit result");

          const entries = chat.entries(mainAgent.conversationId);
          yield* Effect.sync(() => registry.mount(entries));

          yield* awaitSettled(
            registry,
            entries,
            (value) =>
              AsyncResult.isSuccess(value) &&
              Arr.some(value.value.items, (entry) =>
                isNote(entry, "written through the main runtime"),
              )
                ? Option.some(value.value)
                : Option.none(),
            "the note written through the main runtime",
          );

          const livePage = yield* liveAgent.entriesPage(liveConversation.id, {}, 10);

          expect(
            Arr.some(livePage.items, (entry) => isNote(entry, "written through the main runtime")),
          ).toBe(false);

          const stillLive = registry.get(view.view);

          expect(AsyncResult.isSuccess(stillLive)).toBe(true);
          expect(
            AsyncResult.isSuccess(stillLive) &&
              noteView(stillLive.value, "written through the main runtime"),
          ).toBe(false);
        }),
      ),
    );

    it.effect("settles a live read for a missing conversation instead of retrying forever", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { chat, registry } = yield* openChat(agent);
        const conversation = chat.conversation(999_999);

        yield* Effect.sync(() => registry.mount(conversation.view));

        const failure = yield* awaitSettled(
          registry,
          conversation.view,
          (value) => (AsyncResult.isFailure(value) ? Option.some(value) : Option.none()),
          "the missing-conversation failure",
        );

        expect(AsyncResult.isFailure(failure)).toBe(true);
      }),
    );

    it.effect("reaches the live activity task graph", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { chat, registry } = yield* openChat(agent);

        yield* Effect.sync(() => registry.mount(chat.activity));

        const graph = yield* awaitSettled(
          registry,
          chat.activity,
          AsyncResult.value,
          "the Activity.watch graph",
        );

        expect(graph.tasks).toBeDefined();
      }),
    );

    it.effect("configures a thinking level and reads it back through the agentInfo atom", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { chat, registry } = yield* openChat(agent);
        const info = chat.agentInfo(agent.conversationId);

        yield* Effect.sync(() => {
          registry.mount(info);
          registry.mount(chat.ConfigureConversation);
        });

        const initial = yield* awaitSettled(
          registry,
          info,
          AsyncResult.value,
          "the Conversation.get info",
        );

        expect(initial.thinkingLevel).toBe("off");

        yield* Effect.sync(() =>
          registry.set(chat.ConfigureConversation, {
            conversationId: agent.conversationId,
            thinkingLevel: "high",
          }),
        );

        const configured = yield* awaitSettled(
          registry,
          chat.ConfigureConversation,
          AsyncResult.value,
          "the ConfigureConversation result",
        );

        expect(configured.thinkingLevel).toBe("high");

        yield* Effect.sync(() => registry.refresh(info));

        const read = yield* awaitSettled(
          registry,
          info,
          (value) =>
            AsyncResult.isSuccess(value) && value.value.thinkingLevel === "high"
              ? Option.some(value.value)
              : Option.none(),
          "the configured thinking level through agentInfo",
        );

        expect(read.thinkingLevel).toBe("high");
      }),
    );
  });
});
