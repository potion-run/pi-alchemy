import { agentProtocolHttp, makeAgentChat } from "@potion.run/pi-alchemy";
import { exports } from "cloudflare:workers";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vitest";
import { ChatApi } from "../src/auth.ts";
import { makePageEntries } from "../src/client/page-entries.ts";
import { settledAtom } from "../src/client/settled-atom.ts";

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

/** Subscribe before writing, so a result that settles immediately is never missed. */
const settled = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  write: () => void,
): Promise<A> =>
  new Promise((resolve, reject) => {
    const unsubscribe = registry.subscribe(atom, (value) => {
      if (value.waiting) return;

      if (AsyncResult.isSuccess(value)) {
        unsubscribe();
        resolve(value.value);
        return;
      }

      if (AsyncResult.isFailure(value)) {
        unsubscribe();
        reject(Cause.squash(value.cause));
      }
    });

    write();
  });

const openChat = (sessionId: string, headers?: Record<string, string>) => {
  const chat = makeAgentChat(
    ChatApi,
    agentProtocolHttp(`https://example.com/api/sessions/${sessionId}/api/agent`).pipe(
      Layer.provide(workerHttpClient()),
    ),
    headers === undefined ? {} : { headers },
  );
  const registry = AtomRegistry.make();
  const submit = chat.Submit;

  registry.mount(submit);

  return { chat, registry, submit };
};

const writeDraft = (commandId: string) => ({
  conversationId: 1,
  commandId,
  draft: {
    type: "write" as const,
    entry: { kind: "app.note", data: { text: "from the chat client" } },
  },
});

describe("AgentChat client", () => {
  it("submits a write through the per-session client with its caller header", async () => {
    const { registry, submit } = openChat("chat-submit", { "x-chat-user": "Alice" });

    try {
      const accepted = await settled(registry, submit, () => {
        registry.set(submit, writeDraft("chat-write"));
      });

      expect(accepted.conversationId).toBe(1);
    } finally {
      registry.dispose();
    }
  });

  it("refuses a write without the caller header", async () => {
    const { registry, submit } = openChat("chat-refused");

    try {
      const refused = await settled(registry, submit, () => {
        registry.set(submit, writeDraft("chat-refused"));
      }).catch((error: unknown) => error);

      expect(refused).toMatchObject({
        _tag: "Rejected",
        rejection: { message: expect.stringContaining("x-chat-user") },
      });
    } finally {
      registry.dispose();
    }
  });

  it("pages the transcript through the app atom with the caller header", async () => {
    const { chat, registry } = openChat("chat-page");

    try {
      const page = await settledAtom(
        registry,
        makePageEntries(chat, { "x-chat-user": "Alice" })(1),
        {
          query: { order: "ascending" },
          limit: 10,
        },
      );

      expect(Array.isArray(page.items)).toBe(true);
    } finally {
      registry.dispose();
    }
  });

  it("refuses a page without the caller header", async () => {
    const { chat, registry } = openChat("chat-page-refused");

    try {
      const refused = await settledAtom(registry, makePageEntries(chat, {})(1), {
        query: {},
        limit: 10,
      }).catch((error: unknown) => error);

      expect(refused).toMatchObject({ message: expect.stringContaining("x-chat-user") });
    } finally {
      registry.dispose();
    }
  });
});
