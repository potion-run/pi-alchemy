import { createModels } from "@earendil-works/pi-ai/models";
import { Agent, type AgentApiTag } from "@potion.run/pi-alchemy";

/**
 * The agent both surfaces publish. It has no provider configured because this
 * example uses one-shot writes; add a provider for input runs.
 */
export const Assistant = Agent.define("Assistant", { models: createModels() });

/** The one-shot calls each surface publishes. A stream cannot be an MCP tool. */
export const expose = [
  "Submit",
  "Submission.wait",
  "Entries.list",
  "Conversations.list",
] satisfies ReadonlyArray<AgentApiTag>;
