/** A browser asks to type in one conversation; the hub never persists it. */
export type PresenceClientMessage = {
  readonly type: "typing";
  readonly conversationId: number;
  readonly typing: boolean;
};

/** The typers one conversation's watchers should see, excluding themselves. */
export type PresenceServerMessage = {
  readonly type: "typing";
  readonly conversationId: number;
  readonly usernames: readonly string[];
};

export const isPositiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** A malformed presence frame is ignored rather than closing the whole session tab. */
export const parsePresenceClientMessage = (message: string): PresenceClientMessage | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    return undefined;
  }

  if (typeof value !== "object" || value === null) return undefined;

  const frame = value as Record<string, unknown>;

  return frame.type === "typing" &&
    isPositiveId(frame.conversationId) &&
    typeof frame.typing === "boolean"
    ? {
        type: "typing",
        conversationId: frame.conversationId,
        typing: frame.typing,
      }
    : undefined;
};

/** Read a hub frame; anything else is ignored by the browser rather than treated as an error. */
export const parsePresenceServerMessage = (message: string): PresenceServerMessage | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    return undefined;
  }

  if (typeof value !== "object" || value === null) return undefined;

  const frame = value as Record<string, unknown>;

  return frame.type === "typing" &&
    isPositiveId(frame.conversationId) &&
    Array.isArray(frame.usernames) &&
    frame.usernames.every((username) => typeof username === "string")
    ? {
        type: "typing",
        conversationId: frame.conversationId,
        usernames: frame.usernames as string[],
      }
    : undefined;
};

export const presenceMessage = (conversationId: number, usernames: readonly string[]): string =>
  JSON.stringify({
    type: "typing",
    conversationId,
    usernames,
  } satisfies PresenceServerMessage);
