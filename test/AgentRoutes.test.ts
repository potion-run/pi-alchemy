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

describe("agentRoutes", () => {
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

  property("refuses a session segment the URL parser cannot decode", malformedSegment, (segment) =>
    Option.isNone(routes.sessionOf(request(`/api/sessions/${segment}`))),
  );

  property("names no session for a path outside the prefix", outsidePath, (path) =>
    Option.isNone(routes.sessionOf(request(path))),
  );
});
