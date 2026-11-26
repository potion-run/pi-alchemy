import { makeTranscriptStore, type TranscriptStore } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ChatApi } from "../../auth.ts";
import { sessionAgentPath } from "../../routes.ts";

export type { PageLoader, TranscriptGap, TranscriptStore } from "@potion.run/pi-alchemy";

/**
 * The store behind one session page's transcript. History pages use the
 * published AgentApi over HTTP, while the live view rides the session's
 * hibernating socket; both read the same conversation. The page has one store,
 * so module scope is the page's lifetime.
 */
const stores = new Map<string, TranscriptStore>();

export const transcriptStoreFor = (sessionId: string, username: string): TranscriptStore => {
  const key = `${sessionId}\n${username}`;
  const existing = stores.get(key);

  if (existing !== undefined) return existing;

  const url = sessionAgentPath(sessionId);
  const headers = { "x-chat-user": username };
  const store = makeTranscriptStore((conversationId, query, limit) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* ChatApi.clientHttp(url).pipe(Effect.provide(FetchHttpClient.layer));

          return yield* client
            .conversation(conversationId)
            .entries({ ...query, take: limit }, { headers });
        }),
      ),
    ),
  );

  stores.set(key, store);

  return store;
};
