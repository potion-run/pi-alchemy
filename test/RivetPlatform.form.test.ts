import * as Rivet from "@alchemy.run/rivet";
import type { DurableObjectNamespace } from "@alchemy.run/rivet/DurableObject";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { Providers } from "@alchemy.run/rivet/Providers";
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import { RuntimeContext, type BaseRuntimeContext } from "alchemy/RuntimeContext";
import { Self } from "alchemy/Self";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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

interface PoolObject {
  readonly Props: { readonly main: string; readonly handler?: string };
  readonly registerPool: (
    // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- this test does not read the class's collected env.
    deploy: (env: Record<string, unknown>) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}

describe("RivetAgentPlatform form", () => {
  it.effect("builds the actor Layer and registers it with the pool", () => {
    const deployed: Array<{ main: string; handler?: string }> = [];

    const pool = Layer.effect(
      PoolHost,
      Effect.gen(function* () {
        const self = yield* Effect.serviceOption(Self);

        if (Option.isSome(self)) {
          // SAFETY: `Self` is the Durable Object class the class phase is building; this fake reads only its public props and registerPool.
          const object: PoolObject = self.value as never;
          yield* object.registerPool((_env) =>
            Effect.sync(() => {
              const handler = object.Props.handler;

              deployed.push(
                handler === undefined
                  ? { main: object.Props.main }
                  : { main: object.Props.main, handler },
              );
            }),
          );
        }

        return { deployExternal: () => Effect.void, deployCrate: () => Effect.void };
      }),
    );

    // SAFETY: the platform never reads a provider at runtime; this empty collection satisfies its type.
    const providers = Layer.succeed(Providers, {
      kind: "ProviderCollection",
      providers: {},
      get: () => undefined,
    } as never);

    // SAFETY: `resource()` reads the stack's name/stage and collections; this empty stack is enough for one class.
    const stack = Layer.succeed(StackContext, {
      name: "test",
      stage: "test",
      resources: {},
      bindings: {},
      actions: {},
    } as never);

    class PlatformActor extends Rivet.DurableObject<PlatformActor>()("PlatformActor") {}

    const PlatformActorLive = PlatformActor.make(
      { main: "test-entry", handler: "PlatformActorLive" },
      RivetAgentObject(Assistant, { live: { path: "/api/agent/live" } }).pipe(Effect.provide(pool)),
    );

    const host: DurableObjectNamespace<{}> = {
      name: "PlatformActor",
      getByName: () => ({ fetch: () => Effect.succeed(HttpServerResponse.text("ok")) }),
    };

    return Effect.scoped(
      Effect.gen(function* () {
        const conversations = yield* RivetAgentPlatform(Effect.succeed(host), PlatformActorLive, {
          path: "/api/agent",
          livePath: "/api/agent/live",
        }).pipe(Effect.provide([providers, stack]), Effect.provideService(RuntimeContext, runtime));

        expect(conversations.getByName("demo").path).toBe("/api/agent");
        expect(deployed).toStrictEqual([{ main: "test-entry", handler: "PlatformActorLive" }]);
      }),
    );
  });
});
