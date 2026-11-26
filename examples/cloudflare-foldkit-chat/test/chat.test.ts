import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { AgentClient } from "@potion.run/pi-alchemy";
import { evictDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { ChatApi } from "../src/auth.ts";
import { attributedPrompt } from "../src/identity.ts";
import { sessionAgentPath, sessionPath } from "../src/routes.ts";

const root = ROOT_CONVERSATION_ID;

const auth = (username: string) => ({ headers: { "x-chat-user": username } });

/** Routes the RPC client's HTTP requests through the Worker, as the browser does. */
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

const withAgent = <A, E>(
  sessionId: string,
  use: (client: AgentClient) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* ChatApi.clientHttp(
          `https://example.com${sessionAgentPath(sessionId)}`,
        ).pipe(Effect.provide(workerHttpClient()));

        return yield* use(client);
      }),
    ),
  );

const entryText = (entry: {
  readonly model?: readonly { readonly role: string; readonly content: unknown }[];
}): string => {
  const message = entry.model?.[0];

  if (message === undefined) return "";

  return typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? message.content
          .flatMap((part) =>
            typeof part === "object" &&
            part !== null &&
            "type" in part &&
            part.type === "text" &&
            "text" in part
              ? [String(part.text)]
              : [],
          )
          .join("\n")
      : "";
};

describe("Cloudflare Foldkit chat", () => {
  it("creates an opaque session URL", async () => {
    const response = await exports.default.fetch("https://example.com/api/sessions", {
      method: "POST",
    });

    expect(response.status).toBe(201);
    const result = await response.json<{ sessionId: string; url: string }>();
    expect(result.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.url).toBe(sessionPath(result.sessionId));
  });

  it("answers an attributed prompt with the emulate.dev OpenAI endpoint", async () => {
    const sessionId = "foldkit-emulate-openai";
    const text = attributedPrompt("Alice", "hello from the foldkit suite");

    await withAgent(sessionId, (client) =>
      Effect.gen(function* () {
        const accepted = yield* client
          .conversation(root)
          .submit(
            { type: "input", content: text, whenBusy: "followUp" },
            { ...auth("Alice"), commandId: "foldkit-emulate-1" },
          );
        const settled = yield* client.conversation(root).wait(accepted.submissionId, auth("Alice"));

        expect(settled.status).toBe("done");

        const page = yield* client.conversation(root).entries({}, auth("Alice"));
        const assistant = page.items.find((entry) => entry.model?.[0]?.role === "assistant");

        expect(assistant).toBeDefined();
        expect(entryText(assistant!)).toContain("hello from the foldkit suite");
      }),
    );
  }, 30_000);

  it("keeps a committed write across an object eviction", async () => {
    const sessionId = "foldkit-eviction";
    const note = {
      type: "write",
      entry: { kind: "app.note", data: { text: "survives" } },
    } as const;

    await withAgent(sessionId, (client) =>
      client.conversation(root).submit(note, { ...auth("Alice"), commandId: "note-1" }),
    );

    await evictDurableObject(env.SESSIONS.getByName(sessionId));

    await withAgent(sessionId, (client) =>
      Effect.gen(function* () {
        const page = yield* client.conversation(root).entries({}, auth("Alice"));

        expect(page.items[0]?.kind).toBe("app.note");
        expect(page.items[0]?.data).toStrictEqual({ text: "survives" });
      }),
    );
  });

  it("refuses a call without the demo's caller identity", async () => {
    const sessionId = "foldkit-identity";

    await withAgent(sessionId, (client) =>
      Effect.gen(function* () {
        const refused = yield* client.Conversations.list().pipe(Effect.flip);

        expect(refused._tag).toBe("AgentApiError");
        expect("message" in refused ? refused.message : "").toContain("Fix:");

        yield* client.Conversations.list(auth("Alice"));
      }),
    );
  });
});
