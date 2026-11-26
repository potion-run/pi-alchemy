import { DatabaseSync } from "node:sqlite";
import type { DurableObjectNamespace, DurableObjectStub } from "@alchemy.run/rivet/DurableObject";
import type { ActorContextLike, ActorDatabase } from "@alchemy.run/rivet/DurableObjectState";
import {
  DurableObjectState,
  makeDurableObjectState,
  migrateStorage,
} from "@alchemy.run/rivet/DurableObjectState";
import { createModels } from "@earendil-works/pi-ai/models";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import { makeFetchRpcStub, serveRpc } from "alchemy/Rpc";
import { RuntimeContext, type BaseRuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Agent from "../src/Agent.ts";
import { RivetAgentObject } from "../src/RivetAgentObject.ts";
import { RivetAgentPlatform } from "../src/RivetAgentWorker.ts";

const Assistant = Agent.define("Assistant", { models: createModels() });

const runtime: BaseRuntimeContext = {
  Type: "test",
  id: "test",
  env: {},
  // oxlint-disable-next-line enfect/prefer-option-over-null -- `BaseRuntimeContext.get` is the alchemy contract; `undefined` is its absence sentinel.
  get: <T>() => Effect.succeed<T | undefined>(undefined),
  set: () => Effect.succeed("test"),
};

type Sockets = Parameters<typeof makeDurableObjectState>[2];

const sockets: Sockets = {
  add: () => {
    throw new Error("the fake gateway accepts no sockets");
  },
  remove: () => undefined,
  all: () => [],
};

// SAFETY: the fake stores only portable SQLite scalars, which node:sqlite accepts unchanged.
const bindable = (args: ReadonlyArray<unknown>) => args as never[];

/** One real actor activation: node:sqlite behind the actor's database. */
const makeState = () =>
  Effect.gen(function* () {
    const database = new DatabaseSync(":memory:");

    const db: ActorDatabase = {
      execute: <Row extends Record<string, unknown>>(query: string, ...args: unknown[]) =>
        // SAFETY: the fake stores only JSON text, safe integers, and null, so node:sqlite's rows match the actor's records.
        Promise.resolve(database.prepare(query).all(...bindable(args)) as Row[]),
      transaction: (callback) => {
        database.exec("BEGIN");

        return callback(db).then(
          (result) => {
            database.exec("COMMIT");

            return result;
          },
          (error: Error) => {
            database.exec("ROLLBACK");
            throw error;
          },
        );
      },
    };

    const context: ActorContextLike = {
      key: ["conversation"],
      db,
      schedule: { at: () => Promise.resolve("schedule"), cancel: () => Promise.resolve(true) },
      waitUntil: () => undefined,
      keepAwake: (promise) => promise,
    };

    yield* Effect.promise(() => migrateStorage(db));

    return makeDurableObjectState(
      context,
      {
        id: "rivet-gateway-test",
        construction: "rivet-gateway-test:construct",
        open: new Set(),
        next: 0,
      },
      sockets,
    );
  });

describe("RivetAgentPlatform over fetch-RPC", () => {
  it.effect("serves the real actor record through a gateway", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = yield* makeState();
        const scope = yield* Effect.scope;
        const build = yield* RivetAgentObject(Assistant, { live: { path: "/api/agent/live" } });
        const record = yield* Effect.provideService(build, DurableObjectState, state);

        const fallback =
          record.fetch ?? Effect.succeed(HttpServerResponse.text("not found", { status: 404 }));

        const serve = (request: HttpServerRequest.HttpServerRequest) =>
          serveRpc(record, fallback).pipe(
            Effect.provideService(HttpServerRequest.HttpServerRequest, request),
            Effect.provideService(DurableObjectState, state),
            Effect.provideService(Scope.Scope, scope),
            Effect.provideService(RuntimeContext, runtime),
          );

        const localFetch = (request: HttpClientRequest.HttpClientRequest) =>
          Effect.gen(function* () {
            const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
            const response = yield* serve(HttpServerRequest.fromWeb(web));

            return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
          }).pipe(Effect.orDie);

        const baseFetch = (request: HttpServerRequest.HttpServerRequest) => serve(request);

        const namespace: DurableObjectNamespace<{}> = {
          name: "Chat",
          getByName: () =>
            makeFetchRpcStub<DurableObjectStub<{}>>({
              fetch: localFetch,
              base: { fetch: baseFetch },
            }),
        };

        const conversations = yield* RivetAgentPlatform(Effect.succeed(namespace), Layer.empty, {
          path: "/api/agent",
          livePath: "/api/agent/live",
        }).pipe(Effect.provideService(RuntimeContext, runtime));

        const stub = conversations.getByName("demo");

        yield* stub.remote.submit(
          {
            conversationId: ROOT_CONVERSATION_ID,
            draft: {
              type: "write",
              entry: { kind: "app.note", data: { text: "through the gateway" } },
            },
            commandId: "rivet-gateway-1",
          },
          Headers.empty,
        );

        const page = yield* stub.remote.entries(
          { conversationId: ROOT_CONVERSATION_ID },
          Headers.empty,
        );

        expect(page.items[0]?.kind).toBe("app.note");
        expect(page.items[0]?.data).toStrictEqual({ text: "through the gateway" });

        const first = yield* stub.remote
          .watchConversation({ conversationId: ROOT_CONVERSATION_ID }, Headers.empty)
          .pipe(Stream.take(1), Stream.runHead);

        expect(Option.isSome(first)).toBe(true);
        expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");

        const live = yield* stub.fetch(
          HttpServerRequest.fromWeb(new Request("https://agent.test/api/agent/live")),
        );

        expect(live.status).toBe(426);

        const failure = yield* stub.remote
          .entries({ conversationId: 9_999_999 }, Headers.empty)
          .pipe(Effect.flip);

        expect(failure._tag).toBe("AgentApiError");
        expect(failure.reason).toBe("AgentRequestError");
      }),
    ).pipe(Effect.provideService(RuntimeContext, runtime)),
  );
});
