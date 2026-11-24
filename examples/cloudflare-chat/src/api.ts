import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

/** One admitted session: the opaque id and the client route that opens it. */
export const CreatedSession = Schema.Struct({
  sessionId: Schema.String,
  url: Schema.String,
});

/**
 * The app's JSON surface, shared by the Worker that implements it and the
 * React client that calls it. `AgentApi` is served by `effect/rpc` and the
 * presence channel is a WebSocket upgrade, so neither belongs in `HttpApi`.
 */
export const SessionApi = HttpApi.make("session-api").add(
  HttpApiGroup.make("sessions").add(
    HttpApiEndpoint.post("create", "/api/sessions", {
      success: CreatedSession.pipe(HttpApiSchema.status(201)),
    }),
  ),
);
