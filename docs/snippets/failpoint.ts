import { type AgentHostPlatform } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";

// #region failpoint
export const crashOnAcquire = (base: AgentHostPlatform): AgentHostPlatform => ({
  ...base,
  failpoint: (location) =>
    location === "acquire:before-open" ? Effect.die(new Error("crash")) : Effect.void,
});
// #endregion failpoint
