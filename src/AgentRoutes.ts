import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

/** The public session URL shape one Worker mounts its conversations under. */
export interface AgentRouteOptions {
  /** The API prefix, e.g. `/api/sessions`. */
  readonly prefix: string;
  /** The browser page prefix, e.g. `/sessions`. Default: no page route. */
  readonly pagePrefix?: string;
  /** The object-local Api path. Default: `/api/agent`. */
  readonly apiPath?: string;
  /** The object-local live path. Default: `/api/agent/live`. */
  readonly livePath?: string;
}

/** One app's session URLs, and the request-to-session rule. */
export interface AgentRoutes {
  readonly page: (sessionId: string) => string;
  readonly path: (sessionId: string) => string;
  readonly api: (sessionId: string) => string;
  readonly live: (sessionId: string) => string;
  /** An app-owned object route under the session, e.g. `/api/workspace/files`. */
  readonly app: (sessionId: string, route: string) => string;
  /** The session a request names, when its path starts with the API prefix. */
  readonly sessionOf: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Option.Option<string>;
  /** The session a request names, or `""` when it names none. */
  readonly conversationOf: (request: HttpServerRequest.HttpServerRequest) => string;
}

const trim = (path: string): string =>
  path.length > 1 && Str.endsWith("/")(path) ? Str.slice(0, -1)(path) : path;

const decode = (value: string): Option.Option<string> => {
  try {
    return Option.some(decodeURIComponent(value));
  } catch {
    return Option.none();
  }
};

/**
 * One public session URL shape, as alchemy's Api keeps its route in one value.
 *
 * `api`/`live` are the public URLs a browser dials; `path` is the session's
 * prefix; `app` adds an app-owned object route. `sessionOf` is the Worker's
 * one parse, and `conversationOf` is the callback `AgentApi.serve` expects.
 */
export const agentRoutes = (options: AgentRouteOptions): AgentRoutes => {
  const prefix = trim(options.prefix);
  const pagePrefix = options.pagePrefix === undefined ? undefined : trim(options.pagePrefix);
  const apiPath = options.apiPath ?? "/api/agent";
  const livePath = options.livePath ?? "/api/agent/live";
  const prefixSegments = Arr.filter(Str.split("/")(prefix), (segment) => segment.length > 0);

  const path = (sessionId: string): string => `${prefix}/${encodeURIComponent(sessionId)}`;

  const sessionOf = (request: HttpServerRequest.HttpServerRequest): Option.Option<string> => {
    const segments = Arr.filter(
      Str.split("/")(new URL(request.url, "http://worker").pathname),
      (segment) => segment.length > 0,
    );

    if (segments.length <= prefixSegments.length) return Option.none();

    if (!Arr.every(prefixSegments, (segment, index) => segments[index] === segment)) {
      return Option.none();
    }

    return Option.flatMap(Option.fromNullishOr(segments[prefixSegments.length]), decode);
  };

  return {
    page: (sessionId) => (pagePrefix === undefined ? path(sessionId) : `${pagePrefix}/${encodeURIComponent(sessionId)}`),
    path,
    api: (sessionId) => `${path(sessionId)}${apiPath}`,
    live: (sessionId) => `${path(sessionId)}${livePath}`,
    app: (sessionId, route) => `${path(sessionId)}${route}`,
    sessionOf,
    conversationOf: (request) => Option.getOrElse(sessionOf(request), () => ""),
  };
};
