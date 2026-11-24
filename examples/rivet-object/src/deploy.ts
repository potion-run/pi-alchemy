import * as Rivet from "@alchemy.run/rivet";
import { AssistantActor } from "./object.ts";

/**
 * The actor class declaration. A real deployment provides a pool (the control
 * plane and the nodes that run the actor) beside it; the test drives the same
 * record through a fake activation, so no pool or Rivet control plane is needed
 * to prove the object.
 */
export const AssistantObject = Rivet.DurableObject()(
  "Assistant",
  { main: import.meta.url },
  AssistantActor,
);
