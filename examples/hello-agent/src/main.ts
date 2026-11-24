import { MemoryHost, PiDurable, Transcript } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import { helloAssistant } from "./agent.ts";

const program = Effect.gen(function* () {
  const agent = yield* PiDurable(helloAssistant("Hello from a durable agent."));
  const answer = yield* agent.ask("Say hello.");

  console.log(Transcript.textOf(answer) ?? "(the answer entry has no text)");
});

Effect.runPromise(program.pipe(Effect.provide(MemoryHost()))).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
