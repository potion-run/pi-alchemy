/* oxlint-disable effecttsgo/unstable-api-usage -- this suite builds an RPC group to merge into an agent Api; effect is pinned exactly, so the group types move with it. */
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import { AgentApi, agentApiHandler, type AgentApiServed } from "../src/AgentApi.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable } from "../src/PiDurable.ts";

const models = createModels();

/** Routes the RPC client's HTTP requests into the in-process `agentApiHandler`. */
const handlerClient = (handler: (request: Request) => Promise<Response>): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const response = yield* Effect.promise(() => handler(web));

      return HttpClientResponse.fromWeb(request, response);
    }),
  );

/** A domain call an app publishes beside the agent's own. */
const Lookup = Rpc.make("Lookup", {
  payload: { key: Schema.String },
  success: Schema.String,
});

const LookupGroup = RpcGroup.make(Lookup);

/** The merged Api: the agent's calls, plus `Lookup` on the same surface. */
const ChatApi = AgentApi.make("ChatApi", { serve: LookupGroup });

/**
 * The `Lookup` handler. A real app forwards to the serving Api's in-process
 * client; here the answer is a function of the payload, which is the same
 * contract the client would call.
 */
const served: AgentApiServed = {
  group: LookupGroup,
  // SAFETY: `AgentApiServed.client` is the erased flat client; this answers the one tag the group holds.
  client: ((_tag: string, payload: { readonly key: string }) =>
    Effect.succeed(`found:${payload.key}`)) as never,
};

describe("AgentApi.make", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("publishes another Api's calls beside the agent's own, on one client", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const client = yield* ChatApi.clientInProcess(agent, { serve: [served] });

          const found = yield* client.Lookup({ key: "a" });

          expect(found).toBe("found:a");

          // The agent's own calls are still there: one client, one surface.
          const page = yield* client.Entries.list({ conversationId: agent.conversationId });

          expect(page.items).toStrictEqual([]);
        }),
      ),
    );

    it.effect("serves the merged call over HTTP through one handler and one path", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const { handler, dispose } = agentApiHandler(agent, {
            group: ChatApi.group,
            serve: [served],
          });

          yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

          const client = yield* ChatApi.clientHttp("http://test/api/agent").pipe(
            Effect.provideService(HttpClient.HttpClient, handlerClient(handler)),
          );

          const found = yield* client.Lookup({ key: "over-http" });

          expect(found).toBe("found:over-http");
        }),
      ),
    );
  });
});
