import { createModels } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Agent } from "../src/index.ts";

/** The first model pi-ai ships for `provider`, which a settings reference must resolve. */
const knownModel = (provider: string) => {
  const model = builtinModels().getModels(provider)[0];

  if (model === undefined) {
    throw new Error(`pi-ai's builtin catalog has no ${provider} model to test against.`);
  }

  return model;
};

const known = knownModel("anthropic");

const Assistant = Agent.define("Assistant", {
  models: createModels(),
  settings: {
    compaction: {
      modelOverrides: { [`${known.provider}/${known.id}`]: { reserveTokens: 1024 } },
    },
  },
});

const Broken = Agent.define("Broken", {
  models: createModels(),
  settings: {
    compaction: { modelOverrides: { "anthropic/not-a-model": { reserveTokens: 1024 } } },
  },
});

describe("Agent.verify", () => {
  it.effect("reports no problems for a definition whose model references resolve", () =>
    Effect.gen(function* () {
      const problems = yield* Agent.verify(Assistant);

      expect(problems).toStrictEqual([]);
    }),
  );

  it.effect("reports an unshipped model reference as one AgentModelError", () =>
    Effect.gen(function* () {
      const problems = yield* Agent.verify(Broken);
      const problem = problems[0];

      expect(problems).toHaveLength(1);
      expect(problem?._tag).toBe("AgentModelError");
      expect(problem?.message).toContain("anthropic/not-a-model");
      expect(problem?.message).toContain("Fix:");
    }),
  );

  it.effect("checks a definition with no AgentHost in the environment", () =>
    Effect.gen(function* () {
      // Providing an empty context is the assertion: `verify` requiring
      // `AgentHost` would not typecheck here and would fail at run time.
      const problems = yield* Agent.verify(Broken).pipe(Effect.provideContext(Context.empty()));

      expect(problems).toHaveLength(1);
    }),
  );
});
