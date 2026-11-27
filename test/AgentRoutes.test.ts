// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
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
  check: (value: A) => boolean | Effect.Effect<boolean, unknown>,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 100, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

/** Session ids the URL builders can encode: spaces, slashes, and non-ASCII included. */
const sessionId = Arbitrary.map(
  Arbitrary.array(
    Arbitrary.schema(Schema.Literals(["a", "Z", "0", " ", "/", "%", "?", "&", "=", "é", "日"])),
    { minLength: 1, maxLength: 8 },
  ),
  (characters) => Arr.join(characters, ""),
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
  property("round-trips any session id through `path`", sessionId, (id) =>
    Option.contains(routes.sessionOf(request(routes.path(id))), id),
  );

  property(
    "round-trips any object route through `objectPathOf`",
    Arbitrary.all({ sessionId, objectRoute }),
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

  property("round-trips any page id through `pageSessionOf`", sessionId, (id) =>
    Option.contains(routes.pageSessionOf(routes.page(id)), id),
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
