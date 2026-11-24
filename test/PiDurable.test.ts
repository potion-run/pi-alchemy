import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { Agent, MemoryHost, PiDurable } from "../src/index.ts";
import { textOf } from "../src/Transcript.ts";

const models = createModels();

describe("PiDurable", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("shares one conversation between every PiDurable call on the host", () =>
      Effect.gen(function* () {
        const first = yield* PiDurable({ models });
        const second = yield* PiDurable({ models });

        expect(second.conversationId).toBe(first.conversationId);
      }),
    );

    it.effect("round-trips a passive entry through the durable transcript", () =>
      Effect.gen(function* () {
        const writer = yield* PiDurable({ models });
        const reader = yield* PiDurable({ models });

        yield* writer.submit({
          type: "write",
          entry: { kind: "app.note", data: { text: "hello" } },
        });

        const entries = yield* reader.entries();
        expect(entries[0]?.kind).toBe("app.note");
        expect(entries[0]?.data).toStrictEqual({ text: "hello" });
      }),
    );

    it.effect("asks and returns the committed answer entry", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({
          models: Agent.script([fauxAssistantMessage([fauxText("the answer")])]),
          agent: { model: { provider: "faux", modelId: "faux-1" } },
        });

        const answer = yield* agent.ask("a question");

        expect(answer.kind).toBe("pi.assistant");
        expect(textOf(answer)).toBe("the answer");
      }),
    );

    it.effect("fails ask with the reason when the run leaves the input unanswered", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({
          models: Agent.script([]),
          agent: { model: { provider: "faux", modelId: "faux-1" } },
        });

        const failure = yield* agent.ask("a question").pipe(Effect.flip);

        expect(failure._tag).toBe("AgentRequestError");
        expect(failure.message).toContain("reason: model_error");
        expect(failure.message).toContain("Fix:");
      }),
    );

    it.effect("submits to a conversation other than the host's root", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });

        const conversation = yield* Effect.promise(() =>
          agent.harness.commit(
            (tx) => tx.createConversation({ ownership: { kind: "ownerless" } }),
            BACKGROUND_CONTEXT,
          ),
        );

        yield* agent.submitTo(conversation.id, {
          type: "write",
          entry: { kind: "app.note", data: { text: "elsewhere" } },
        });

        const target = yield* Effect.promise(() =>
          agent.harness.conversation(conversation.id, BACKGROUND_CONTEXT),
        );

        if (target === undefined) throw new Error("the created conversation is missing");

        const page = yield* Effect.promise(() =>
          target.entries({}, 10, undefined, BACKGROUND_CONTEXT),
        );

        expect(page.items[0]?.kind).toBe("app.note");
        expect(page.items[0]?.data).toStrictEqual({ text: "elsewhere" });
      }),
    );

    it.effect("reads the live view, paged history, conversations, and forks", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });

        yield* agent.submit({
          type: "write",
          entry: { kind: "app.note", data: { text: "fork me" } },
        });

        const page = yield* agent.entriesPage(agent.conversationId, {}, 10);
        const entry = page.items[0];

        if (entry === undefined) throw new Error("the submitted entry is missing");

        const watch = yield* agent.watchConversation(agent.conversationId);
        expect(watch.value.conversation.id).toBe(agent.conversationId);
        expect(watch.value.entries[0]?.kind).toBe("app.note");

        const activity = yield* agent.watchActivity;
        expect(activity.value.tasks).toStrictEqual({});

        const created = yield* agent.createConversation;
        const forked = yield* agent.forkConversation(agent.conversationId, entry.id);

        expect(created.id).not.toBe(agent.conversationId);
        expect(forked.id).not.toBe(agent.conversationId);

        const forkedPage = yield* agent.entriesPage(forked.id, {}, 10);
        expect(forkedPage.items[0]?.id).toBe(entry.id);

        const conversations = yield* agent.conversations;
        expect(Arr.map(conversations, (conversation) => conversation.id)).toEqual(
          expect.arrayContaining([agent.conversationId, created.id, forked.id]),
        );
      }),
    );

    it.effect("maps a call on a closed Harness to AgentRequestError", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        yield* agent.close;

        const failure = yield* agent.entries().pipe(Effect.flip);

        expect(failure._tag).toBe("AgentRequestError");
      }),
    );

    it.effect("maps wake and resume after close to AgentRequestError", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        yield* agent.close;

        const wake = yield* agent.wake.pipe(Effect.flip);
        expect(wake._tag).toBe("AgentRequestError");
        expect(wake.message).toContain("Fix:");

        const resume = yield* agent.resume.pipe(Effect.flip);
        expect(resume._tag).toBe("AgentRequestError");
        expect(resume.message).toContain("Fix:");
      }),
    );
  });
});
