import { agentProtocolHttp, makeAgentChat } from "@potion.run/pi-alchemy";
import { agentWebSocketClient } from "@potion.run/pi-alchemy/AgentWebSocket";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { ChatApi } from "../auth.ts";
import { sessionAgentLivePath, sessionAgentPath } from "../routes.ts";
import { makePageEntries } from "./page-entries.ts";
import { browserAtomRuntimeFactory } from "./telemetry.ts";

/**
 * The live client of one session. `makeAgentChat` shares one runtime per
 * session: writes and page reads stay on the HTTP `AgentApi`, while the live
 * conversation, activity, and conversation-list atoms ride the Durable
 * Object's hibernating WebSocket. The display name travels as `x-chat-user` on
 * HTTP; the live socket's handshake carries the display-name cookie, because
 * a browser cannot set that header on a WebSocket.
 */
export const makeChat = (sessionId: string, username: string) => {
  const liveUrl = new URL(sessionAgentLivePath(sessionId), globalThis.location.origin).href;

  const chat = makeAgentChat(
    ChatApi,
    agentProtocolHttp(new URL(sessionAgentPath(sessionId), globalThis.location.origin).href).pipe(
      Layer.provide(FetchHttpClient.layer),
    ),
    {
      runtime: browserAtomRuntimeFactory,
      headers: { "x-chat-user": username },
      retry: Schedule.exponential("250 millis"),
      liveClient: agentWebSocketClient(liveUrl, { retryTransientErrors: true }),
    },
  );

  return {
    ...chat,
    sessionId,
    username,
    pageEntries: makePageEntries(chat, { "x-chat-user": username }),
  };
};

export type Chat = ReturnType<typeof makeChat>;
