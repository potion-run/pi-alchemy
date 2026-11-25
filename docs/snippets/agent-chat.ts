import { AgentApi, agentProtocolHttp, makeAgentChat } from "@potion.run/pi-alchemy";
import { agentWebSocketClient } from "@potion.run/pi-alchemy/AgentWebSocket";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

// #region chat
export const chat = makeAgentChat(
  AgentApi,
  agentProtocolHttp("/api/agent").pipe(Layer.provide(FetchHttpClient.layer)),
);

export const conversation = chat.conversation(1);

export const submit = chat.Submit;
// #endregion chat

// #region live
// Writes and one-shot calls stay on HTTP; live reads ride a hibernating socket.
export const liveChat = makeAgentChat(
  AgentApi,
  agentProtocolHttp("/api/agent").pipe(Layer.provide(FetchHttpClient.layer)),
  { liveClient: agentWebSocketClient("wss://app.example/api/agent/live") },
);
// #endregion live
