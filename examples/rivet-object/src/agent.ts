import { createModels } from "@earendil-works/pi-ai/models";
import { Agent } from "@potion.run/pi-alchemy";

/** The one definition this actor serves. The catalog is the offline test's model access. */
export const Assistant = Agent.define("Assistant", { models: createModels() });
