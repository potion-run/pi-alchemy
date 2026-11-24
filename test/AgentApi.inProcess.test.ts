import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  AgentApiError,
  AgentClientService,
  agentClientInProcess,
  agentClientInProcessLayer,
} from "../src/AgentApi.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable } from "../src/PiDurable.ts";

const models = createModels();

describe("agentClientInProcess", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("submits and reads back without an HTTP transport", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const client = yield* agentClientInProcess(agent);

          yield* client.Submit({
            conversationId: agent.conversationId,
            commandId: "in-process-write",
            draft: {
              type: "write",
              entry: { kind: "app.note", data: { text: "no socket" } },
            },
          });

          const page = yield* client.Entries.list({ conversationId: agent.conversationId });

          expect(page.items[0]?.kind).toBe("app.note");
          expect(page.items[0]?.data).toStrictEqual({ text: "no socket" });
        }),
      ),
    );

    it.effect("streams a conversation with a snapshot first", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const client = yield* agentClientInProcess(agent);

          const first = yield* client.Conversation.watch({
            conversationId: agent.conversationId,
          }).pipe(Stream.take(1), Stream.runHead);

          expect(Option.isSome(first)).toBe(true);
          expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");
        }),
      ),
    );

    it.effect("runs authorize before the handler, with the tag and no call", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const client = yield* agentClientInProcess(agent, {
            authorize: ({ tag }) =>
              tag === "Submit"
                ? Effect.fail(
                    AgentApiError.make({
                      reason: "Unauthorized",
                      message: "The caller may not submit. Fix: send an authorized caller.",
                    }),
                  )
                : Effect.void,
          });

          const failure = yield* client
            .Submit({
              conversationId: agent.conversationId,
              draft: {
                type: "write",
                entry: { kind: "app.note", data: { text: "never" } },
              },
            })
            .pipe(Effect.flip);

          expect(failure._tag).toBe("AgentApiError");
          expect(failure.reason).toBe("Unauthorized");

          const page = yield* client.Entries.list({ conversationId: agent.conversationId });
          expect(page.items).toStrictEqual([]);
        }),
      ),
    );

    it.effect("provides one shared client through AgentClientService", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          yield* Effect.gen(function* () {
            const writer = yield* AgentClientService;
            const reader = yield* AgentClientService;

            yield* writer.Submit({
              conversationId: agent.conversationId,
              draft: {
                type: "write",
                entry: { kind: "app.note", data: { text: "shared" } },
              },
            });

            const page = yield* reader.Entries.list({ conversationId: agent.conversationId });
            expect(page.items[0]?.data).toStrictEqual({ text: "shared" });
          }).pipe(Effect.provide(agentClientInProcessLayer(agent)));
        }),
      ),
    );
  });
});
