import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

/**
 * An `HttpClient` that calls a fetch-style handler in this process. It lets the
 * CLI talk to `agentApiHandler` without a listening port; a deployed CLI passes
 * `agentCli` the real URL instead.
 */
export const handlerClient = (
  handler: (request: Request) => Promise<Response>,
): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const response = yield* Effect.promise(() => handler(web));

      return HttpClientResponse.fromWeb(request, response);
    }),
  );
