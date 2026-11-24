import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type ConversationId,
  type ConversationRecord,
  type ConversationView,
  type EntryRecord,
  Harness,
  type HarnessOptions,
  type InboxState,
  ROOT_CONVERSATION_ID,
  type TaskGraph,
  UserEntry,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import {
  type AgentClient,
  type AgentClientFailure,
  type ConversationFrame,
  resumableConversation,
} from "@potion.run/pi-alchemy";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import { ChatApi } from "../src/auth.ts";
import { createChatHarnessOptions } from "../src/chat.ts";
import { queuedInputs } from "../src/client/inbox.ts";
import { attributedPrompt } from "../src/identity.ts";
import { DeliverScheduledInstruction } from "../src/schedule.ts";
import { expectAlarm } from "./alarm.ts";

const root = ROOT_CONVERSATION_ID;

/** User texts in a view: entries of the window, and inputs queued in `pi.inbox`. */
const submittedTexts = (view: ConversationView | undefined): readonly string[] => [
  ...(view?.entries ?? []).flatMap((entry) => {
    const message = entry.model?.[0];

    if (message?.role !== "user") return [];

    return [
      typeof message.content === "string"
        ? message.content
        : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
    ];
  }),
  ...queuedInputs(view?.docs["pi.inbox"] as InboxState | undefined).map(({ text }) => text),
];

const auth = (username: string) => ({ headers: { "x-chat-user": username } });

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

/** Drops the first response after its snapshot, so `resumableConversation` must resubscribe. */
const flakyWorkerHttpClient = (): Layer.Layer<HttpClient.HttpClient> => {
  let dropped = false;

  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
        const response = yield* Effect.promise(() => exports.default.fetch(web));

        if (dropped || response.body === null) {
          return HttpClientResponse.fromWeb(request, response);
        }

        dropped = true;

        const [first] = response.body.tee();
        const reader = first.getReader();
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            const chunk = await reader.read();

            if (!chunk.done) controller.enqueue(chunk.value);

            controller.error(new Error("The test transport dropped the stream"));
          },
        });

        return HttpClientResponse.fromWeb(
          request,
          new Response(body, { status: response.status, headers: response.headers }),
        );
      }),
    ),
  );
};

const withAgent = <A, E>(
  sessionId: string,
  username: string,
  use: (client: AgentClient) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* ChatApi.clientHttp(
          `https://example.com/api/sessions/${sessionId}/api/agent`,
        ).pipe(Effect.provide(workerHttpClient()));

        return yield* use(client);
      }),
    ),
  );

/** Fold `snapshot` then `ops` frames into the view a client renders. */
const views = (frames: Stream.Stream<ConversationFrame, AgentClientFailure>) =>
  frames.pipe(
    Stream.mapAccum(
      (): ConversationView | undefined => undefined,
      (view, frame) => {
        const next =
          frame.kind === "snapshot"
            ? frame.view
            : frame.kind === "ops" && view !== undefined
              ? applyImmutable(view, frame.ops)
              : view;

        return [next, next === undefined ? [] : [next]];
      },
    ),
  );

const nextViewWhere = (
  client: AgentClient,
  conversationId: number,
  username: string,
  predicate: (view: ConversationView) => boolean,
): Effect.Effect<ConversationView, AgentClientFailure> =>
  views(client.Conversation.watch({ conversationId }, auth(username))).pipe(
    Stream.filter((view): view is ConversationView => view !== undefined && predicate(view)),
    Stream.take(1),
    Stream.runHead,
    Effect.map((head) => Option.getOrThrow(head)),
  );

/**
 * Write state as an earlier process would have. The live Session keeps its own harness open, so seed through a
 * separate harness and then evict, letting the next request reopen the Session from storage.
 */
async function seedSession<T>(
  sessionId: string,
  options: HarnessOptions,
  seed: (harness: Harness) => Promise<T>,
): Promise<T> {
  const stub = env.SESSIONS.getByName(sessionId);
  const result = await runInDurableObject(stub, async (_instance, state) => {
    // Let the Session finish opening its harness before writing beside it.
    await state.blockConcurrencyWhile(async () => {});
    const storage = await openDurableObjectSqliteStorage(state.storage);
    const harness = await Harness.open(storage, options, BACKGROUND_CONTEXT);
    try {
      return await seed(harness);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
  await evictDurableObject(stub);
  return result;
}

const configureOfflineModel = (sessionId: string, conversationId: number = root): Promise<void> =>
  seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
    await harness.root(BACKGROUND_CONTEXT);
    const conversation = await harness.conversation(
      conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    if (conversation === undefined) throw new Error(`Conversation ${conversationId} is missing`);
    await conversation.configure(
      { model: { provider: "offline", modelId: "offline" }, tools: [] },
      BACKGROUND_CONTEXT,
    );
  });

const seedUserEntry = (sessionId: string, content: string): Promise<number> =>
  seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
    const conversation = await harness.root(BACKGROUND_CONTEXT);
    const user = await conversation.commit(
      (tx) =>
        tx.appendEntry(UserEntry, conversation.id, {
          model: [{ role: "user", content, timestamp: Date.now() }],
        }),
      BACKGROUND_CONTEXT,
    );
    await conversation.commit(
      (tx) =>
        tx.appendEntry(AssistantEntry, conversation.id, {
          model: [fauxAssistantMessage([fauxText("Seeded")])],
        }),
      BACKGROUND_CONTEXT,
    );
    return user.id;
  });

describe("chat application", () => {
  it("shares attributed prompts between AgentApi clients in one session", async () => {
    const sessionId = "multiplayer-prompts";
    await configureOfflineModel(sessionId);
    const aliceText = attributedPrompt("Alice", "Start the plan");
    const bobText = attributedPrompt("Bob Assistant", "Add the risks");

    await withAgent(sessionId, "Alice", (alice) =>
      Effect.promise(() =>
        withAgent(sessionId, "Bob Assistant", (bob) =>
          Effect.gen(function* () {
            const aliceSeesAlice = yield* Effect.forkChild(
              nextViewWhere(alice, root, "Alice", (view) =>
                submittedTexts(view).includes(aliceText),
              ),
            );
            const bobSeesAlice = yield* Effect.forkChild(
              nextViewWhere(bob, root, "Bob Assistant", (view) =>
                submittedTexts(view).includes(aliceText),
              ),
            );

            yield* alice.Submit(
              {
                conversationId: root,
                commandId: "alice-prompt",
                draft: { type: "input", content: aliceText, whenBusy: "followUp" },
              },
              auth("Alice"),
            );

            yield* Fiber.join(aliceSeesAlice);
            yield* Fiber.join(bobSeesAlice);

            const aliceSeesBob = yield* Effect.forkChild(
              nextViewWhere(alice, root, "Alice", (view) => submittedTexts(view).includes(bobText)),
            );
            const bobSeesBob = yield* Effect.forkChild(
              nextViewWhere(bob, root, "Bob Assistant", (view) =>
                submittedTexts(view).includes(bobText),
              ),
            );

            yield* bob.Submit(
              {
                conversationId: root,
                commandId: "bob-prompt",
                draft: { type: "input", content: bobText, whenBusy: "followUp" },
              },
              auth("Bob Assistant"),
            );

            yield* Fiber.join(aliceSeesBob);
            yield* Fiber.join(bobSeesBob);
          }),
        ),
      ),
    );
  });

  it("clears the heartbeat alarm once a submitted turn settles", async () => {
    const sessionId = "heartbeat-cleared";
    await configureOfflineModel(sessionId);
    const stub = env.SESSIONS.getByName(sessionId);

    await withAgent(sessionId, "Alice", (client) =>
      Effect.gen(function* () {
        const accepted = yield* client.Submit(
          {
            conversationId: root,
            commandId: "heartbeat-prompt",
            draft: { type: "input", content: "Answer and go idle", whenBusy: "followUp" },
          },
          auth("Alice"),
        );

        const settled = yield* client.Submission.wait(
          { conversationId: root, submissionId: accepted.submissionId },
          auth("Alice"),
        );

        expect(settled.id).toBe(accepted.submissionId);
        expect(["done", "unanswered"]).toContain(settled.status);
      }),
    );

    // Whatever the submit path armed, `onWake` deletes the alarm once nothing can run.
    await expectAlarm(stub, null);
  });

  it("deduplicates a retried prompt by commandId, across eviction", async () => {
    const sessionId = "retried-prompt";
    const text = attributedPrompt("Alice", "Only once");
    await configureOfflineModel(sessionId);

    const accepted = await withAgent(sessionId, "Alice", (client) =>
      Effect.gen(function* () {
        const first = yield* client.Submit(
          {
            conversationId: root,
            commandId: "stable-request",
            draft: { type: "input", content: text, whenBusy: "followUp" },
          },
          auth("Alice"),
        );
        const retried = yield* client.Submit(
          {
            conversationId: root,
            commandId: "stable-request",
            draft: { type: "input", content: text, whenBusy: "followUp" },
          },
          auth("Alice"),
        );

        expect(retried.submissionId).toBe(first.submissionId);

        const view = yield* nextViewWhere(client, root, "Alice", (each) =>
          submittedTexts(each).includes(text),
        );

        expect(submittedTexts(view).filter((each) => each === text)).toHaveLength(1);

        return first;
      }),
    );

    await evictDurableObject(env.SESSIONS.getByName(sessionId));

    await withAgent(sessionId, "Alice", (client) =>
      Effect.gen(function* () {
        const retried = yield* client.Submit(
          {
            conversationId: root,
            commandId: "stable-request",
            draft: { type: "input", content: text, whenBusy: "followUp" },
          },
          auth("Alice"),
        );

        expect(retried.submissionId).toBe(accepted.submissionId);

        const page = yield* client.Entries.list({ conversationId: root }, auth("Alice"));
        const userTexts = page.items.flatMap(
          (entry) =>
            entry.model?.flatMap((message) =>
              message.role === "user" && typeof message.content === "string"
                ? [message.content]
                : [],
            ) ?? [],
        );

        expect(userTexts.filter((each) => each === text)).toHaveLength(1);
      }),
    );
  });

  it("acknowledges and deduplicates retried conversation creation, across eviction", async () => {
    const sessionId = "retried-conversation-create";

    const createdId = await withAgent(sessionId, "Alice", (client) =>
      Effect.gen(function* () {
        const created = yield* client.CreateConversation(
          { commandId: "stable-create-request" },
          auth("Alice"),
        );
        const retried = yield* client.CreateConversation(
          { commandId: "stable-create-request" },
          auth("Alice"),
        );

        expect(retried.conversationId).toBe(created.conversationId);

        const conversations = yield* client.Conversations.list(auth("Alice"));

        expect(conversations.map(({ id }) => id)).toEqual([root, created.conversationId]);

        return created.conversationId;
      }),
    );

    await evictDurableObject(env.SESSIONS.getByName(sessionId));

    await withAgent(sessionId, "Alice", (client) =>
      Effect.gen(function* () {
        const retried = yield* client.CreateConversation(
          { commandId: "stable-create-request" },
          auth("Alice"),
        );

        expect(retried.conversationId).toBe(createdId);

        const conversations = yield* client.Conversations.list(auth("Alice"));

        expect(conversations.map(({ id }) => id)).toEqual([root, createdId]);
      }),
    );
  });

  it("streams the conversation list and a conversation created after its snapshot", async () => {
    const sessionId = "conversation-watch";

    await withAgent(sessionId, "Alice", (client) =>
      Effect.gen(function* () {
        const snapshotSeen = yield* Deferred.make<void>();
        const watching = yield* Effect.forkChild(
          client.Conversations.watch(auth("Alice")).pipe(
            Stream.tap((frame) =>
              frame.kind === "snapshot" ? Deferred.succeed(snapshotSeen, void 0) : Effect.void,
            ),
            Stream.take(2),
            Stream.runCollect,
          ),
        );

        yield* Deferred.await(snapshotSeen);

        const created = yield* client.CreateConversation(
          { commandId: "watched-create" },
          auth("Alice"),
        );

        const frames = Array.from(yield* Fiber.join(watching));

        expect(frames).toHaveLength(2);
        expect(frames[0]).toMatchObject({ kind: "snapshot", conversations: [{ id: root }] });
        expect(frames[1]).toMatchObject({
          kind: "changed",
          conversation: { id: created.conversationId },
        });
      }),
    );
  });

  it("creates an opaque session URL", async () => {
    const response = await exports.default.fetch("https://example.com/api/sessions", {
      method: "POST",
    });

    expect(response.status).toBe(201);
    const result = await response.json<{ sessionId: string; url: string }>();
    expect(result.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.url).toBe(`/sessions/${result.sessionId}`);
  });

  it("serves the root conversation, its list, and its activity through AgentApi", async () => {
    const sessionId = "root-conversation";

    await withAgent(sessionId, "Alice", (client) =>
      Effect.gen(function* () {
        const head = yield* client.Conversation.watch({ conversationId: root }, auth("Alice")).pipe(
          Stream.take(1),
          Stream.runHead,
        );

        expect(Option.isSome(head) ? head.value : undefined).toMatchObject({
          kind: "snapshot",
          view: {
            conversation: { id: root },
            entries: [],
            docs: {
              "pi.agent": {
                model: { provider: "openai", modelId: "gpt-6-luna" },
                thinkingLevel: "off",
                tools: ["get_weather", "schedule", "search_history"],
              },
            },
          },
        });

        const conversations = yield* client.Conversations.list(auth("Alice"));
        expect(conversations).toEqual([{ id: root }]);

        const activity = yield* client.Activity.watch(auth("Alice")).pipe(
          Stream.take(1),
          Stream.runHead,
        );
        expect(Option.isSome(activity) ? activity.value : undefined).toEqual({ tasks: {} });
      }),
    );
  });

  it("rejects a call without the demo's caller identity", async () => {
    const sessionId = "authorized-calls";

    await withAgent(sessionId, "Alice", (client) =>
      Effect.gen(function* () {
        const refused = yield* client.Conversations.list().pipe(Effect.flip);

        expect(refused._tag).toBe("AgentApiError");
        expect("message" in refused ? refused.message : "").toContain("x-chat-user");
        expect("message" in refused ? refused.message : "").toContain("Fix:");

        yield* client.Conversations.list(auth("Alice"));

        const refusedWatch = yield* client.Conversation.watch({ conversationId: root }).pipe(
          Stream.runDrain,
          Effect.flip,
        );

        expect(refusedWatch._tag).toBe("AgentApiError");
      }),
    );
  });

  it("creates a durable fork at a committed transcript entry and retries it once", async () => {
    const sessionId = "fork-over-agent-api";
    const entryId = await seedUserEntry(sessionId, "Fork this");

    await withAgent(sessionId, "Alice", (client) =>
      Effect.gen(function* () {
        const forked = yield* client.ForkConversation(
          { conversationId: root, entryId, commandId: "fork-1" },
          auth("Alice"),
        );

        const retried = yield* client.ForkConversation(
          { conversationId: root, entryId, commandId: "fork-1" },
          auth("Alice"),
        );

        expect(retried.conversationId).toBe(forked.conversationId);

        const conversations = yield* client.Conversations.list(auth("Alice"));
        const record = conversations.find(({ id }) => id === forked.conversationId) as
          | ConversationRecord
          | undefined;

        expect(record?.parent).toEqual({ conversationId: root, at: entryId });
        expect(conversations.filter(({ parent }) => parent !== undefined)).toHaveLength(1);

        const view = yield* nextViewWhere(
          client,
          forked.conversationId,
          "Alice",
          (each) => each.conversation.id === forked.conversationId,
        );

        expect(view.conversation.parent).toEqual({ conversationId: root, at: entryId });
      }),
    );
  });

  it("pages transcript entries outside the view's window", async () => {
    const sessionId = "entries-paging";
    const input = await seedUserEntry(sessionId, "Page me");

    await withAgent(sessionId, "Alice", (client) =>
      Effect.gen(function* () {
        // Newest first: the answer, with more before it.
        const newest = yield* client.Entries.list(
          { conversationId: root, order: "descending", take: 1 },
          auth("Alice"),
        );
        expect(newest.items).toHaveLength(1);
        expect(newest.next).toBeDefined();

        // Up to the input, the first entry: nothing before it.
        const first = yield* client.Entries.list(
          { conversationId: root, maxEntryId: input, order: "descending", take: 1 },
          auth("Alice"),
        );
        expect(first.items.map(({ id }) => id)).toEqual([input]);
        expect(first.next).toBeUndefined();

        // From the input forward: the input, then the answer.
        const forward = yield* client.Entries.list(
          { conversationId: root, minEntryId: input, order: "ascending", take: 1 },
          auth("Alice"),
        );
        expect(forward.items.map(({ id }) => id)).toEqual([input]);
      }),
    );
  });

  it("lists subagent conversations with their owner and activity", async () => {
    const sessionId = "owned-conversations-listed";
    // A task-owned conversation, as history search creates for its subagent.
    const childId = await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      const conversation = await harness.root(BACKGROUND_CONTEXT);
      return conversation.commit(async (tx) => {
        const task = await tx.createTask(
          DeliverScheduledInstruction,
          {
            id: "schedule:owner",
            conversationId: conversation.id,
            instruction: "Owner only",
            runAt: Date.now() + 3_600_000,
          },
          { ownership: { kind: "conversation" }, background: true },
        );
        const child = await tx.createConversation({
          ownership: { kind: "task", taskId: task },
        });
        return child.id;
      }, BACKGROUND_CONTEXT);
    });

    await withAgent(sessionId, "Alice", (client) =>
      Effect.gen(function* () {
        const conversations = yield* client.Conversations.list(auth("Alice"));

        expect(conversations).toMatchObject([
          { id: root },
          { id: childId, owner: { conversationId: root } },
        ]);

        const head = yield* client.Activity.watch(auth("Alice")).pipe(
          Stream.take(1),
          Stream.runHead,
        );

        const activity = Option.isSome(head) ? head.value : undefined;
        const tasks = Object.values((activity as TaskGraph | undefined)?.tasks ?? {});

        expect(tasks).toEqual([
          expect.objectContaining({
            kind: "app.deliver-scheduled-instruction",
            conversationId: root,
            background: true,
            conversations: [childId],
          }),
        ]);
      }),
    );
  });

  it("resumes a dropped conversation watch with the last seen cursor", async () => {
    const sessionId = "watch-resume";
    const text = attributedPrompt("Bob", "After the drop");
    await configureOfflineModel(sessionId);

    await withAgent(sessionId, "Alice", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const watcher = yield* ChatApi.clientHttp(
            `https://example.com/api/sessions/${sessionId}/api/agent`,
          ).pipe(Effect.provide(flakyWorkerHttpClient()));
          const attached = yield* Deferred.make<void>();
          const frames = resumableConversation(
            watcher.conversation(root),
            {},
            { call: auth("Alice"), retry: Schedule.spaced("50 millis") },
          ).pipe(
            Stream.tap((frame) =>
              frame.kind === "snapshot" ? Deferred.succeed(attached, void 0) : Effect.void,
            ),
          );
          const resumed = yield* Effect.forkChild(
            views(frames).pipe(
              Stream.filter(
                (view): view is ConversationView =>
                  view !== undefined && submittedTexts(view).includes(text),
              ),
              Stream.take(1),
              Stream.runHead,
            ),
          );

          // The first stream delivered its snapshot, then the transport failed.
          yield* Deferred.await(attached);

          yield* Effect.promise(() =>
            withAgent(sessionId, "Bob", (writer) =>
              writer.Submit(
                {
                  conversationId: root,
                  commandId: "after-drop",
                  draft: { type: "input", content: text, whenBusy: "followUp" },
                },
                auth("Bob"),
              ),
            ),
          );

          const head = yield* Fiber.join(resumed);
          expect(Option.isSome(head)).toBe(true);
        }),
      ),
    );
  });
});
