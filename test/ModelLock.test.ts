import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { HarnessOptions } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Models } from "../src/ModelLock.ts";

const knownModel = (provider: string) => {
  const model = builtinModels().getModels(provider)[0];

  if (model === undefined) {
    throw new Error(`pi-ai's builtin catalog has no ${provider} model to test against.`);
  }

  return model;
};

describe("Models.validate", () => {
  it.effect("fails once, naming every unknown id and the provider's known ids", () =>
    Effect.gen(function* () {
      const models = builtinModels();
      const known = knownModel("anthropic");

      const failure = yield* Models.validate({
        models,
        settings: {
          compaction: {
            modelOverrides: {
              "anthropic/not-a-real-model": { reserveTokens: 1 },
              "openai/not-a-real-model": { reserveTokens: 1 },
            },
          },
        },
      }).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentModelError");
      expect(failure.message).toContain("anthropic/not-a-real-model");
      expect(failure.message).toContain("openai/not-a-real-model");
      expect(failure.message).toContain(known.id);
      expect(failure.message).toContain("Fix:");
    }),
  );

  it.effect("fails on an unknown conversation default model", () =>
    Effect.gen(function* () {
      const models = builtinModels();

      const failure = yield* Models.validate({
        models,
        agent: { model: { provider: "anthropic", modelId: "not-a-real-model" } },
      }).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentModelError");
      expect(failure.message).toContain("anthropic/not-a-real-model");
      expect(failure.message).toContain("Fix:");
    }),
  );

  it.effect("accepts a settings tree whose model references all resolve", () =>
    Effect.gen(function* () {
      const models = builtinModels();
      const known = knownModel("anthropic");
      const key = `${known.provider}/${known.id}`;

      const helper = {
        name: "helper",
        description: "A tool whose model field the lock validates.",
        parameters: {},
        execute: () => Promise.resolve({ output: [] }),
        model: key,
      };

      const nested = {
        name: "nested",
        description: "A tool whose own settings carry a model reference.",
        parameters: {},
        execute: () => Promise.resolve({ output: [] }),
        settings: { model: { provider: known.provider, modelId: known.id } },
      };

      const settings: HarnessOptions["settings"] = {
        compaction: { modelOverrides: { [key]: { reserveTokens: 1024 } } },
        extensions: [{ name: "app.tools", tools: [helper, nested] }],
      };

      yield* Models.validate({ models, settings });
    }),
  );

  it.effect("reads models and settings from their live getters", () =>
    Effect.gen(function* () {
      const models = builtinModels();
      const known = knownModel("anthropic");
      const key = `${known.provider}/${known.id}`;

      yield* Models.validate({
        models: () => models,
        settings: () => ({ compaction: { modelOverrides: { [key]: { reserveTokens: 512 } } } }),
      });
    }),
  );
});
