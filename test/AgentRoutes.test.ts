import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { agentRoutes } from "../src/AgentRoutes.ts";

const routes = agentRoutes({
  prefix: "/api/sessions/",
  pagePrefix: "/sessions/",
  apiPath: "/api/agent",
  livePath: "/api/agent/live",
});

const request = (path: string) =>
  HttpServerRequest.fromWeb(new Request(`https://app.test${path}`));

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
});
