export const MAX_USERNAME_CHARACTERS = 40;

/**
 * The display name as a cookie, so a live WebSocket handshake can carry it.
 * The browser WebSocket API cannot set `x-chat-user`; this belongs to the
 * display-name demo, not to an authentication scheme.
 */
export const USER_COOKIE = "pi-durable-user";

/** The speaker attribution a prompt carries into the conversation. */
export const attributedPrompt = (username: string, content: string): string =>
  `[${username}]\n${content}`;

export function normalizeUsername(value: string): string {
  const normalized = value
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/[\[\]]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return Array.from(normalized).slice(0, MAX_USERNAME_CHARACTERS).join("");
}
