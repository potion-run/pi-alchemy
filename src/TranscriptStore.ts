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

    const settled = next.then(
      () => undefined,
      () => undefined,
    );

    tails.set(conversationId, settled);

    // A drained conversation does not need a queue entry: the next page starts
    // from a resolved promise, and a long-lived page does not keep one promise
    // per conversation it ever read.
    void settled.then(() => {
      if (tails.get(conversationId) === settled) tails.delete(conversationId);
    });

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
    /**
     * Drop one conversation's transcript, for a page that leaves the
     * conversation. A later `transcript` call starts from a fresh merge. An
     * in-flight page stays in the queue, so the reopened transcript still waits
     * behind it instead of starting a second load beside it.
     */
    dispose: (conversationId: number): void => {
      transcripts.delete(conversationId);
    },
  };
};

/** A page's transcript store: one live view per conversation, and its history. */
export type TranscriptStore = ReturnType<typeof makeTranscriptStore>;
