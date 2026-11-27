// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as S from "effect/String";
import { agentRoutes } from "../src/AgentRoutes.ts";

const routes = agentRoutes({
  prefix: "/api/sessions/",
  pagePrefix: "/sessions/",
  apiPath: "/api/agent",
  livePath: "/api/agent/live",
});

const request = (path: string) => HttpServerRequest.fromWeb(new Request(`https://app.test${path}`));

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A) => boolean,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 200, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

/**
 * Characters a session id may carry. `/`, `?`, and `#` must survive as part
 * of the id rather than becoming URL structure, and `%` proves the parser
 * does not double-decode the path.
 */
const idPart = Arbitrary.schema(
  Schema.Literals(["a", "b", "demo", "x y", "é", "日", "🙂", "/", "?", "#", "%", "%2F"]),
);

const sessionIds = Arbitrary.array(idPart, { minLength: 1, maxLength: 4 }).pipe(
  Arbitrary.map((parts) => Arr.join(parts, "")),
  // The URL parser removes a literal `.` or `..` segment before the route sees it.
  Arbitrary.filter((sessionId) => sessionId !== "." && sessionId !== ".."),
);

const trailingPart = Arbitrary.schema(
  Schema.Literals(["api", "agent", "live", "workspace", "files", "v1", "a b", "é", "🙂"]),
);

const suffix = Arbitrary.array(trailingPart, { minLength: 1, maxLength: 3 }).pipe(
  Arbitrary.map((parts) => Arr.join(parts, "/")),
);

const malformedSegment = Arbitrary.schema(Schema.Literals(["%", "%2", "%ZZ", "%E0%A4%A", "a%"]));

const outsidePath = Arbitrary.array(trailingPart, { minLength: 1, maxLength: 4 }).pipe(
  Arbitrary.map((parts) => `/${Arr.join(parts, "/")}`),
  Arbitrary.filter((path) => path !== "/api/sessions" && !S.startsWith("/api/sessions/")(path)),
);

/** Object-local routes, including percent-encoded segments the parse must not touch. */
const objectRoute = Arbitrary.map(
  Arbitrary.array(
    Arbitrary.schema(Schema.Literals(["api", "workspace", "file", "files", "%20", "a%2Fb", "x"])),
    { minLength: 1, maxLength: 4 },
  ),
  (segments) => `/${Arr.join(segments, "/")}`,
);

describe("agentRoutes", () => {
  property(
    "round-trips any session id through its public path",
    sessionIds,
    (sessionId) =>
      Option.getOrUndefined(routes.sessionOf(request(routes.path(sessionId)))) === sessionId,
  );

  property(
    "reads the session from any request below its path",
    Arbitrary.all({ sessionId: sessionIds, suffix }),
    ({ sessionId, suffix: rest }) =>
      Option.getOrUndefined(routes.sessionOf(request(`${routes.path(sessionId)}/${rest}`))) ===
      sessionId,
  );

  property(
    "round-trips any object route through `objectPathOf`",
    Arbitrary.all({ sessionId: sessionIds, objectRoute }),
    ({ sessionId, objectRoute }) => {
      const publicPath = routes.app(sessionId, objectRoute);
      // The Api client appends a trailing slash; the object-local route keeps none.
      const withSlash = routes.app(sessionId, `${objectRoute}/`);

      return (
        Option.contains(routes.objectPathOf(request(publicPath)), objectRoute) &&
        Option.contains(routes.objectPathOf(request(withSlash)), objectRoute)
      );
    },
  );

  property("round-trips any page id through `pageSessionOf`", sessionIds, (sessionId) =>
    Option.contains(routes.pageSessionOf(routes.page(sessionId)), sessionId),
  );

  property("refuses a session segment the URL parser cannot decode", malformedSegment, (segment) =>
    Option.isNone(routes.sessionOf(request(`/api/sessions/${segment}`))),
  );

  property("names no session for a path outside the prefix", outsidePath, (path) =>
    Option.isNone(routes.sessionOf(request(path))),
  );

  it("builds the page, session, Api, live, and app URLs", () => {
    expect(routes.page("a b")).toBe("/sessions/a%20b");
    expect(routes.path("a b")).toBe("/api/sessions/a%20b");
    expect(routes.api("a b")).toBe("/api/sessions/a%20b/api/agent");
    expect(routes.live("a b")).toBe("/api/sessions/a%20b/api/agent/live");
    expect(routes.app("a b", "/api/workspace/files")).toBe(
      "/api/sessions/a%20b/api/workspace/files",
    );
  });

  it("parses the session from a request and ignores trailing slashes and queries", () => {
    expect(routes.sessionOf(request("/api/sessions/demo/api/agent/?x=1"))).toStrictEqual(
      Option.some("demo"),
    );
    expect(routes.sessionOf(request("/api/other/demo"))).toStrictEqual(Option.none());
    expect(routes.conversationOf(request("/api/sessions/demo"))).toBe("demo");
  });

  it("returns an empty conversation for a request outside the prefix", () => {
    expect(routes.conversationOf(request("/health"))).toBe("");
  });

  it("names the trimmed collection and the object-local routes", () => {
    expect(routes.collectionPath).toBe("/api/sessions");
    expect(routes.apiPath).toBe("/api/agent");
    expect(routes.livePath).toBe("/api/agent/live");
  });

  it("keeps the object-local remainder percent-encoded", () => {
    expect(routes.objectPathOf(request("/api/sessions/demo/api/workspace/file"))).toStrictEqual(
      Option.some("/api/workspace/file"),
    );
    expect(routes.objectPathOf(request("/api/sessions/a%2Fb/api/agent"))).toStrictEqual(
      Option.some("/api/agent"),
    );
    expect(routes.objectPathOf(request("/api/sessions/demo/api/a%2Fb/"))).toStrictEqual(
      Option.some("/api/a%2Fb"),
    );
  });

  it("refuses a path that names no session or no object route", () => {
    expect(routes.objectPathOf(request("/health"))).toStrictEqual(Option.none());
    expect(routes.objectPathOf(request("/api/other/demo/api/agent"))).toStrictEqual(Option.none());
    expect(routes.objectPathOf(request("/api/sessions"))).toStrictEqual(Option.none());
    expect(routes.objectPathOf(request("/api/sessions/demo"))).toStrictEqual(Option.none());
    expect(routes.objectPathOf(request("/api/sessions/demo/"))).toStrictEqual(Option.none());
  });

  it("refuses a page path that is not exactly one session", () => {
    expect(routes.pageSessionOf("/sessions/demo")).toStrictEqual(Option.some("demo"));
    expect(routes.pageSessionOf("/sessions/demo/")).toStrictEqual(Option.some("demo"));
    expect(routes.pageSessionOf("/sessions")).toStrictEqual(Option.none());
    expect(routes.pageSessionOf("/sessions/demo/extra")).toStrictEqual(Option.none());
    expect(routes.pageSessionOf("/other/demo")).toStrictEqual(Option.none());
  });

  it("has no page session when no page prefix is configured", () => {
    const pageless = agentRoutes({ prefix: "/api/sessions" });

    expect(pageless.pageSessionOf("/sessions/demo")).toStrictEqual(Option.none());
  });
});
