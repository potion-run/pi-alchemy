import { AgentApi, type ClientKey } from "@potion.run/pi-alchemy";
import { agentFoldkit } from "@potion.run/pi-alchemy/AgentFoldkit";

/** The agent's published Api; the Worker serves the same declaration at `/api/agent`. */
export { AgentApi as CodingApi };

/** Commands and Subscriptions for the session page, over `AgentApi.Client`. */
export const Coder = agentFoldkit(AgentApi);

/** The client service the session runtime provides. */
export type CoderClient = ClientKey<"AgentApi">;
