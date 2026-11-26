import { ConversationTranscript } from "@earendil-works/pi-durable";

/**
 * The page's whole transcript for one session. The live watch sends a window,
 * and this keeps the entries the window has dropped, so a long coding session
 * still renders from the first prompt. Paging is deliberately absent: the
 * session page is one conversation, and the sandbox is the durable artifact.
 */
const stores = new Map<string, ConversationTranscript>();

export const transcriptFor = (sessionId: string): ConversationTranscript => {
  const existing = stores.get(sessionId);

  if (existing !== undefined) return existing;

  // An empty page loader: the live window is the whole transcript this demo
  // shows, and `merge` still keeps every entry it has seen.
  const transcript = new ConversationTranscript(async () => ({ items: [] }));

  stores.set(sessionId, transcript);

  return transcript;
};
