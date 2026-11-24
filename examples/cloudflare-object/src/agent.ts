import { createModels } from "@earendil-works/pi-ai/models";
import { Agent } from "@potion.run/pi-alchemy";

/**
 * The one definition this object serves. The object's config resolver replaces
 * its models with the ones built from the Worker secret; this catalog is the
 * fallback a test or a local run uses.
 */
export const Assistant = Agent.define("Assistant", { models: createModels() });
