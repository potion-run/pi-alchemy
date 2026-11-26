import type { ClientKey } from "@potion.run/pi-alchemy";
import { agentFoldkit } from "@potion.run/pi-alchemy/AgentFoldkit";
import { ChatApi } from "../auth.ts";

/** The session's published AgentApi, the same declaration the Worker serves. */
export { ChatApi };

/** Commands and Subscriptions for the app, over `ChatApi.Client`. */
export const Chat = agentFoldkit(ChatApi);

/** The client service the session runtime provides. */
export type ChatClient = ClientKey<"ChatApi">;
