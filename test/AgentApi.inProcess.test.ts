/* oxlint-disable effecttsgo/unstable-api-usage -- this suite declares an effect/rpc middleware and names the group types it guards; effect is pinned exactly. */
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { configure } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Agent from "../src/Agent.ts";
import { AgentApi } from "../src/AgentApi.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable } from "../src/PiDurable.ts";
import { apiConformance } from "./fixtures/ApiConformance.ts";

const models = createModels();

describe("AgentApi.clientInProcess", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("submits and reads back without an HTTP transport", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const client = yield* AgentApi.clientInProcess(agent);
          const chat = client.conversation(agent.conversationId);

          yield* chat.submit({
            type: "write",
            entry: { kind: "app.note", data: { text: "no socket" } },
          });

          const page = yield* chat.entries();

          expect(page.items[0]?.kind).toBe("app.note");
          expect(page.items[0]?.data).toStrictEqual({ text: "no socket" });
        }),
      ),
    );

    it.effect("streams a conversation with a snapshot first", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const client = yield* AgentApi.clientInProcess(agent);

          const first = yield* client
            .conversation(agent.conversationId)
            .watch()
            .pipe(Stream.take(1), Stream.runHead);

          expect(Option.isSome(first)).toBe(true);
          expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");
        }),
      ),
    );

    it.effect("runs declared middleware before the handler and fails with its typed error", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const client = yield* Api.clientInProcess(agent).pipe(Effect.provide(SessionLive));

          const failure = yield* client
            .conversation(agent.conversationId)
            .submit({
              type: "write",
              entry: { kind: "app.note", data: { text: "never" } },
            })
            .pipe(Effect.flip);

          expect(failure._tag).toBe("Unauthorized");

          const page = yield* client.conversation(agent.conversationId).entries();
          expect(page.items).toStrictEqual([]);
        }),
      ),
    );

    it.effect("provides one shared client through AgentApi.Client", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          yield* Effect.gen(function* () {
            const writer = yield* AgentApi.Client;
            const reader = yield* AgentApi.Client;

            yield* writer.conversation(agent.conversationId).submit({
              type: "write",
              entry: { kind: "app.note", data: { text: "shared" } },
            });

            const page = yield* reader.conversation(agent.conversationId).entries();
            expect(page.items[0]?.data).toStrictEqual({ text: "shared" });
          }).pipe(Effect.provide(AgentApi.layerClientInProcess(agent)));
        }),
      ),
    );

    it.effect("asks one question and returns its settled submission", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const faux = fauxProvider();
          faux.setResponses([fauxAssistantMessage([fauxText("answered")])]);

          const answering = createModels();
          answering.setProvider(faux.provider);

          const Answering = Agent.define("ApiAsk", {
            models: answering,
            conversationCreated: (tx, conversation) =>
              configure(tx, conversation.id, { model: { provider: "faux", modelId: "faux-1" } }),
          });

          const agent = yield* PiDurable(Answering);
          const client = yield* AgentApi.clientInProcess(agent);

          const settled = yield* client.conversation(agent.conversationId).ask("what is durable?");

          expect(settled.status).toBe("done");
          expect(settled.conversationId).toBe(agent.conversationId);
        }),
      ),
    );
  });
});

describe("AgentApi.clientInProcess conformance", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    for (const testCase of apiConformance()) {
      it.effect(testCase.name, () =>
        Effect.scoped(
          Effect.gen(function* () {
            const agent = yield* PiDurable({ models });
            const client = yield* AgentApi.clientInProcess(agent);

            yield* testCase.run({ client, root: agent.conversationId });
          }),
        ),
      );
    }
  });
});

// ------------------------------------------------------------------ middleware

/** A caller the middleware refuses. */
class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()(
  "Unauthorized",
  {},
) {}

/** The middleware an app declares: authentication before every call. */
class Session extends RpcMiddleware.Service<Session>()("test/Session", { error: Unauthorized }) {}

/** Refuses `Submit`; every other call runs untouched. */
const SessionLive = Layer.succeed(Session, (effect, { rpc }) =>
  Predicate.isTagged(rpc, "Submit") ? Effect.fail(Unauthorized.make()) : effect,
);

const Api = AgentApi.make("TestApi", { middleware: [Session] });
