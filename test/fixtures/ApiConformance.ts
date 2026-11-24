import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import type { AgentClient, AgentClientFailure } from "../../src/AgentApi.ts";

/** One published call, from the client half of an `AgentApi` over any transport. */
export interface ApiConformanceContext {
  readonly client: AgentClient;
  /** The host's root conversation, which every transport reaches as the same conversation. */
  readonly root: number;
}

export interface ApiConformanceCase {
  readonly name: string;
  readonly run: (context: ApiConformanceContext) => Effect.Effect<void, AgentClientFailure>;
}

const note = (text: string) => ({
  type: "write" as const,
  entry: { kind: "app.note", data: { text } },
});

const roundTripsAWrite: ApiConformanceCase = {
  name: "round-trips a committed write",
  run: ({ client, root }) =>
    Effect.gen(function* () {
      const accepted = yield* client.conversation(root).submit(note("over the transport"), {
        commandId: "conformance-write",
      });

      expect(accepted.conversationId).toBe(root);

      const page = yield* client.conversation(root).entries();

      expect(page.items[0]?.kind).toBe("app.note");
      expect(page.items[0]?.data).toStrictEqual({ text: "over the transport" });
    }),
};

const acknowledgesAndWaits: ApiConformanceCase = {
  name: "acknowledges a submission, waits for it, and makes a retry idempotent",
  run: ({ client, root }) =>
    Effect.gen(function* () {
      const chat = client.conversation(root);
      const accepted = yield* chat.submit(note("acknowledged"), { commandId: "conformance-ack" });

      const status = yield* chat.status(accepted.submissionId);
      expect(status.id).toBe(accepted.submissionId);
      expect(status.status).toBe("done");

      const settled = yield* chat.wait(accepted.submissionId);
      expect(settled.status).toBe("done");

      const retried = yield* chat.submit(note("acknowledged"), { commandId: "conformance-ack" });
      expect(retried.submissionId).toBe(accepted.submissionId);

      const missing = yield* chat.wait(999_999).pipe(
        Effect.match({
          onFailure: (error) => Option.some(error),
          onSuccess: () => Option.none<AgentClientFailure>(),
        }),
      );

      expect(Option.isSome(missing)).toBe(true);

      const missingError = Option.getOrThrow(missing);

      expect(missingError._tag).toBe("AgentApiError");
      expect(missingError.message).toContain("Fix:");
    }),
};

const createsAndForks: ApiConformanceCase = {
  name: "creates and forks conversations with retry-safe command ids",
  run: ({ client, root }) =>
    Effect.gen(function* () {
      const created = yield* client.CreateConversation({ commandId: "conformance-create" });
      const createdAgain = yield* client.CreateConversation({ commandId: "conformance-create" });

      expect(createdAgain.conversationId).toBe(created.conversationId);
      expect(created.conversationId).not.toBe(root);

      const unkeyed = yield* client.CreateConversation();
      const another = yield* client.CreateConversation();

      expect(another.conversationId).not.toBe(unkeyed.conversationId);

      yield* client.conversation(root).submit(note("fork point"));

      const page = yield* client.conversation(root).entries({ order: "ascending" });
      const entryId = page.items[0]?.id;

      if (entryId === undefined) throw new Error("The root conversation committed no entry");

      const forked = yield* client.conversation(root).fork(entryId, "conformance-fork");
      const forkedAgain = yield* client.conversation(root).fork(entryId, "conformance-fork");

      expect(forkedAgain.conversationId).toBe(forked.conversationId);
      expect(forked.conversationId).not.toBe(root);

      const forkPage = yield* client.conversation(forked.conversationId).entries();
      expect(forkPage.items[0]?.data).toStrictEqual({ text: "fork point" });
    }),
};

const configuresTheConversation: ApiConformanceCase = {
  name: "reads, changes, and clears the conversation's model and thinking level",
  run: ({ client, root }) =>
    Effect.gen(function* () {
      const chat = client.conversation(root);

      const initial = yield* chat.get();
      expect(initial.model).toBeUndefined();
      expect(initial.thinkingLevel).toBe("off");

      const configured = yield* chat.configure({
        model: { provider: "conformance", modelId: "conformance-model" },
        thinkingLevel: "high",
      });

      expect(configured.model).toStrictEqual({
        provider: "conformance",
        modelId: "conformance-model",
      });
      expect(configured.thinkingLevel).toBe("high");

      const partial = yield* chat.configure({ thinkingLevel: "low" });
      expect(partial.model).toStrictEqual({
        provider: "conformance",
        modelId: "conformance-model",
      });
      expect(partial.thinkingLevel).toBe("low");

      const cleared = yield* chat.configure({ model: null, thinkingLevel: null });
      expect(cleared.model).toBeUndefined();
      expect(cleared.thinkingLevel).toBe("off");
    }),
};

const mapsAnUnknownConversation: ApiConformanceCase = {
  name: "maps an unknown conversation to a typed AgentApiError",
  run: ({ client }) =>
    Effect.gen(function* () {
      const failure = yield* client
        .conversation(999_999)
        .entries()
        .pipe(
          Effect.match({
            onFailure: (error) => Option.some(error),
            onSuccess: () => Option.none<AgentClientFailure>(),
          }),
        );

      expect(Option.isSome(failure)).toBe(true);

      const error = Option.getOrThrow(failure);

      expect(error._tag).toBe("AgentApiError");

      if (!Predicate.isTagged(error, "AgentApiError")) {
        throw new Error("The transport did not map the failure to AgentApiError");
      }

      expect(error.message).toContain("999999");
      expect(error.message).toContain("Fix:");
    }),
};

const startsALiveRead: ApiConformanceCase = {
  name: "starts a live read with a snapshot",
  run: ({ client, root }) =>
    Effect.gen(function* () {
      const first = yield* client.conversation(root).watch().pipe(Stream.take(1), Stream.runHead);

      expect(Option.isSome(first)).toBe(true);
      expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");
    }),
};

/**
 * The published language, exercised once per transport. Every case goes through
 * the typed client only, so a browser socket, an HTTP handler, and an in-process
 * client are held to the same behaviour instead of each suite inventing its own.
 */
export const apiConformance = (): ReadonlyArray<ApiConformanceCase> => [
  roundTripsAWrite,
  acknowledgesAndWaits,
  createsAndForks,
  configuresTheConversation,
  mapsAnUnknownConversation,
  startsALiveRead,
];
