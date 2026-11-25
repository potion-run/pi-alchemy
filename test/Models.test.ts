// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Records from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as S from "effect/String";
import { Models as RootModels } from "../src/index.ts";
import { Models as ModelLockModels } from "../src/ModelLock.ts";
import { Models } from "../src/Models.ts";

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A) => boolean,
) =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 200, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

const modelsWithOpenAI = () => {
  const models = createModels();

  models.setProvider(openaiProvider());

  return models;
};

/** The first chat model pi-ai ships for `openai`, which the lock must accept. */
const knownOpenAiId = (): string => {
  const first = modelsWithOpenAI().getModels("openai")[0];

  if (first === undefined) throw new Error("the openai provider ships no chat models");

  return first.id;
};

/** How a generated setting reference resolves: shipped, a typo'd id, or an unregistered provider. */
const referenceKind = Arbitrary.schema(
  Schema.Literals(["known", "unknown-id", "unknown-provider"]),
);

const selections = Arbitrary.array(referenceKind, { maxLength: 4 });

const keysFor = (kinds: ReadonlyArray<string>, known: string): ReadonlyArray<string> =>
  Arr.map(kinds, (kind, index) =>
    Match.value(kind).pipe(
      Match.when("known", () => `openai/${known}`),
      Match.when("unknown-id", () => `openai/not-a-model-${index}`),
      Match.orElse(() => `not-a-provider-${index}/model`),
    ),
  );

const settingsWith = (keys: ReadonlyArray<string>) => ({
  compaction: { modelOverrides: Records.fromEntries(Arr.map(keys, (key) => [key, {}])) },
});

const occurrences = (message: string, key: string): number =>
  S.split(`\`${key}\``)(message).length - 1;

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

describe("Models.fromConfig", () => {
  it.effect("binds the key alchemy names and registers the provider it belongs to", () =>
    Effect.gen(function* () {
      const models = yield* Models.fromConfig({
        providers: { openai: "PI_ALCHEMY_CONFIG_OPENAI_KEY" },
      });

      const auth = yield* Effect.promise(() => models.getAuth("openai"));

      expect(auth?.auth.apiKey).toBe("config-openai-secret");
      expect(models.getModels("openai").length).toBeGreaterThan(0);
    }).pipe(
      // Alchemy installs the provider a Worker init reads; a test supplies the same shape.
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ PI_ALCHEMY_CONFIG_OPENAI_KEY: "config-openai-secret" }),
      ),
    ),
  );

  it.effect("accepts a literal secret and a shared Config, not just an env key", () =>
    Effect.gen(function* () {
      const models = yield* Models.fromConfig({
        providers: {
          openai: Redacted.make("literal-openai-secret"),
          anthropic: Config.Redacted("PI_ALCHEMY_SHARED_ANTHROPIC_KEY"),
        },
      });

      const openai = yield* Effect.promise(() => models.getAuth("openai"));
      const anthropic = yield* Effect.promise(() => models.getAuth("anthropic"));

      expect(openai?.auth.apiKey).toBe("literal-openai-secret");
      expect(anthropic?.auth.apiKey).toBe("shared-anthropic-secret");
    }).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ PI_ALCHEMY_SHARED_ANTHROPIC_KEY: "shared-anthropic-secret" }),
      ),
    ),
  );

  it.effect("fails with the config error when the key is not bound", () =>
    Effect.gen(function* () {
      const failure = yield* Models.fromConfig({
        providers: { openai: "PI_ALCHEMY_MISSING_KEY" },
      }).pipe(Effect.flip);

      expect(failure._tag).toBe("ConfigError");
    }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({}))),
  );
});

describe("Models.validate", () => {
  property(
    "fails exactly when a reference names a model pi-ai does not ship",
    selections,
    (kinds) => {
      const models = modelsWithOpenAI();
      const keys = keysFor(kinds, knownOpenAiId());

      const exit = Models.validate({ models, settings: settingsWith(keys) }).pipe(
        Effect.exit,
        Effect.runSync,
      );

      const expectedFailure = Arr.some(kinds, (kind) => kind !== "known");

      return Exit.isFailure(exit) === expectedFailure;
    },
  );

  property("names each unknown reference once, in sorted order", selections, (kinds) => {
    const models = modelsWithOpenAI();
    const keys = keysFor(kinds, knownOpenAiId());

    const exit = Models.validate({ models, settings: settingsWith(keys) }).pipe(
      Effect.exit,
      Effect.runSync,
    );

    if (!Arr.some(kinds, (kind) => kind !== "known")) return Exit.isSuccess(exit);

    if (Exit.isSuccess(exit)) return false;

    const failure = Cause.findErrorOption(exit.cause);

    if (Option.isNone(failure)) return false;

    const message = failure.value.message;
    const unknown = Arr.filter(keys, (_key, index) => kinds[index] !== "known");
    const sorted = Arr.sort(unknown, Order.String);

    const positions = Arr.map(sorted, (key) =>
      Option.getOrUndefined(S.indexOf(`\`${key}\``)(message)),
    );

    return (
      Arr.every(unknown, (key) => occurrences(message, key) === 1) &&
      Arr.every(
        positions,
        (position, index) =>
          position !== undefined && (index === 0 || position > (positions[index - 1] ?? -1)),
      )
    );
  });

  property("lists no reference the catalog ships", selections, (kinds) => {
    const models = modelsWithOpenAI();
    const known = knownOpenAiId();

    const exit = Models.validate({ models, settings: settingsWith(keysFor(kinds, known)) }).pipe(
      Effect.exit,
      Effect.runSync,
    );

    if (!Arr.contains(kinds, "known")) return true;

    if (Exit.isSuccess(exit)) return true;

    const failure = Cause.findErrorOption(exit.cause);

    return Option.isNone(failure) || !S.includes(`\`openai/${known}\``)(failure.value.message);
  });

  property("tells the caller to register a provider pi-ai does not know", selections, (kinds) => {
    const models = modelsWithOpenAI();

    const exit = Models.validate({
      models,
      settings: settingsWith(keysFor(kinds, knownOpenAiId())),
    }).pipe(Effect.exit, Effect.runSync);

    if (!Arr.contains(kinds, "unknown-provider") || Exit.isSuccess(exit)) return true;

    const failure = Cause.findErrorOption(exit.cause);

    return Option.isNone(failure) || S.includes("fromSecrets")(failure.value.message);
  });

  property("answers the same for a reader and for the value it returns", selections, (kinds) => {
    const models = modelsWithOpenAI();
    const settings = settingsWith(keysFor(kinds, knownOpenAiId()));

    const direct = Models.validate({ models, settings }).pipe(Effect.exit, Effect.runSync);

    const deferred = Models.validate({ models: () => models, settings: () => settings }).pipe(
      Effect.exit,
      Effect.runSync,
    );

    return Exit.isSuccess(direct) === Exit.isSuccess(deferred);
  });

  it.effect("walks nested tool settings for the models they name", () => {
    const models = modelsWithOpenAI();

    // SAFETY: `HarnessSettings` does not name a tool's own `settings`/`tools`
    // members; the lock walks them structurally, so the test passes the shape
    // the harness stores rather than the narrower public type.
    const settings = {
      tools: [
        {
          name: "outer",
          settings: { tools: [{ name: "inner", model: "openai/not-a-nested-model" }] },
        },
      ],
    } as Parameters<typeof Models.validate>[0]["settings"];

    return Effect.gen(function* () {
      const failure = yield* Models.validate({ models, settings }).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentModelError");
      expect(failure.message).toContain("openai/not-a-nested-model");
    });
  });
});

describe("Models surface", () => {
  it("exposes fromConfig, fromSecrets, and validate from the root barrel, /Models, and /ModelLock", () => {
    expect(RootModels).toBe(Models);
    expect(ModelLockModels).toBe(Models);
    expect(Arr.sort(Records.keys(RootModels), Order.String)).toStrictEqual(
      Arr.sort(Records.keys(Models), Order.String),
    );
    expect(Arr.sort(Records.keys(Models), Order.String)).toStrictEqual([
      "fromConfig",
      "fromSecrets",
      "validate",
    ]);
  });
});
