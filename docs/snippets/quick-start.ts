import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { Agent, MemoryHost, PiDurable, Transcript } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";

const models = createModels();

models.setProvider(openaiProvider()); // reads OPENAI_API_KEY

const Assistant = Agent.define("Assistant", {
  models,
  // Every conversation this host opens starts on this model.
  agent: { model: { provider: "openai", modelId: "gpt-6-luna" } },
});

export const program = Effect.gen(function* () {
  const agent = yield* PiDurable(Assistant);
  const answer = yield* agent.ask("What is the capital of France?");

  return Transcript.textOf(answer) ?? "no answer";
}).pipe(Effect.provide(MemoryHost()));
