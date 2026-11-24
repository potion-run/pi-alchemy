import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { agentWebSocketClient, agentWebSocketHandler } from "../src/AgentWebSocket.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable } from "../src/PiDurable.ts";
import { apiConformance } from "./fixtures/ApiConformance.ts";
import { constructorOf, linkedConnections } from "./fixtures/WebSocketPair.ts";

const models = createModels();

const PATH = "/api/agent/live";

describe("agentWebSocket", () => {
  it.layer(MemoryHost(), { buildPerTest: true, excludeTestServices: true })((it) => {
    it.effect("rejects a plain request with 426, and an upgrade it cannot serve with 501", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler, dispose } = agentWebSocketHandler(agent, { path: PATH });

        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const plain = yield* Effect.promise(() => handler(new Request(`http://test${PATH}`)));

        expect(plain.status).toBe(426);
        expect(plain.headers.get("upgrade")).toBe("websocket");

        const upgrade = yield* Effect.promise(() =>
          handler(new Request(`http://test${PATH}`, { headers: { Upgrade: "websocket" } })),
        );

        expect(upgrade.status).toBe(501);
      }),
    );

    it.effect("streams a snapshot first over a socket, and calls ride the same socket", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const clients = yield* linkedConnections(agent, 1);

          const client = yield* agentWebSocketClient("http://test/api/agent/live", {
            webSocketConstructor: constructorOf(clients),
          });

          const accepted = yield* client.conversation(agent.conversationId).submit(
            {
              type: "write",
              entry: { kind: "app.note", data: { text: "pushed over a socket" } },
            },
            { commandId: "websocket-write" },
          );

          expect(accepted.conversationId).toBe(agent.conversationId);

          const first = yield* client
            .conversation(agent.conversationId)
            .watch()
            .pipe(Stream.take(1), Stream.runHead);

          expect(Option.isSome(first)).toBe(true);
          expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");

          const entries = yield* client.conversation(agent.conversationId).entries();

          expect(entries.items[0]?.kind).toBe("app.note");
          expect(entries.items[0]?.data).toStrictEqual({ text: "pushed over a socket" });
        }),
      ),
    );

    for (const testCase of apiConformance()) {
      it.effect(`over a socket: ${testCase.name}`, () =>
        Effect.scoped(
          Effect.gen(function* () {
            const agent = yield* PiDurable({ models });
            // The RPC client dials again when it reconnects, so leave spare pairs.
            const clients = yield* linkedConnections(agent, 4);

            const client = yield* agentWebSocketClient("http://test/api/agent/live", {
              webSocketConstructor: constructorOf(clients),
            });

            yield* testCase.run({ client, root: agent.conversationId });
          }),
        ),
      );
    }
  });
});
