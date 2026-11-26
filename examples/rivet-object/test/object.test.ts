import { DatabaseSync } from "node:sqlite";
import type { ActorContextLike, ActorDatabase } from "@alchemy.run/rivet/DurableObjectState";
import {
  DurableObjectState,
  makeDurableObjectState,
  migrateStorage,
} from "@alchemy.run/rivet/DurableObjectState";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import type { AgentRemoteRpc } from "@potion.run/pi-alchemy";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { AssistantActor } from "../src/object.ts";

type ActorState = ReturnType<typeof makeDurableObjectState>;

type Sockets = Parameters<typeof makeDurableObjectState>[2];

/** The test accepts no WebSockets: `live` is wired, but this test drives only the HTTP and RPC surfaces. */
const sockets: Sockets = {
  add: () => {
    throw new Error("The Rivet example test accepts no WebSockets");
  },
  remove: () => undefined,
  all: () => [],
};

const bindable = (args: ReadonlyArray<unknown>) => args as never[];

/**
 * A stand-in for a Rivet actor activation: `node:sqlite` behind the actor's
 * `ActorDatabase`, and alchemy's real `makeDurableObjectState`, so the object
 * runs against the same state shape the actor runtime provides.
 */
const makeState = (): Effect.Effect<ActorState> =>
  Effect.gen(function* () {
    const database = new DatabaseSync(":memory:");

    const db: ActorDatabase = {
      execute: <Row extends Record<string, unknown>>(query: string, ...args: unknown[]) =>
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
      schedule: {
        at: () => Promise.resolve("schedule"),
        cancel: () => Promise.resolve(true),
      },
      waitUntil: () => undefined,
      keepAwake: (promise) => promise,
    };

    yield* Effect.promise(() => migrateStorage(db));

    return makeDurableObjectState(
      context,
      { id: "rivet-example", construction: "rivet-example:construct", open: new Set(), next: 0 },
      sockets,
    );
  });

describe("RivetAgentObject", () => {
  it.effect("serves the actor's methods, fetch, and alarm over one conversation", () =>
    Effect.gen(function* () {
      const state = yield* makeState();
      const build = yield* AssistantActor;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const actor = yield* Effect.provideService(build, DurableObjectState, state);

          yield* actor.note("first");

          const entries = yield* actor.entries();

          expect(entries[0]?.kind).toBe("app.note");
          expect(entries[0]?.data).toStrictEqual({ text: "first" });

          const agentEntries = actor["agentEntries"] as AgentRemoteRpc["agentEntries"];
          const remoteEntries = yield* agentEntries({ conversationId: ROOT_CONVERSATION_ID });

          expect(remoteEntries.items[0]?.kind).toBe("app.note");

          if (actor.fetch === undefined) throw new Error("the actor served no fetch");

          const response = yield* Effect.scoped(
            actor.fetch.pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(new Request("https://agent.test/health")),
              ),
              Effect.provideService(DurableObjectState, state),
            ),
          );

          expect(response.status).toBe(200);

          if (actor.alarm === undefined) throw new Error("the actor served no alarm");

          yield* actor.alarm().pipe(Effect.provideService(DurableObjectState, state));
        }),
      ).pipe(Effect.provide(RuntimeContext.phantom));
    }),
  );
});
