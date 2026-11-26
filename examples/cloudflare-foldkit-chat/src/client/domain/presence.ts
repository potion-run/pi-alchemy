import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import ReconnectingWebSocket from "partysocket/ws";
import type { PresenceServerMessage } from "../../presence-wire.ts";
import { parsePresenceServerMessage } from "../../presence-wire.ts";

/** How long a keystroke keeps this browser marked as typing. */
const TYPING_IDLE_MS = 1_500;

/**
 * The ephemeral presence channel beside the published AgentApi. It carries
 * only typing announcements; the conversation, activity, and conversation list
 * stay on the AgentApi's live reads.
 */
export class Presence extends Context.Service<
  Presence,
  {
    readonly messages: Stream.Stream<PresenceServerMessage>;
    readonly noteTyping: (conversationId: number) => Effect.Effect<void>;
    readonly stopTyping: Effect.Effect<void>;
  }
>()("@potion.run/pi-alchemy/example-cloudflare-foldkit-chat/Presence") {}

type DesiredTyping = {
  readonly conversationId: number;
  readonly typing: boolean;
};

type Connection = {
  readonly noteTyping: (conversationId: number) => void;
  readonly stopTyping: () => void;
  readonly close: () => void;
};

const makeConnection = (
  url: string,
  onMessage: (frame: PresenceServerMessage) => void,
): Connection => {
  const socket = new ReconnectingWebSocket(url, [], {
    minReconnectionDelay: 250,
    maxReconnectionDelay: 5_000,
    reconnectionDelayGrowFactor: 2,
  });
  let desired: DesiredTyping | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const send = (conversationId: number, typing: boolean): void => {
    desired = { conversationId, typing };

    if (socket.readyState === ReconnectingWebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "typing", conversationId, typing }));
    }
  };

  const clearIdle = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);

    idleTimer = undefined;
  };

  const stopTyping = (): void => {
    clearIdle();

    if (desired?.typing === true) send(desired.conversationId, false);
  };

  const noteTyping = (conversationId: number): void => {
    if (desired?.conversationId !== conversationId && desired?.typing === true) {
      send(desired.conversationId, false);
    }

    send(conversationId, true);
    clearIdle();
    idleTimer = setTimeout(stopTyping, TYPING_IDLE_MS);
  };

  const onOpen = (): void => {
    if (desired !== undefined) send(desired.conversationId, desired.typing);
  };

  const onSocketMessage = (event: MessageEvent): void => {
    if (typeof event.data !== "string") return;

    const frame = parsePresenceServerMessage(event.data);

    if (frame !== undefined) onMessage(frame);
  };

  const onClose = (): void => {
    // A reconnect joins an empty conversation; do not claim the old typer.
    if (desired !== undefined) desired = { conversationId: desired.conversationId, typing: false };
  };

  socket.addEventListener("open", onOpen);
  socket.addEventListener("message", onSocketMessage);
  socket.addEventListener("close", onClose);

  return {
    noteTyping,
    stopTyping,
    close: () => {
      clearIdle();
      stopTyping();
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("message", onSocketMessage);
      socket.removeEventListener("close", onClose);
      socket.close(1000, "Session view closed");
    },
  };
};

/** The presence channel for one session page, opened once with the page. */
export const presenceLayer = (url: string): Layer.Layer<Presence> =>
  Layer.effect(
    Presence,
    Effect.gen(function* () {
      const queue = yield* Queue.sliding<PresenceServerMessage>(32);
      const connection = yield* Effect.acquireRelease(
        Effect.sync(() =>
          makeConnection(url, (frame) => {
            Queue.offerUnsafe(queue, frame);
          }),
        ),
        (connection) => Effect.sync(() => connection.close()),
      );

      return Presence.of({
        messages: Stream.fromQueue(queue),
        noteTyping: (conversationId) => Effect.sync(() => connection.noteTyping(conversationId)),
        stopTyping: Effect.sync(() => connection.stopTyping()),
      });
    }),
  );
