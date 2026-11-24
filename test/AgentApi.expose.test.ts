/* oxlint-disable effecttsgo/unstable-api-usage -- this suite names the RPC group types the subset API hands back; effect is pinned exactly. */
/* oxlint-disable anti-slop/no-unknown-parameters -- this suite opens a subset Api through one helper; the erased slot is rebound to the subset's own client. */
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import type * as Scope from "effect/Scope";
import { AgentApi, agentApiHandler, type AgentClient } from "../src/AgentApi.ts";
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

/** A client for one handler, built by the Api under test. */
type Connect = (
  url: string,
) => Effect.Effect<AgentClient, never, Scope.Scope | HttpClient.HttpClient>;

const openClient = (agent: AgentHandle, group: unknown, connect: unknown) =>
  Effect.gen(function* () {
    // SAFETY: the suites below pass the group that matches `connect`; the pair is what this helper binds.
    const chosen = connect as Connect;

    // SAFETY: the helper's caller passes the group the connect effect serves.
    const { handler, dispose } = agentApiHandler(agent, {
      group: group as RpcGroup.RpcGroup<Rpc.Any>,
    });

    const client = yield* chosen("http://test/api/agent").pipe(
      Effect.provideService(HttpClient.HttpClient, handlerClient(handler)),
    );

    return { client, dispose };
  });

const BrowserApi = AgentApi.subset({
  expose: ["Conversation.watch", "Entries.list"],
});

/** The exposed Api's client, presented as the common `AgentClient` this suite asserts on. */
// SAFETY: the subset publishes the calls this suite reads; the connect effect is rebound to the common client shape.
const browserConnect: Connect = BrowserApi.clientHttp as never;

describe("AgentApi.subset", () => {
  it("rejects an unknown tag at construction and names the valid tags", () => {
    // SAFETY: the cast is the point of the test: an unknown tag must be rejected at runtime even when a caller bypasses the literal type.
    const bad = () => AgentApi.subset({ expose: ["NotACall" as never] });

    expect(bad).toThrow(AgentApiConfigError);
  });

  it("keeps only the exposed calls in the group", () => {
    expect(Array.from(BrowserApi.group.requests.keys()).sort()).toStrictEqual([
      "Conversation.watch",
      "Entries.list",
    ]);
  });

  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("serves the exposed reads and rejects a call outside the subset", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { client, dispose } = yield* openClient(agent, BrowserApi.group, browserConnect);
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const page = yield* client.Entries.list({ conversationId: agent.conversationId });
        expect(page.items).toStrictEqual([]);

        // A call outside the subset is not on the client at all: the published
        // group holds only the exposed tags, and the client is built from it.
        expect(BrowserApi.group.requests.has("Submit")).toBe(false);
        expect(Reflect.has(client, "Submit")).toBe(false);
      }),
    );
  });
});
