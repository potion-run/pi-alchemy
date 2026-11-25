import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { USER_COOKIE } from "../src/identity.ts";

const origin = "https://example.com";

const livePath = (sessionId: string): string =>
  `/api/sessions/${encodeURIComponent(sessionId)}/api/agent/live`;

const liveUrl = (sessionId: string): string => `${origin}${livePath(sessionId)}`;

const displayNameCookie = (username: string): string =>
  `${USER_COOKIE}=${encodeURIComponent(username)}`;

/** Upgrade through the Worker and return the browser half, accepted and ready to close. */
const openLive = async (sessionId: string, headers: Record<string, string>): Promise<WebSocket> => {
  const response = await exports.default.fetch(liveUrl(sessionId), { headers });

  expect(response.status).toBe(101);

  const socket = response.webSocket;

  if (socket === null) throw new Error("The live route did not upgrade the connection");

  socket.accept();

  return socket;
};

describe("agent live route", () => {
  it("upgrades with the display-name cookie and no x-chat-user header", async () => {
    const socket = await openLive("agent-live-cookie", {
      Upgrade: "websocket",
      Cookie: displayNameCookie("Alice"),
    });

    // The socket is the Durable Object's hibernating live-read transport; a
    // browser cannot set `x-chat-user` on a handshake, so the cookie is the
    // only identity it can carry.
    expect(socket.readyState).toBe(WebSocket.OPEN);

    socket.close(1000, "test complete");
  }, 30_000);

  it("upgrades with the x-chat-user header when a non-browser client sends it", async () => {
    const socket = await openLive("agent-live-header", {
      Upgrade: "websocket",
      "x-chat-user": "Bob",
    });

    socket.close(1000, "test complete");
  }, 30_000);

  it("refuses an anonymous upgrade before accepting a socket", async () => {
    const response = await exports.default.fetch(liveUrl("agent-live-anonymous"), {
      headers: { Upgrade: "websocket" },
    });

    expect(response.status).toBe(401);
    await response.body?.cancel();
  }, 30_000);

  it("answers a plain GET on the live route with 426", async () => {
    const response = await exports.default.fetch(liveUrl("agent-live-not-upgrade"), {
      headers: { Cookie: displayNameCookie("Alice") },
    });

    expect(response.status).toBe(426);
    expect(response.headers.get("Upgrade")).toBe("websocket");
    await response.body?.cancel();
  }, 30_000);
});
