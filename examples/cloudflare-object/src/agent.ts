import type { PiDurableOptions } from "@potion.run/pi-alchemy";

/**
 * What the agent is, with no platform in sight: the one definition this Worker
 * serves. The Worker supplies the models it builds from the secret alchemy
 * binds, so this file never reads `env`.
 */
export const assistantOptions = (models: PiDurableOptions["models"]): PiDurableOptions => ({
  models,
});
