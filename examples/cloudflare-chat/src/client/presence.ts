import ReconnectingWebSocket from "partysocket/ws";
import { useCallback, useEffect, useRef, useState } from "react";
import { parsePresenceServerMessage } from "../presence-wire.ts";
import { sessionPresencePath } from "../routes.ts";

const TYPING_IDLE_MS = 1_500;

type TypingByConversation = Readonly<Record<number, readonly string[]>>;

interface DesiredTyping {
  readonly conversationId: number;
  readonly typing: boolean;
}

export interface Presence {
  /** The other typers in the active conversation. */
  readonly typing: readonly string[];
  /** Announce that the active conversation has a fresh keystroke, and stop after the idle delay. */
  readonly noteTyping: () => void;
  /** Stop typing immediately, as when the draft is empty or the view is leaving. */
  readonly stopTyping: () => void;
}

const socketUrl = (sessionId: string, username: string): string => {
  const url = new URL(sessionPresencePath(sessionId, username), globalThis.location.origin);

  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return url.href;
};

/**
 * The ephemeral typing channel beside `AgentApi`. It only carries presence;
 * the conversation and activity data stay on the atoms' live streams.
 */
export const usePresence = (
  sessionId: string,
  username: string,
  activeConversationId: number | undefined,
): Presence => {
  const [typingByConversation, setTypingByConversation] = useState<TypingByConversation>({});
  const socketRef = useRef<ReconnectingWebSocket | null>(null);
  const activeConversationRef = useRef<number | undefined>(activeConversationId);
  const desiredTypingRef = useRef<DesiredTyping | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const sendTyping = useCallback((conversationId: number, typing: boolean) => {
    desiredTypingRef.current = { conversationId, typing };

    const socket = socketRef.current;

    if (socket?.readyState === ReconnectingWebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "typing", conversationId, typing }));
    }
  }, []);

  const stopTyping = useCallback(() => {
    if (idleTimerRef.current !== undefined) clearTimeout(idleTimerRef.current);

    idleTimerRef.current = undefined;

    const desired = desiredTypingRef.current;

    if (desired?.typing === true) sendTyping(desired.conversationId, false);
  }, [sendTyping]);

  const noteTyping = useCallback(() => {
    const conversationId = activeConversationRef.current;

    if (conversationId === undefined) {
      stopTyping();
      return;
    }

    if (desiredTypingRef.current?.conversationId !== conversationId) {
      const previous = desiredTypingRef.current;

      if (previous?.typing === true) sendTyping(previous.conversationId, false);
    }

    if (
      desiredTypingRef.current?.conversationId !== conversationId ||
      desiredTypingRef.current.typing !== true
    ) {
      sendTyping(conversationId, true);
    }

    if (idleTimerRef.current !== undefined) clearTimeout(idleTimerRef.current);

    idleTimerRef.current = setTimeout(stopTyping, TYPING_IDLE_MS);
  }, [sendTyping, stopTyping]);

  useEffect(() => {
    desiredTypingRef.current = null;
    activeConversationRef.current = activeConversationId;
    setTypingByConversation({});

    const socket = new ReconnectingWebSocket(socketUrl(sessionId, username), [], {
      minReconnectionDelay: 250,
      maxReconnectionDelay: 5_000,
      reconnectionDelayGrowFactor: 2,
    });

    socketRef.current = socket;

    const announce = (): void => {
      const desired = desiredTypingRef.current;
      const conversationId = desired?.conversationId ?? activeConversationRef.current;

      if (conversationId === undefined) return;

      const typing = desired?.typing ?? false;

      desiredTypingRef.current = { conversationId, typing: typing };
      socket.send(JSON.stringify({ type: "typing", conversationId, typing }));
    };

    const onOpen = (): void => announce();

    const onMessage = (event: MessageEvent): void => {
      if (typeof event.data !== "string") return;

      const frame = parsePresenceServerMessage(event.data);

      if (frame === undefined) return;

      setTypingByConversation((current) => ({
        ...current,
        [frame.conversationId]: frame.usernames,
      }));
    };

    const onClose = (): void => {
      const desired = desiredTypingRef.current;

      // A reconnect starts with an empty conversation; keep the subscription
      // but drop the old typing so the server does not see a stale typer.
      if (desired !== null) {
        desiredTypingRef.current = {
          conversationId: desired.conversationId,
          typing: false,
        };
      }

      setTypingByConversation({});
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("message", onMessage);
    socket.addEventListener("close", onClose);

    return () => {
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", onClose);

      if (idleTimerRef.current !== undefined) clearTimeout(idleTimerRef.current);

      idleTimerRef.current = undefined;

      const desired = desiredTypingRef.current;

      if (desired?.typing === true && socket.readyState === ReconnectingWebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            type: "typing",
            conversationId: desired.conversationId,
            typing: false,
          }),
        );
      }

      desiredTypingRef.current = null;
      socketRef.current = null;
      socket.close(1000, "Session view closed");
    };
  }, [sessionId, username]);

  useEffect(() => {
    if (idleTimerRef.current !== undefined) clearTimeout(idleTimerRef.current);

    idleTimerRef.current = undefined;

    const previous = desiredTypingRef.current;

    if (previous?.typing === true && previous.conversationId !== activeConversationId) {
      sendTyping(previous.conversationId, false);
    }

    activeConversationRef.current = activeConversationId;

    if (activeConversationId !== undefined) sendTyping(activeConversationId, false);
  }, [activeConversationId, sendTyping]);

  return {
    typing:
      activeConversationId === undefined ? [] : (typingByConversation[activeConversationId] ?? []),
    noteTyping,
    stopTyping,
  };
};
