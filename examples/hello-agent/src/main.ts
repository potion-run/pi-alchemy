import { MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import { helloAssistant } from "./agent.ts";
import { assistantText } from "./transcript.ts";

const program = Effect.gen(function* () {
  const agent = yield* PiDurable(helloAssistant("Hello from a durable agent."));

  const submission = yield* agent.submit({
    type: "input",
    content: "Say hello.",
  });
  const settled = yield* agent.wait(submission);

  if (settled.status !== "done" || settled.type !== "input") {
    return yield* Effect.die(`The submission settled ${settled.status}.`);
  }

  const entries = yield* agent.entries();
  const answer = entries.find((entry) => entry.id === settled.answer);
  const text = assistantText(answer);

  console.log(text ?? "(the answer entry has no text)");
});

Effect.runPromise(program.pipe(Effect.provide(MemoryHost()))).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
