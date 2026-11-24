import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { Agent, MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";

const models = Agent.script([
  fauxAssistantMessage([fauxText("first")]),
  fauxAssistantMessage([fauxText("second")]),
]);

const Assistant = Agent.define("Assistant", {
  models,
  agent: { model: { provider: "faux", modelId: "faux-1" } },
});

export const turn = Effect.gen(function* () {
  const agent = yield* PiDurable(Assistant);

  yield* agent.ask("one");

  const pending = models.pending();
  const calls = models.calls();

  yield* models.assertExhausted;

  return { pending, calls };
}).pipe(Effect.provide(MemoryHost()));
