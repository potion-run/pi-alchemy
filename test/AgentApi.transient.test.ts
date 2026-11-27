/* oxlint-disable effecttsgo/unstable-api-usage -- effect/rpc is the agent client contract; effect is pinned exactly and the error constructors are the only way to build a transport failure. */
import { describe, expect, it } from "@effect/vitest";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as RpcClientError from "effect/rpc/RpcClientError";
import {
  AgentApiError,
  AgentApiUnavailableReason,
  isTransientAgentFailure,
} from "../src/AgentApi.ts";

const statusFailure = (status: number): RpcClientError.RpcClientError => {
  const request = HttpClientRequest.get("http://agent.test/api/agent");
  const response = HttpClientResponse.fromWeb(request, new Response(null, { status }));
  const reason = new HttpClientError.StatusCodeError({ request, response });

  return RpcClientError.RpcClientError.make({
    reason: HttpClientError.HttpClientErrorSchema.fromHttpClientError(
      new HttpClientError.HttpClientError({ reason }),
    ),
  });
};

describe("isTransientAgentFailure", () => {
  it("retries gateway statuses and adapter-made unavailable failures", () => {
    for (const status of [502, 503, 504]) {
      expect(isTransientAgentFailure(statusFailure(status))).toBe(true);
    }

    for (const status of [400, 401, 403, 409, 500]) {
      expect(isTransientAgentFailure(statusFailure(status))).toBe(false);
    }

    expect(
      isTransientAgentFailure(
        AgentApiError.make({ reason: AgentApiUnavailableReason, message: "unavailable" }),
      ),
    ).toBe(true);

    expect(
      isTransientAgentFailure(AgentApiError.make({ reason: "AgentApiDefect", message: "defect" })),
    ).toBe(false);
  });
});
