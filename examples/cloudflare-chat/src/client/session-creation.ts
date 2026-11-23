import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import { AtomHttpApi } from "effect/reactivity";
import { SessionApi } from "../api.ts";

/**
 * The typed client for `SessionApi`, backed by an `Atom` runtime. Mutations and
 * queries returned by this service are atoms: React reads their `AsyncResult`
 * and writes a mutation to call the endpoint.
 */
export const SessionClient = AtomHttpApi.Service()("SessionClient", {
  api: SessionApi,
  httpClient: FetchHttpClient.layer,
  baseUrl: globalThis.location.origin,
});

/** `POST /api/sessions` as an atom mutation. */
export const createSession = SessionClient.mutation("sessions", "create");
