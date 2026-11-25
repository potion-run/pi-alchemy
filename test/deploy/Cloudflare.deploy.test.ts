import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { expect } from "@effect/vitest";
import { localState } from "alchemy";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe } from "vitest";
import { AgentApi } from "../../src/AgentApi.ts";
import { agentWebSocketClient } from "../../src/AgentWebSocket.ts";
import Stack from "./fixtures/Stack.ts";

/**
 * A live deploy needs the account and the model secret the fixture Stack
 * declares. Passive writes never call the model, so the OpenAI key only has to
 * satisfy the Worker secret; no tokens are spent.
 */
// oxlint-disable effecttsgo/process-env -- the live suite is opt-in from the shell: the keys pick `describe.skipIf` at module load, before Effect's runtime exists.
const enabled =
  (process.env.CLOUDFLARE_API_TOKEN?.length ?? 0) > 0 &&
  (process.env.CLOUDFLARE_ACCOUNT_ID?.length ?? 0) > 0 &&
  (process.env.OPENAI_API_KEY?.length ?? 0) > 0;

/** Keep the scratch stack for inspection after a failed or iterated run. */
const keep = (process.env.NO_DESTROY?.length ?? 0) > 0;
// oxlint-enable effecttsgo/process-env

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  state: localState(),
});

describe.skipIf(!enabled)("Cloudflare deploy (live)", () => {
  const stack = beforeAll(deploy(Stack));

  afterAll.skipIf(keep)(destroy(Stack));

  test(
    "commits and reads back through the deployed Worker",
    Effect.gen(function* () {
      const { url } = yield* stack;
      const client = yield* AgentApi.clientHttp(`${url}/api/agent`);

      yield* client.conversation(ROOT_CONVERSATION_ID).submit(
        {
          type: "write",
          entry: { kind: "deploy.note", data: { text: "deployed" } },
        },
        { commandId: "live-deploy-note" },
      );

      const page = yield* client.conversation(ROOT_CONVERSATION_ID).entries();

      expect(page.items[0]?.kind).toBe("deploy.note");
      expect(page.items[0]?.data).toStrictEqual({ text: "deployed" });
    }),
  );

  test(
    "opens a live snapshot over the deployed socket",
    Effect.gen(function* () {
      const { url } = yield* stack;
      const client = yield* agentWebSocketClient(`${url}/api/agent/live`);

      const first = yield* client
        .conversation(ROOT_CONVERSATION_ID)
        .watch()
        .pipe(Stream.take(1), Stream.runHead);

      expect(Option.isSome(first)).toBe(true);
      expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");
    }),
  );
});
