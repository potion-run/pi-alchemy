import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

/** One admitted session: the opaque id and the client route that opens it. */
export const CreatedSession = Schema.Struct({
  sessionId: Schema.String,
  url: Schema.String,
});

/**
 * The app's HTTP surface, shared by the Worker that implements it and the
 * React client that calls it. Only the JSON endpoints live here; the session
 * socket is a WebSocket upgrade, outside `HttpApi`.
 */
export const SessionApi = HttpApi.make("session-api").add(
  HttpApiGroup.make("sessions").add(
    HttpApiEndpoint.post("create", "/api/sessions", {
      success: CreatedSession.pipe(HttpApiSchema.status(201)),
    }),
  ),
);
