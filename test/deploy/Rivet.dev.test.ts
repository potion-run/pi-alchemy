import * as Docker from "@alchemy.run/docker";
import * as Rivet from "@alchemy.run/rivet";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { AgentApi } from "@potion.run/pi-alchemy";
import { agentWebSocketClient } from "@potion.run/pi-alchemy/AgentWebSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import ChatFront from "./rivet/ChatFront.ts";
import { ensureDockerSwarm, RIVET_FRONT_PORT } from "./rivet/Cluster.ts";

const testOptions = {
  providers: Layer.mergeAll(Docker.providers(), Rivet.providers()),
};

const { test, beforeAll, afterAll } = Test.make(testOptions);

const stack = Core.scratchStack(testOptions, "PiAlchemyRivetAgent", import.meta.url);

const url = `http://localhost:${RIVET_FRONT_PORT}`;

// oxlint-disable-next-line effecttsgo/process-env -- the opt-in gate is a test-run switch, not app configuration.
const enabled = process.env.RIVET_DEPLOY === "1";

// oxlint-disable-next-line effecttsgo/process-env -- keeping a scratch stack between runs is a test-run switch.
const keep = process.env.NO_DESTROY === "1";

describe.skipIf(!enabled)("agent on a local Rivet pool", () => {
  // oxlint-disable-next-line effecttsgo/floating-effect -- alchemy's test hook registers the deploy effect.
  beforeAll(
    Effect.gen(function* () {
      yield* ensureDockerSwarm;

      if (!keep) {
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the scratch stack carries the provider's error channel.
        yield* stack.destroy();
      }

      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the scratch stack carries the provider's error channel.
      const outputs = yield* stack.deploy(
        Effect.gen(function* () {
          const front = yield* ChatFront;

          return { front: front.name };
        }),
      );

      expect(outputs.front).toBeTruthy();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* AgentApi.clientHttp(`${url}/api/agent`);

          yield* client.Conversations.list().pipe(
            Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 40 }),
          );
        }),
      );
    }),
    { timeout: 400_000 },
  );

  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the scratch stack carries the provider's error channel.
  afterAll.skipIf(keep)(stack.destroy(), { timeout: 300_000 });

  test(
    "writes and reads through the published Api on a real pool",
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* AgentApi.clientHttp(`${url}/api/agent`);

        yield* client.conversation(ROOT_CONVERSATION_ID).submit(
          {
            type: "write",
            entry: { kind: "deploy.note", data: { text: "rivet" } },
          },
          { commandId: "rivet-deploy-note" },
        );

        const page = yield* client.conversation(ROOT_CONVERSATION_ID).entries();

        expect(page.items[0]?.kind).toBe("deploy.note");
        expect(page.items[0]?.data).toStrictEqual({ text: "rivet" });
      }),
    ),
  );

  test(
    "opens a live snapshot through the gateway",
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* agentWebSocketClient(`${url}/api/agent/live`);
        const conversation = client.conversation(ROOT_CONVERSATION_ID);
        const watch = conversation.watch();

        const first = yield* watch.pipe(Stream.take(1), Stream.runHead);

        // oxlint-disable-next-line effecttsgo/missed-pipeable-opportunity -- the Option predicate reads better than a pipe just to assert a snapshot.
        expect(Option.isSome(first)).toBe(true);
        expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");
      }),
    ),
  );
});
