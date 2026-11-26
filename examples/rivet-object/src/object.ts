import { RivetAgentObject } from "@potion.run/pi-alchemy/RivetAgentObject";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Assistant } from "./agent.ts";

/**
 * The actor record, ready for
 * `Rivet.DurableObject()("Assistant", { main, pool }, AssistantActor)`.
 *
 * `RivetAgentObject` owns the session, the actor's single alarm, and the live
 * socket surface. The app supplies the actor's methods, its HTTP route, and the
 * live path. The definition's identity is kept, so the actor serves exactly one
 * `Agent.define`.
 *
 * The test drives the same record with a fake actor state, so no pool or
 * Rivet control plane is needed to prove the behavior.
 */
export const AssistantActor = RivetAgentObject(Assistant, {
  live: { path: "/api/agent/live" },
  methods: (session) => ({
    note: (text: string) =>
      session.agent.submit({
        type: "write",
        entry: { kind: "app.note", data: { text } },
      }),
    entries: () => session.agent.entries(),
  }),
  // The app's own route is alchemy's object handler: an `HttpEffect`.
  fetch: () => Effect.succeed(HttpServerResponse.jsonUnsafe({ ok: true })),
});
