import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/worker.ts";

type PresenceFrame = {
  readonly type: string;
  readonly conversationId?: number;
  readonly usernames?: readonly string[];
};

const presenceUrl = (sessionId: string, username: string): string =>
  `https://example.com/api/sessions/${sessionId}/presence?username=${encodeURIComponent(username)}`;

const jsonMessages = (socket: WebSocket) => {
  const queued: unknown[] = [];
  const waiting: Array<(value: unknown) => void> = [];

  socket.addEventListener("message", (event) => {
    const value: unknown = JSON.parse(String(event.data));
    const resolve = waiting.shift();

    if (resolve === undefined) queued.push(value);
    else resolve(value);
  });

  const next = <T>(): Promise<T> => {
    const value = queued.shift();

    return value === undefined
      ? new Promise((resolve) => waiting.push((message) => resolve(message as T)))
      : Promise.resolve(value as T);
  };

  const nextMatching = async <T>(predicate: (value: T) => boolean): Promise<T> => {
    for (;;) {
      const value = await next<T>();

      if (predicate(value)) return value;
    }
  };

  return { next, nextMatching };
};

const openPresence = async (sessionId: string, username: string): Promise<WebSocket> => {
  const response = await exports.default.fetch(presenceUrl(sessionId, username), {
    headers: { Upgrade: "websocket" },
  });

  expect(response.status).toBe(101);

  const socket = response.webSocket;

  if (socket === null) throw new Error("The presence route did not upgrade the connection");

  socket.accept();

  return socket;
};

const isTypingFrame =
  (conversationId: number, usernames: readonly string[]) =>
  (frame: PresenceFrame): boolean =>
    frame.type === "typing" &&
    frame.conversationId === conversationId &&
    frame.usernames?.join("\u0000") === usernames.join("\u0000");

describe("presence", () => {
  it("broadcasts typing between sockets and clears it on request", async () => {
    const sessionId = "presence-typing";
    const alice = await openPresence(sessionId, "Alice");
    const bob = await openPresence(sessionId, "Bob");
    const aliceMessages = jsonMessages(alice);
    const bobMessages = jsonMessages(bob);

    // A non-typing tab still announces the conversation it watches.
    bob.send(JSON.stringify({ type: "typing", conversationId: 1, typing: false }));

    alice.send(JSON.stringify({ type: "typing", conversationId: 1, typing: true }));

    await expect(
      bobMessages.nextMatching<PresenceFrame>(isTypingFrame(1, ["Alice"])),
    ).resolves.toEqual({
      type: "typing",
      conversationId: 1,
      usernames: ["Alice"],
    });
    // The sender sees the conversation without itself in the typers.
    await expect(aliceMessages.nextMatching<PresenceFrame>(isTypingFrame(1, []))).resolves.toEqual({
      type: "typing",
      conversationId: 1,
      usernames: [],
    });

    alice.send(JSON.stringify({ type: "typing", conversationId: 1, typing: false }));

    await expect(bobMessages.nextMatching<PresenceFrame>(isTypingFrame(1, []))).resolves.toEqual({
      type: "typing",
      conversationId: 1,
      usernames: [],
    });

    alice.close(1000, "test complete");
    bob.close(1000, "test complete");
  });

  it("clears typing when the typer disconnects", async () => {
    const sessionId = "presence-close";
    const alice = await openPresence(sessionId, "Alice");
    const bob = await openPresence(sessionId, "Bob");
    const bobMessages = jsonMessages(bob);

    bob.send(JSON.stringify({ type: "typing", conversationId: 1, typing: false }));
    alice.send(JSON.stringify({ type: "typing", conversationId: 1, typing: true }));

    await expect(
      bobMessages.nextMatching<PresenceFrame>(isTypingFrame(1, ["Alice"])),
    ).resolves.toMatchObject({ usernames: ["Alice"] });

    alice.close(1000, "leaving");

    await expect(bobMessages.nextMatching<PresenceFrame>(isTypingFrame(1, []))).resolves.toEqual({
      type: "typing",
      conversationId: 1,
      usernames: [],
    });

    bob.close(1000, "test complete");
  });

  it("clears typing in the old conversation when a socket changes conversation", async () => {
    const sessionId = "presence-switch";
    const alice = await openPresence(sessionId, "Alice");
    const bob = await openPresence(sessionId, "Bob");
    const carol = await openPresence(sessionId, "Carol");
    const bobMessages = jsonMessages(bob);
    const carolMessages = jsonMessages(carol);

    bob.send(JSON.stringify({ type: "typing", conversationId: 1, typing: false }));
    carol.send(JSON.stringify({ type: "typing", conversationId: 2, typing: false }));
    alice.send(JSON.stringify({ type: "typing", conversationId: 1, typing: true }));

    await expect(
      bobMessages.nextMatching<PresenceFrame>(isTypingFrame(1, ["Alice"])),
    ).resolves.toMatchObject({ usernames: ["Alice"] });

    alice.send(JSON.stringify({ type: "typing", conversationId: 2, typing: true }));

    await expect(bobMessages.nextMatching<PresenceFrame>(isTypingFrame(1, []))).resolves.toEqual({
      type: "typing",
      conversationId: 1,
      usernames: [],
    });
    await expect(
      carolMessages.nextMatching<PresenceFrame>(isTypingFrame(2, ["Alice"])),
    ).resolves.toEqual({
      type: "typing",
      conversationId: 2,
      usernames: ["Alice"],
    });

    alice.close(1000, "test complete");
    bob.close(1000, "test complete");
    carol.close(1000, "test complete");
  });

  it("closes a socket that sends a malformed presence frame", async () => {
    const socket = await openPresence("presence-invalid", "Alice");
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", resolve, { once: true }),
    );

    socket.send("{");

    await expect(closed).resolves.toMatchObject({ code: 1002 });
  });

  it("rejects non-upgrades and unknown session paths at the Worker", async () => {
    const nonGet = await worker.fetch(
      new Request(presenceUrl("presence-routes", "Alice"), { method: "POST" }),
      env,
    );
    expect(nonGet.status).toBe(405);
    expect(nonGet.headers.get("Allow")).toBe("GET");
    await nonGet.body?.cancel();

    const nonUpgrade = await worker.fetch(
      new Request(presenceUrl("presence-routes", "Alice")),
      env,
    );
    expect(nonUpgrade.status).toBe(426);
    expect(nonUpgrade.headers.get("Upgrade")).toBe("websocket");
    await nonUpgrade.body?.cancel();

    const unknown = await worker.fetch(
      new Request("https://example.com/api/sessions/presence-routes/extra", {
        headers: { Upgrade: "websocket" },
      }),
      env,
    );
    expect(unknown.status).toBe(404);
    await unknown.body?.cancel();
  });
});
