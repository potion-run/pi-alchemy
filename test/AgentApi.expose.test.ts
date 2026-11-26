/* oxlint-disable effecttsgo/unstable-api-usage -- this suite names the RPC group types the subset API hands back; effect is pinned exactly. */
/* oxlint-disable anti-slop/no-unknown-parameters -- this suite opens a subset Api through one helper; the erased slot is rebound to the subset's own client. */
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Order from "effect/Order";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as S from "effect/String";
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

/** The full group's tags, and a mask of the calls a generated subset keeps. */
const tags = Arr.fromIterable(AgentApi.group.requests.keys());

const masks = Arbitrary.all(Arr.map(tags, () => Arbitrary.schema(Schema.Boolean)));

const exposedOf = (mask: ReadonlyArray<boolean>): ReadonlyArray<string> =>
  Arr.filter(tags, (_tag, index) => mask[index] === true);

const keysOf = (group: {
  readonly requests: ReadonlyMap<string, unknown>;
}): ReadonlyArray<string> => Arr.sort(Arr.fromIterable(group.requests.keys()), Order.String);

const sameKeys = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.length === right.length && Arr.every(left, (tag, index) => tag === right[index]);

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A) => boolean,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 100, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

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

  property("publishes exactly the calls it is given, as the group's own RPCs", masks, (mask) => {
    const exposed = exposedOf(mask);
    const subset = AgentApi.subset({ expose: exposed });

    return (
      sameKeys(keysOf(subset.group), Arr.sort(exposed, Order.String)) &&
      Arr.every(
        exposed,
        (tag) => subset.group.requests.get(tag) === AgentApi.group.requests.get(tag),
      )
    );
  });

  property("publishes a repeated tag once", masks, (mask) => {
    const exposed = exposedOf(mask);
    const once = AgentApi.subset({ expose: exposed });
    const twice = AgentApi.subset({ expose: [...exposed, ...exposed] });

    return sameKeys(keysOf(once.group), keysOf(twice.group));
  });

  property("is idempotent on its own calls", masks, (mask) => {
    const exposed = exposedOf(mask);
    const once = AgentApi.subset({ expose: exposed });
    const twice = once.subset({ expose: exposed });

    return (
      sameKeys(keysOf(once.group), keysOf(twice.group)) &&
      Arr.every(exposed, (tag) => once.group.requests.get(tag) === twice.group.requests.get(tag))
    );
  });

  const unknownTags = Arbitrary.schema(Schema.String).pipe(
    Arbitrary.filter((tag) => !AgentApi.group.requests.has(tag)),
  );

  property("refuses a tag the group does not hold, and says how to fix it", unknownTags, (tag) => {
    try {
      AgentApi.subset({ expose: [tag] });

      return false;
    } catch (error) {
      return (
        Schema.is(AgentApiConfigError)(error) &&
        S.includes(tag)(error.message) &&
        S.includes("Fix:")(error.message)
      );
    }
  });

  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("serves the exposed reads and rejects a call outside the subset", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { client, dispose } = yield* openClient(agent, BrowserApi.group, browserConnect);
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const page = yield* client.conversation(agent.conversationId).entries();
        expect(page.items).toStrictEqual([]);

        // A call outside the subset is not on the client at all: the published
        // group holds only the exposed tags, and the client is built from it.
        expect(BrowserApi.group.requests.has("Submit")).toBe(false);
        expect(Reflect.has(client, "Submit")).toBe(false);
      }),
    );
  });
});
