import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Records from "effect/Record";
import * as Redacted from "effect/Redacted";
import { Models as RootModels } from "../src/index.ts";
import { Models as ModelLockModels } from "../src/ModelLock.ts";
import { Models } from "../src/Models.ts";

describe("Models.fromSecrets", () => {
  it.effect("registers only the named providers and resolves their secrets", () =>
    Effect.gen(function* () {
      const models = yield* Models.fromSecrets({
        providers: {
          anthropic: Effect.succeed(Redacted.make("anthropic-secret")),
          openai: Effect.succeed({ value: "openai-secret" }),
        },
      });

      expect(
        Arr.sort(
          Arr.map(models.getProviders(), ({ id }) => id),
          Order.String,
        ),
      ).toStrictEqual(["anthropic", "openai"]);
      expect(models.getModels("openai").length).toBeGreaterThan(0);

      const anthropicAuth = yield* Effect.promise(() => models.getAuth("anthropic"));
      const openaiAuth = yield* Effect.promise(() => models.getAuth("openai"));

      expect(anthropicAuth?.auth.apiKey).toBe("anthropic-secret");
      expect(openaiAuth?.auth.apiKey).toBe("openai-secret");
    }),
  );

  it.effect("fails with the valid provider names when pi-ai does not ship one", () =>
    Effect.gen(function* () {
      const failure = yield* Models.fromSecrets({
        providers: { "not-a-provider": Effect.succeed(Redacted.make("secret")) },
      }).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentModelError");
      expect(failure.message).toContain("not-a-provider");
      expect(failure.message).toContain("anthropic");
      expect(failure.message).toContain("openai");
    }),
  );

  it.effect("rejects a provider that authenticates only through OAuth", () =>
    Effect.gen(function* () {
      const failure = yield* Models.fromSecrets({
        providers: { "openai-codex": Effect.succeed(Redacted.make("secret")) },
      }).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentModelError");
      expect(failure.message).toContain("OAuth");
    }),
  );
});

describe("Models surface", () => {
  it("exposes fromSecrets and validate from the root barrel, /Models, and /ModelLock", () => {
    expect(RootModels).toBe(Models);
    expect(ModelLockModels).toBe(Models);
    expect(Arr.sort(Records.keys(RootModels), Order.String)).toStrictEqual(
      Arr.sort(Records.keys(Models), Order.String),
    );
    expect(Arr.sort(Records.keys(Models), Order.String)).toStrictEqual(["fromSecrets", "validate"]);
  });
});
