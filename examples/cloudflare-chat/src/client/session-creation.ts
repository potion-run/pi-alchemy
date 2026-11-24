import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import { AtomHttpApi } from "effect/reactivity";
import { SessionApi } from "../api.ts";
import { browserAtomRuntimeFactory } from "./telemetry.ts";

/**
 * The typed client for `SessionApi`, backed by an `Atom` runtime. Mutations and
 * queries returned by this service are atoms: React reads their `AsyncResult`
 * and writes a mutation to call the endpoint. The shared telemetry runtime puts
 * the landing page's create-session click in the same tracer as the chat.
 */
export const SessionClient = AtomHttpApi.Service()("SessionClient", {
  api: SessionApi,
  httpClient: FetchHttpClient.layer,
  baseUrl: globalThis.location.origin,
  runtime: browserAtomRuntimeFactory,
});

/** `POST /api/sessions` as an atom mutation. */
export const createSession = SessionClient.mutation("sessions", "create");
