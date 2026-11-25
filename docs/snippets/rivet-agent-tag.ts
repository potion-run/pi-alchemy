import * as Rivet from "@alchemy.run/rivet";
import { createModels } from "@earendil-works/pi-ai/models";
import { Agent } from "@potion.run/pi-alchemy";
import { RivetAgentObject } from "@potion.run/pi-alchemy/RivetAgentObject";

const Assistant = Agent.define("Assistant", { models: createModels() });

/**
 * Rivet already uses the tag + `.make` form: the class is the actor's identity
 * and namespace, and the Layer is provided where the actor is deployed. A
 * caller reaches it with `yield* AssistantActor` (the control plane carries the
 * endpoint and token), so there is no `env` binding to write either.
 */
export class AssistantActor extends Rivet.DurableObject<AssistantActor, {}>()("AssistantActor") {}

export const AssistantActorLive = AssistantActor.make(
  { main: import.meta.url },
  RivetAgentObject(Assistant, { api: {}, live: {} }),
);
