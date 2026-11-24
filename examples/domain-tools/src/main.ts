import { MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import { accountAssistant, accountBridge } from "./agent.ts";
import { entryText } from "./transcript.ts";

const email = "ada@example.com";

const program = Effect.gen(function* () {
  const agent = yield* PiDurable(
    accountAssistant(email, `${email} is on the pro plan with a balance of 42.`),
  );

  const submission = yield* agent.submit({
    type: "input",
    content: `What plan is ${email} on?`,
  });
  const settled = yield* agent.wait(submission);

  if (settled.status !== "done" || settled.type !== "input") {
    return yield* Effect.die(`The submission settled ${settled.status}.`);
  }

  const entries = yield* agent.entries();
  const toolResult = entries.find((entry) => entry.kind === "pi.tool-result");
  const answerEntry = entries.find((entry) => entry.id === settled.answer);

  console.log(`tool: ${entryText(toolResult) ?? "(no tool result)"}`);
  console.log(`answer: ${entryText(answerEntry) ?? "(no answer text)"}`);
});

Effect.runPromise(
  program.pipe(Effect.provide(accountBridge.layer), Effect.provide(MemoryHost())),
).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
