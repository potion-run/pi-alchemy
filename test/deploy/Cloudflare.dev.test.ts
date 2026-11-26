import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { expect } from "@effect/vitest";
import { localState } from "alchemy";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AgentApi } from "../../src/AgentApi.ts";
import { agentWebSocketClient } from "../../src/AgentWebSocket.ts";
import Stack from "./fixtures/Stack.ts";

/**
 * A passive write never calls the model, so a placeholder key only has to
 * satisfy the Worker secret the declaration reads at apply time.
 */
// oxlint-disable-next-line effecttsgo/process-env -- the placeholder key only has to satisfy the Worker secret the declaration reads at apply time.
process.env.OPENAI_API_KEY ??= "test-openai-key";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  state: localState(),
  dev: true,
});

const stack = beforeAll(deploy(Stack));

afterAll(destroy(Stack));

test(
  "commits and reads back through a local Worker",
  Effect.gen(function* () {
    const { url } = yield* stack;
    const client = yield* AgentApi.clientHttp(`${url}/api/agent`);

    yield* client
      .conversation(ROOT_CONVERSATION_ID)
      .submit(
        { type: "write", entry: { kind: "deploy.note", data: { text: "local" } } },
        { commandId: "local-deploy-note" },
      );

    const page = yield* client.conversation(ROOT_CONVERSATION_ID).entries();

    expect(page.items[0]?.kind).toBe("deploy.note");
    expect(page.items[0]?.data).toStrictEqual({ text: "local" });
  }),
);

test(
  "opens a live snapshot over the local socket",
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

test(
  "rewrites a session-prefixed Api route",
  Effect.gen(function* () {
    const { url } = yield* stack;
    const client = yield* AgentApi.clientHttp(`${url}/api/sessions/demo/api/agent`);

    yield* client
      .conversation(ROOT_CONVERSATION_ID)
      .submit(
        { type: "write", entry: { kind: "deploy.note", data: { text: "rewritten" } } },
        { commandId: "local-deploy-rewritten" },
      );

    const page = yield* client.conversation(ROOT_CONVERSATION_ID).entries();

    expect(page.items[0]?.kind).toBe("deploy.note");
    expect(page.items[0]?.data).toStrictEqual({ text: "rewritten" });
  }),
);

test(
  "rewrites a session-prefixed live route",
  Effect.gen(function* () {
    const { url } = yield* stack;
    const client = yield* agentWebSocketClient(`${url}/api/sessions/demo/api/agent/live`);

    const first = yield* client
      .conversation(ROOT_CONVERSATION_ID)
      .watch()
      .pipe(Stream.take(1), Stream.runHead);

    expect(Option.isSome(first)).toBe(true);
    expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");
  }),
);

test(
  "maps a remote object failure to AgentApiError",
  Effect.gen(function* () {
    const { url } = yield* stack;
    const client = yield* AgentApi.clientHttp(`${url}/api/sessions/demo/api/agent`);

    const failure = yield* client.conversation(999_999).entries().pipe(Effect.flip);

    expect(failure._tag).toBe("AgentApiError");
  }),
);
