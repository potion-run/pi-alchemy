import { normalizeUsername, USER_COOKIE } from "../identity.ts";

export { MAX_USERNAME_CHARACTERS } from "../identity.ts";

const USERNAME_STORAGE_KEY = "pi-durable.username";

/**
 * Mirror the display name into a cookie. The browser WebSocket API cannot set
 * `x-chat-user` on a handshake, so the live-read socket reads this instead.
 * This is the demo's display name, not an authentication cookie.
 */
const rememberCookie = (username: string): void => {
  try {
    document.cookie = `${USER_COOKIE}=${encodeURIComponent(username)}; Path=/; SameSite=Lax`;
  } catch {
    // A browser that refuses cookies still gets the name on every HTTP call.
  }
};

export function loadUsername(): string | undefined {
  try {
    const stored = normalizeUsername(window.localStorage.getItem(USERNAME_STORAGE_KEY) ?? "");

    if (stored.length === 0) return undefined;

    // Sessions stored before the cookie existed still need the socket identity.
    rememberCookie(stored);

    return stored;
  } catch {
    return undefined;
  }
}

export function saveUsername(value: string): string {
  const username = normalizeUsername(value);
  if (username.length === 0) throw new Error("Enter a display name");
  rememberCookie(username);
  try {
    window.localStorage.setItem(USERNAME_STORAGE_KEY, username);
  } catch {
    return username;
  }
  return username;
}
