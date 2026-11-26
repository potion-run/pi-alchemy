import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ConversationTranscript,
  type ConversationView,
  type Cursor,
  type EntryQuery,
  type EntryRecord,
  type Page,
  type TranscriptItem,
  type TranscriptView,
} from "@earendil-works/pi-durable";

/** A stretch of a transcript the client has to fill before it reads continuously. */
export type TranscriptGap = Extract<TranscriptItem, { readonly kind: "gap" }>;

/** Loads one page for a conversation; the app supplies the transport. */
export type PageLoader = (
  conversationId: number,
  query: Omit<EntryQuery, "conversationId">,
  limit: number,
) => Promise<Page<EntryRecord, Cursor>>;

/**
 * One stateful `ConversationTranscript` per conversation, plus the pages its
 * loader fetches. A live view is folded in with `merge`, and history pages are
 * requested with `loadEarlier`/`fillGap`.
 *
 * Pages for one conversation are serialized because the clients this serves (an
 * Atom, a Foldkit Command) expose one result at a time, and two in-flight pages
 * would race the transcript's cursor. The store is framework-free and
 * browser-safe: give it a loader over `AgentApi`
 * (`client.conversation(id).entries`) and keep the store beside the page that
 * owns the conversation.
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

    // A failed page must not poison the next one: the transcript keeps its
    // cursor, and the app's retry is the next request.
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

/** A page's transcript store: one live view per conversation, and its history. */
export type TranscriptStore = ReturnType<typeof makeTranscriptStore>;
