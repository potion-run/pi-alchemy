import { AgentApi, type ClientKey } from "@potion.run/pi-alchemy";
import { agentFoldkit } from "@potion.run/pi-alchemy/AgentFoldkit";

/** The app's Api: the agent's published calls, no middleware in this example. */
export const ChatApi = AgentApi.make("ChatApi");

/** Commands and Subscriptions for the app, over `ChatApi.Client`. */
export const Chat = agentFoldkit(ChatApi);

/** The client service the Foldkit runtime provides in `entry.ts`. */
export type ChatClient = ClientKey<"ChatApi">;
