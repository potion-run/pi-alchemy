import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ConversationTranscript,
  type Cursor,
  type EntryQuery,
  type EntryRecord,
  type Page,
  type TranscriptItem,
  type TranscriptView,
  type ConversationView,
} from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ChatApi } from "../../auth.ts";
import { sessionAgentPath } from "../../routes.ts";

export type TranscriptGap = Extract<TranscriptItem, { readonly kind: "gap" }>;

export type PageLoader = (
  conversationId: number,
  query: Omit<EntryQuery, "conversationId">,
  limit: number,
) => Promise<Page<EntryRecord, Cursor>>;

/**
 * One stateful transcript per conversation, plus the pages its loader fetches.
 * Pages for a conversation are serialized because the atom that runs them
 * exposes one result at a time.
 */
export const makeTranscriptStore = (loadPage: PageLoader) => {
  const transcripts = new Map<number, ConversationTranscript>();
  const tails = new Map<number, Promise<void>>();

  const page = (
    conversationId: number,
    query: Omit<EntryQuery, "conversationId">,
    limit: number,
  ): Promise<Page<EntryRecord, Cursor>> => {
    const previous = tails.get(conversationId) ?? Promise.resolve();
    const next = previous.then(
      () => loadPage(conversationId, query, limit),
      () => loadPage(conversationId, query, limit),
    );

    tails.set(
      conversationId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );

    return next;
  };

  const transcript = (conversationId: number): ConversationTranscript => {
    const existing = transcripts.get(conversationId);

    if (existing !== undefined) return existing;

    const created = new ConversationTranscript((query, limit) =>
      page(conversationId, query, limit),
    );

    transcripts.set(conversationId, created);

    return created;
  };

  return {
    transcript,
    merge: (conversationId: number, view: ConversationView): TranscriptView =>
      transcript(conversationId).merge(view),
    loadEarlier: (conversationId: number): Promise<TranscriptView> =>
      transcript(conversationId).loadEarlier(BACKGROUND_CONTEXT),
    fillGap: (conversationId: number, gap: TranscriptGap): Promise<TranscriptView> =>
      transcript(conversationId).fillGap(gap, BACKGROUND_CONTEXT),
  };
};

export type TranscriptStore = ReturnType<typeof makeTranscriptStore>;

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
