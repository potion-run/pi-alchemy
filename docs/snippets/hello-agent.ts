import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { Agent, MemoryHost, PiDurable, Transcript } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";

const models = Agent.script([fauxAssistantMessage([fauxText("Paris")])]);

const Assistant = Agent.define("Assistant", {
  models,
  agent: { model: { provider: "faux", modelId: "faux-1" } },
});

export const answer = Effect.gen(function* () {
  const agent = yield* PiDurable(Assistant);
  const entry = yield* agent.ask("What is the capital of France?");

  yield* models.assertExhausted;

  return Transcript.textOf(entry) ?? "no answer";
}).pipe(Effect.provide(MemoryHost()));
