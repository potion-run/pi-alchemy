/* oxlint-disable effecttsgo/unstable-api-usage -- this suite names the RPC group types the subset API hands back; effect is pinned exactly. */
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import { AgentApi, agentApiHandler, agentClient } from "../src/AgentApi.ts";
import { AgentApiConfigError } from "../src/Errors.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable, type AgentHandle } from "../src/PiDurable.ts";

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

const openClient = <Rpcs extends Rpc.Any>(agent: AgentHandle, group: RpcGroup.RpcGroup<Rpcs>) =>
  Effect.gen(function* () {
    const { handler, dispose } = agentApiHandler(agent, { group });

    const client = yield* agentClient("http://test/api/agent", {
      httpClient: Layer.succeed(HttpClient.HttpClient, handlerClient(handler)),
    });

    return { client, dispose };
  });

const BrowserApi = AgentApi.subset({
  expose: ["Conversation.watch", "Entries.list"],
});

describe("AgentApi.subset", () => {
  it("rejects an unknown tag at construction and names the valid tags", () => {
    // SAFETY: the cast is the point of the test: an unknown tag must be rejected at runtime even when a caller bypasses the literal type.
    const bad = () => AgentApi.subset({ expose: ["NotACall" as never] });

    expect(bad).toThrow(AgentApiConfigError);
  });

  it("keeps only the exposed calls in the group", () => {
    expect(Array.from(BrowserApi.requests.keys()).sort()).toStrictEqual([
      "Conversation.watch",
      "Entries.list",
    ]);
  });

  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("serves the exposed reads and rejects a call outside the subset", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { client, dispose } = yield* openClient(agent, BrowserApi);
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const page = yield* client.Entries.list({ conversationId: agent.conversationId });
        expect(page.items).toStrictEqual([]);

        const rejected = yield* client
          .Submit({
            conversationId: agent.conversationId,
            draft: {
              type: "write",
              entry: { kind: "app.note", data: { text: "not exposed" } },
            },
          })
          .pipe(Effect.exit);

        expect(Exit.isFailure(rejected)).toBe(true);
      }),
    );
  });
});
