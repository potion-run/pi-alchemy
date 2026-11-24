import assert from "node:assert/strict";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as S from "effect/String";
import * as Tracer from "effect/Tracer";
import {
  AgentApiError,
  agentApiHandler,
  agentClient,
  type AgentApiOptions,
} from "../src/AgentApi.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable, type AgentHandle } from "../src/PiDurable.ts";

const models = createModels();

/** Routes the RPC client's HTTP requests into the in-process `agentApiHandler`. */
const handlerClient = (handler: (request: Request) => Promise<Response>): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const response = yield* Effect.promise(() => handler(web));

      return HttpClientResponse.fromWeb(request, response);
    }),
  );

const openClient = (agent: AgentHandle, options: AgentApiOptions = {}) =>
  Effect.gen(function* () {
    const { handler, dispose } = agentApiHandler(agent, options);

    const client = yield* agentClient("http://test/api/agent", {
      httpClient: Layer.succeed(HttpClient.HttpClient, handlerClient(handler)),
    });

    return { client, dispose };
  });

describe("AgentApi", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("submits a write and reads it back through the typed client", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { client, dispose } = yield* openClient(agent);
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const accepted = yield* client.Submit({
          conversationId: agent.conversationId,
          commandId: "test-write-1",
          draft: {
            type: "write",
            entry: { kind: "app.note", data: { text: "hello from the client" } },
          },
        });

        expect(accepted.conversationId).toBe(agent.conversationId);

        const page = yield* client.Entries.list({ conversationId: agent.conversationId });

        expect(page.items[0]?.kind).toBe("app.note");
        expect(page.items[0]?.data).toStrictEqual({ text: "hello from the client" });
      }),
    );

    it.effect("opens one conversation with a snapshot and closes every listed conversation", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { client, dispose } = yield* openClient(agent);
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const first = yield* client.Conversation.watch({
          conversationId: agent.conversationId,
        }).pipe(Stream.take(1), Stream.runHead);

        expect(Option.isSome(first)).toBe(true);
        expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");

        const created = yield* client.CreateConversation();
        expect(created.conversationId).not.toBe(agent.conversationId);

        const conversations = yield* client.Conversations.list();
        expect(Arr.map(conversations, (conversation) => conversation.id)).toContain(
          created.conversationId,
        );
      }),
    );

    it.effect("streams the live task graph", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { client, dispose } = yield* openClient(agent);
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const activity = yield* client.Activity.watch().pipe(Stream.take(1), Stream.runHead);

        expect(Option.isSome(activity)).toBe(true);
        expect(Option.isSome(activity) ? activity.value.tasks : undefined).toStrictEqual({});
      }),
    );

    it.effect("streams the conversation list and a conversation created after the snapshot", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { client, dispose } = yield* openClient(agent);

        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const snapshotSeen = yield* Deferred.make<void>();

        const watching = yield* Effect.forkChild(
          client.Conversations.watch().pipe(
            Stream.tap((frame) =>
              frame.kind === "snapshot" ? Deferred.succeed(snapshotSeen, void 0) : Effect.void,
            ),
            Stream.take(2),
            Stream.runCollect,
          ),
        );

        yield* Deferred.await(snapshotSeen);

        const created = yield* client.CreateConversation({ commandId: "watched-conversation" });

        const collected = yield* Fiber.join(watching);
        const frames = Array.from(collected);

        expect(frames).toHaveLength(2);
        expect(frames[0]?.kind).toBe("snapshot");
        expect(frames[1]?.kind).toBe("changed");
        expect(frames[1]?.kind === "changed" ? frames[1].conversation.id : undefined).toBe(
          created.conversationId,
        );
      }),
    );

    it.effect("maps an unknown conversation to AgentApiError", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { client, dispose } = yield* openClient(agent);
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const failure = yield* client.Entries.list({ conversationId: 999_999 }).pipe(Effect.flip);

        expect(failure._tag).toBe("AgentApiError");
        expect("message" in failure ? failure.message : "").toContain("Fix:");
      }),
    );

    it.effect("carries per-call headers into authorize, for calls and streams", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const seen: Array<string> = [];

        const { client, dispose } = yield* openClient(agent, {
          authorize: ({ tag, headers }) => {
            const actor = headers["x-actor"];

            seen.push(`${tag}:${actor ?? "none"}`);

            return actor === "alice"
              ? Effect.void
              : Effect.fail(
                  AgentApiError.make({
                    reason: "Unauthorized",
                    message:
                      "The caller sent no actor header. Fix: send `x-actor` on every `AgentClient` call.",
                  }),
                );
          },
        });

        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const authorized = { headers: { "x-actor": "alice" } };

        const accepted = yield* client.Submit(
          {
            conversationId: agent.conversationId,
            commandId: "authorized-write",
            draft: { type: "write", entry: { kind: "app.note", data: { text: "authorized" } } },
          },
          authorized,
        );

        expect(accepted.conversationId).toBe(agent.conversationId);
        expect(seen).toContain("Submit:alice");

        const refused = yield* client
          .Submit({
            conversationId: agent.conversationId,
            commandId: "refused-write",
            draft: { type: "write", entry: { kind: "app.note", data: { text: "refused" } } },
          })
          .pipe(Effect.flip);

        expect(refused._tag).toBe("AgentApiError");

        const watch = yield* client.Conversation.watch(
          { conversationId: agent.conversationId },
          authorized,
        ).pipe(Stream.take(1), Stream.runHead);

        expect(Option.isSome(watch) ? watch.value.kind : undefined).toBe("snapshot");

        const activity = yield* client.Activity.watch(authorized).pipe(
          Stream.take(1),
          Stream.runHead,
        );

        expect(Option.isSome(activity)).toBe(true);

        const conversations = yield* client.Conversations.list(authorized);

        expect(Arr.map(conversations, (conversation) => conversation.id)).toContain(
          agent.conversationId,
        );
        expect(seen).toContain("Activity.watch:alice");
        expect(seen).toContain("Conversations.list:alice");

        const refusedWatch = yield* client.Conversation.watch({
          conversationId: agent.conversationId,
        }).pipe(Stream.runDrain, Effect.flip);

        expect(refusedWatch._tag).toBe("AgentApiError");

        const page = yield* client.Entries.list(
          { conversationId: agent.conversationId },
          authorized,
        );

        expect(page.items[0]?.kind).toBe("app.note");
      }),
    );

    it.effect("acknowledges a submission and waits for its settled record", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { client, dispose } = yield* openClient(agent);
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const draft = {
          type: "write" as const,
          entry: { kind: "app.note", data: { text: "acknowledged" } },
        };

        const accepted = yield* client.Submit({
          conversationId: agent.conversationId,
          commandId: "acknowledge-1",
          draft,
        });

        const status = yield* client.Submission.status({
          conversationId: agent.conversationId,
          submissionId: accepted.submissionId,
        });

        expect(status.id).toBe(accepted.submissionId);
        expect(status.conversationId).toBe(agent.conversationId);
        expect(status.type).toBe("write");
        expect(status.status).toBe("done");
        expect(status.entry).toBeDefined();

        const settled = yield* client.Submission.wait({
          conversationId: agent.conversationId,
          submissionId: accepted.submissionId,
        });

        expect(settled.status).toBe("done");
        expect(settled.entry).toBe(status.entry);

        const retried = yield* client.Submit({
          conversationId: agent.conversationId,
          commandId: "acknowledge-1",
          draft,
        });

        expect(retried.submissionId).toBe(accepted.submissionId);

        const missing = yield* client.Submission.wait({
          conversationId: agent.conversationId,
          submissionId: 999_999,
        }).pipe(Effect.flip);

        expect(missing._tag).toBe("AgentApiError");
        expect(missing.message).toContain("Fix:");

        const elsewhere = yield* client.CreateConversation({ commandId: "acknowledge-elsewhere" });

        const foreign = yield* client.Submission.status({
          conversationId: elsewhere.conversationId,
          submissionId: accepted.submissionId,
        }).pipe(Effect.flip);

        expect(foreign._tag).toBe("AgentApiError");
      }),
    );

    it.effect("makes create and fork retry safe with a commandId", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { client, dispose } = yield* openClient(agent);
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const created = yield* client.CreateConversation({ commandId: "create-once" });
        const createdAgain = yield* client.CreateConversation({ commandId: "create-once" });

        expect(createdAgain.conversationId).toBe(created.conversationId);

        const distinctA = yield* client.CreateConversation();
        const distinctB = yield* client.CreateConversation();

        expect(distinctA.conversationId).not.toBe(distinctB.conversationId);

        yield* client.Submit({
          conversationId: agent.conversationId,
          commandId: "fork-entry-1",
          draft: { type: "write", entry: { kind: "app.note", data: { text: "one" } } },
        });
        yield* client.Submit({
          conversationId: agent.conversationId,
          commandId: "fork-entry-2",
          draft: { type: "write", entry: { kind: "app.note", data: { text: "two" } } },
        });

        const page = yield* client.Entries.list({ conversationId: agent.conversationId });
        const firstEntry = page.items[0]?.id;
        const secondEntry = page.items[1]?.id;

        assert(firstEntry !== undefined && secondEntry !== undefined);

        const forked = yield* client.ForkConversation({
          conversationId: agent.conversationId,
          entryId: firstEntry,
          commandId: "fork-once",
        });

        const forkedAgain = yield* client.ForkConversation({
          conversationId: agent.conversationId,
          entryId: firstEntry,
          commandId: "fork-once",
        });

        expect(forkedAgain.conversationId).toBe(forked.conversationId);

        const createConflict = yield* client
          .ForkConversation({
            conversationId: agent.conversationId,
            entryId: firstEntry,
            commandId: "create-once",
          })
          .pipe(Effect.flip);

        expect(createConflict._tag).toBe("AgentApiError");
        expect(createConflict.reason).toBe("CommandConflict");
        expect(createConflict.message).toContain("Fix:");

        const targetConflict = yield* client
          .ForkConversation({
            conversationId: agent.conversationId,
            entryId: secondEntry,
            commandId: "fork-once",
          })
          .pipe(Effect.flip);

        expect(targetConflict._tag).toBe("AgentApiError");
        expect(targetConflict.reason).toBe("CommandConflict");
      }),
    );

    it.effect("maps an authorize defect to a typed AgentApiError", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });

        const { client, dispose } = yield* openClient(agent, {
          authorize: () => Effect.die(new Error("boom")),
        });

        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const failure = yield* client
          .Submit({
            conversationId: agent.conversationId,
            draft: { type: "write", entry: { kind: "app.note", data: { text: "never" } } },
          })
          .pipe(Effect.flip);

        expect(failure._tag).toBe("AgentApiError");
        expect(failure.reason).toBe("AgentApiDefect");
        expect(failure.message).toContain("boom");
        expect(failure.message).toContain("Fix:");

        const streamFailure = yield* client.Activity.watch().pipe(Stream.runDrain, Effect.flip);

        expect(streamFailure._tag).toBe("AgentApiError");
        expect(streamFailure.reason).toBe("AgentApiDefect");
      }),
    );

    it.effect("runs the RPC server's spans under the supplied tracer", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const spans: Array<string> = [];

        const tracing = Layer.succeed(
          Tracer.Tracer,
          Tracer.make({
            span: (options) => {
              spans.push(options.name);

              return Tracer.nativeTracer.span(options);
            },
          }),
        );

        const { client, dispose } = yield* openClient(agent, { tracing });

        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        yield* client.Submit({
          conversationId: agent.conversationId,
          commandId: "traced-submit",
          draft: { type: "write", entry: { kind: "app.note", data: { text: "traced" } } },
        });

        expect(Arr.some(spans, (name) => S.includes("submit")(S.toLowerCase(name)))).toBe(true);
      }),
    );

    it.effect("reads, changes, and clears a conversation's model and thinking level", () =>
      Effect.gen(function* () {
        const registry = createRegistry();

        registry.install(
          defineExtension({
            name: "app.tools",
            tools: [
              defineTool({
                name: "Lookup",
                description: "Look something up",
                parameters: { type: "object" },
                execute: () => Promise.resolve({ output: [] }),
              }),
            ],
          }),
        );

        const agent = yield* PiDurable({ models, registry });
        const { client, dispose } = yield* openClient(agent);
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const initial = yield* client.Agent.get({ conversationId: agent.conversationId });

        expect(initial.model).toBeUndefined();
        expect(initial.thinkingLevel).toBe("off");
        expect(initial.tools).toStrictEqual(["Lookup"]);

        const configured = yield* client.Conversation.configure({
          conversationId: agent.conversationId,
          model: { provider: "test", modelId: "test-model" },
          thinkingLevel: "high",
        });

        expect(configured.model).toStrictEqual({ provider: "test", modelId: "test-model" });
        expect(configured.thinkingLevel).toBe("high");

        const read = yield* client.Agent.get({ conversationId: agent.conversationId });

        expect(read.model).toStrictEqual({ provider: "test", modelId: "test-model" });
        expect(read.thinkingLevel).toBe("high");

        const partial = yield* client.Conversation.configure({
          conversationId: agent.conversationId,
          thinkingLevel: "low",
        });

        expect(partial.model).toStrictEqual({ provider: "test", modelId: "test-model" });
        expect(partial.thinkingLevel).toBe("low");

        const clearedModel = yield* client.Conversation.configure({
          conversationId: agent.conversationId,
          model: null,
        });

        expect(clearedModel.model).toBeUndefined();
        expect(clearedModel.thinkingLevel).toBe("low");

        const clearedLevel = yield* client.Conversation.configure({
          conversationId: agent.conversationId,
          thinkingLevel: null,
        });

        expect(clearedLevel.thinkingLevel).toBe("off");
      }),
    );
  });
});
