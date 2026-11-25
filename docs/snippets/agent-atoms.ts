import { agentProtocolHttp, makeAgentAtoms } from "@potion.run/pi-alchemy";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { ChatApi } from "./agent-api.ts";

// #region atoms
export const Agent = makeAgentAtoms(
  ChatApi,
  agentProtocolHttp("/api/agent").pipe(Layer.provide(FetchHttpClient.layer)),
);

export const submit = Agent.mutation("Submit");

export const frames = Agent.query("Conversation.watch", { conversationId: 1 });
// #endregion atoms
