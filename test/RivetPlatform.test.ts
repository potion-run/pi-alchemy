import type { DurableObjectNamespace, DurableObjectStub } from "@alchemy.run/rivet/DurableObject";
import { describe, expect, it } from "@effect/vitest";
import { RpcRemoteStreamError } from "alchemy/Rpc";
import { RuntimeContext, type BaseRuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { AgentApiError } from "../src/AgentApi.ts";
import { RivetAgentPlatform } from "../src/RivetAgentWorker.ts";

const runtime: BaseRuntimeContext = {
  Type: "test",
  id: "test",
  env: {},
  // oxlint-disable-next-line enfect/prefer-option-over-null -- `BaseRuntimeContext.get` is the alchemy contract; `undefined` is its absence sentinel.
  get: <T>() => Effect.succeed<T | undefined>(undefined),
  set: () => Effect.succeed("test"),
};

const rpcStub = {
  fetch: () => Effect.succeed(HttpServerResponse.text("ok")),
  agentWatchConversation: () =>
    Stream.fail(
      new RpcRemoteStreamError({
        error: AgentApiError.make({
          reason: "AgentRequestError",
          message: "The watch failed. Fix: retry.",
        }),
      }),
    ),
};

const stub: DurableObjectStub<{}> = rpcStub;

const host: DurableObjectNamespace<{}> = {
  name: "Chat",
  getByName: () => stub,
};

describe("RivetAgentPlatform", () => {
  it.effect("exposes the actor's routes and forwards its fetch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let built = false;

        const live = Layer.effectDiscard(
          Effect.sync(() => {
            built = true;
          }),
        );

        const conversations = yield* RivetAgentPlatform(Effect.succeed(host), live).pipe(
          Effect.provideService(RuntimeContext, runtime),
        );

        expect(built).toBe(true);

        const conversation = conversations.getByName("demo");

        expect(conversation.path).toBe("/api/agent");
        expect(conversation.livePath).toBe("/api/agent/live");

        const response = yield* conversation.fetch(
          HttpServerRequest.fromWeb(new Request("https://agent.test/api/agent")),
        );

        expect(response.status).toBe(200);
      }),
    ),
  );

  it.effect("unwraps the shared RPC stream error envelope", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const conversations = yield* RivetAgentPlatform(Effect.succeed(host), Layer.empty).pipe(
          Effect.provideService(RuntimeContext, runtime),
        );

        const failure = yield* conversations
          .getByName("demo")
          .remote.watchConversation({ conversationId: 1 }, Headers.empty)
          .pipe(Stream.runDrain, Effect.flip);

        expect(failure._tag).toBe("AgentApiError");
        expect(failure.reason).toBe("AgentRequestError");
      }),
    ),
  );
});
