import type { AgentLiveSocket } from "@potion.run/pi-alchemy";
import { normalizeUsername } from "./identity.ts";
import { parsePresenceClientMessage, presenceMessage } from "./presence-wire.ts";

/** The socket surface presence uses; both a workerd WebSocket and the agent's live socket satisfy it. */
type PresenceSocket = Pick<
  AgentLiveSocket,
  "send" | "close" | "serializeAttachment" | "deserializeAttachment"
>;

type PresenceAttachment = {
  readonly username: string;
  readonly conversationId?: number;
  readonly typing?: true;
};

const isAttachment = (value: unknown): value is PresenceAttachment => {
  if (typeof value !== "object" || value === null || !("username" in value)) return false;

  const attachment = value as Record<string, unknown>;

  return (
    typeof attachment.username === "string" &&
    (attachment.conversationId === undefined ||
      (typeof attachment.conversationId === "number" &&
        Number.isSafeInteger(attachment.conversationId) &&
        attachment.conversationId > 0)) &&
    (attachment.typing === undefined || attachment.typing === true)
  );
};

const attachmentOf = (socket: PresenceSocket): PresenceAttachment | undefined => {
  const value: unknown = socket.deserializeAttachment();

  return isAttachment(value) ? value : undefined;
};

const isReservedCloseCode = (code: number): boolean =>
  code === 1005 || code === 1006 || code === 1015;

const reciprocateClose = (socket: PresenceSocket, code: number, reason: string): void => {
  if (isReservedCloseCode(code)) return;
  try {
    socket.close(code, reason);
  } catch {
    // The socket is already closed or the peer is no longer reachable.
  }
};

/**
 * The ephemeral typing channel beside `AgentApi`. Presence is deliberately not
 * durable: an evicted object may forget who was typing, and a reconnecting
 * browser starts over with an empty conversation.
 */
export class PresenceHub {
  readonly #ctx: DurableObjectState;
  /** Only the sockets this hub accepted; the object also carries the agent's live sockets. */
  readonly #owned = new WeakSet<object>();

  constructor(ctx: DurableObjectState) {
    this.#ctx = ctx;

    // A hibernated object returns with the sockets it accepted. The presence
    // attachment is the only memory of which ones this hub owns, so reclaim
    // them before the next frame arrives.
    for (const socket of ctx.getWebSockets()) {
      const value: unknown = socket.deserializeAttachment();

      if (isAttachment(value)) this.#owned.add(socket);
    }
  }

  /** Accept one upgraded socket and remember only who it is. */
  connect(socket: WebSocket, request: Request): void {
    const requested = new URL(request.url).searchParams.get("username") ?? "";
    const username = normalizeUsername(requested) || "Guest";

    this.#ctx.acceptWebSocket(socket);
    this.#owned.add(socket);
    socket.serializeAttachment({ username } satisfies PresenceAttachment);
  }

  /** Whether this hub accepted the socket; the agent's live sockets are not its own. */
  owns(socket: unknown): boolean {
    return typeof socket === "object" && socket !== null && this.#owned.has(socket);
  }

  message(socket: PresenceSocket, message: string | ArrayBuffer | Uint8Array): void {
    if (typeof message !== "string") {
      reciprocateClose(socket, 1003, "Presence frames are text");
      return;
    }

    const frame = parsePresenceClientMessage(message);
    const previous = attachmentOf(socket);

    if (frame === undefined || previous === undefined) {
      reciprocateClose(socket, 1002, "Invalid presence frame");
      return;
    }

    // Changing conversations drops the old conversation's indicator before the
    // new one is reported.
    if (
      previous.typing === true &&
      previous.conversationId !== undefined &&
      previous.conversationId !== frame.conversationId
    ) {
      socket.serializeAttachment({
        username: previous.username,
        conversationId: previous.conversationId,
      } satisfies PresenceAttachment);
      this.#broadcast(previous.conversationId);
    }

    const changed =
      previous.conversationId !== frame.conversationId || previous.typing !== frame.typing;

    socket.serializeAttachment({
      username: previous.username,
      conversationId: frame.conversationId,
      ...(frame.typing ? { typing: true as const } : {}),
    } satisfies PresenceAttachment);

    if (changed) this.#broadcast(frame.conversationId);
  }

  close(socket: PresenceSocket, code = 1000, reason = ""): void {
    this.#clear(socket);
    reciprocateClose(socket, code, reason);
  }

  error(socket: PresenceSocket, error: unknown): void {
    console.error(
      JSON.stringify({
        message: "Presence WebSocket failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    this.#clear(socket);
  }

  #clear(socket: PresenceSocket): void {
    const attachment = attachmentOf(socket);

    if (attachment?.typing !== true || attachment.conversationId === undefined) return;

    socket.serializeAttachment({
      username: attachment.username,
      conversationId: attachment.conversationId,
    } satisfies PresenceAttachment);
    this.#broadcast(attachment.conversationId);
  }

  #connections(): WebSocket[] {
    return this.#ctx
      .getWebSockets()
      .filter((socket) => socket.readyState === WebSocket.READY_STATE_OPEN);
  }

  #broadcast(conversationId: number): void {
    const viewers = this.#connections().flatMap((socket) => {
      const attachment = attachmentOf(socket);

      return attachment?.conversationId === conversationId ? [{ socket, attachment }] : [];
    });

    const typers = viewers.filter(({ attachment }) => attachment.typing === true);

    for (const receiver of viewers) {
      const usernames = [
        ...new Set(
          typers
            .filter(({ socket }) => socket !== receiver.socket)
            .map(({ attachment }) => attachment.username),
        ),
      ].sort((left, right) => left.localeCompare(right));

      if (receiver.socket.readyState !== WebSocket.READY_STATE_OPEN) continue;

      try {
        receiver.socket.send(presenceMessage(conversationId, usernames));
      } catch {
        try {
          receiver.socket.close(1011, "Presence send failed");
        } catch {
          // The socket may already have closed after the ready-state check.
        }
      }
    }
  }
}
