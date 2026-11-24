import { agentProtocolHttp, makeAgentAtoms } from "@potion.run/pi-alchemy";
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

const openAtoms = (sessionId: string) => {
  const Agent = makeAgentAtoms(
    ChatApi,
    agentProtocolHttp(`https://example.com/api/sessions/${sessionId}/api/agent`).pipe(
      Layer.provide(workerHttpClient()),
    ),
  );
  const registry = AtomRegistry.make();
  const submit = Agent.mutation("Submit");

  registry.mount(submit);

  return { registry, submit };
};

const writeDraft = (commandId: string) => ({
  conversationId: 1,
  commandId,
  draft: { type: "write" as const, entry: { kind: "app.note", data: { text: "from atoms" } } },
});

describe("AgentApi atoms", () => {
  it("submits a write through the mutation atom with the caller header", async () => {
    const { registry, submit } = openAtoms("atom-submit");

    try {
      const accepted = await settled(registry, submit, () => {
        registry.set(submit, {
          payload: writeDraft("atom-write"),
          headers: { "x-chat-user": "Alice" },
        });
      });

      expect(accepted.conversationId).toBe(1);
    } finally {
      registry.dispose();
    }
  });

  it("refuses a mutation without the caller header", async () => {
    const { registry, submit } = openAtoms("atom-refused");

    try {
      const refused = await settled(registry, submit, () => {
        registry.set(submit, { payload: writeDraft("atom-refused") });
      }).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(Error);
      expect(String(refused)).toContain("x-chat-user");
    } finally {
      registry.dispose();
    }
  });
});
