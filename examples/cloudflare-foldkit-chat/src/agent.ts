import { createModels } from "@earendil-works/pi-ai/models";
import { Agent } from "@potion.run/pi-alchemy";

/**
 * The one definition this object serves. A deployment replaces its models with
 * the ones built from the Worker secret; the catalog is the fallback a test or
 * a local run uses. The example writes `app.note` entries, so its UI needs no
 * provider call; an `input` turn needs a real key.
 */
export const Assistant = Agent.define("Assistant", { models: createModels() });
