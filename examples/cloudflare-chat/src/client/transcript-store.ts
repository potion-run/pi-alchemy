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
