import { AgentApi, makeTranscriptStore, type TranscriptStore } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { sessionAgentPath } from "../../routes.ts";

export type { PageLoader, TranscriptGap, TranscriptStore } from "@potion.run/pi-alchemy";

/**
 * The store behind one session page's transcript. The live watch sends a
 * window, and the store keeps every entry the window drops, so a long coding
 * session still renders from the first prompt; `loadEarlier` fetches the pages
 * before it over the published AgentApi, while the live view keeps riding the
 * session's hibernating socket. The page has one store, so module scope is the
 * page's lifetime.
 */
const stores = new Map<string, TranscriptStore>();

export const transcriptStoreFor = (sessionId: string): TranscriptStore => {
  const existing = stores.get(sessionId);

  if (existing !== undefined) return existing;

  const url = sessionAgentPath(sessionId);

  const store = makeTranscriptStore((conversationId, query, limit) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* AgentApi.clientHttp(url).pipe(
            Effect.provide(FetchHttpClient.layer),
          );

          return yield* client.conversation(conversationId).entries({ ...query, take: limit });
        }),
      ),
    ),
  );

  stores.set(sessionId, store);

  return store;
};
