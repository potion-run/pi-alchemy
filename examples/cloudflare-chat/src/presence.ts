import { normalizeUsername } from "./identity.ts";
import { parsePresenceClientMessage, presenceMessage } from "./presence-wire.ts";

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

const attachmentOf = (socket: WebSocket): PresenceAttachment | undefined => {
  const value: unknown = socket.deserializeAttachment();

  return isAttachment(value) ? value : undefined;
};

const isReservedCloseCode = (code: number): boolean =>
  code === 1005 || code === 1006 || code === 1015;

const reciprocateClose = (socket: WebSocket, code: number, reason: string): void => {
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

  constructor(ctx: DurableObjectState) {
    this.#ctx = ctx;
  }

  /** Accept one upgraded socket and remember only who it is. */
  connect(socket: WebSocket, request: Request): void {
    const requested = new URL(request.url).searchParams.get("username") ?? "";
    const username = normalizeUsername(requested) || "Guest";

    this.#ctx.acceptWebSocket(socket);
    socket.serializeAttachment({ username } satisfies PresenceAttachment);
  }

  message(socket: WebSocket, message: string | ArrayBuffer): void {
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

  close(socket: WebSocket, code = 1000, reason = ""): void {
    this.#clear(socket);
    reciprocateClose(socket, code, reason);
  }

  error(socket: WebSocket, error: unknown): void {
    console.error(
      JSON.stringify({
        message: "Presence WebSocket failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    this.#clear(socket);
  }

  #clear(socket: WebSocket): void {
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
