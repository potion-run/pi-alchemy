import { MemoryHost, PiDurable, Transcript } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import { accountAssistant, accountBridge } from "./agent.ts";

const email = "ada@example.com";

const program = Effect.gen(function* () {
  const agent = yield* PiDurable(
    accountAssistant(email, `${email} is on the pro plan with a balance of 42.`),
  );

  const answer = yield* agent.ask(`What plan is ${email} on?`);
  const entries = yield* agent.entries();
  const toolResult = Transcript.toolResultOf(entries, "AccountSummary");

  console.log(`tool: ${Transcript.toolTextOf(toolResult) ?? "(no tool result)"}`);
  console.log(`answer: ${Transcript.textOf(answer) ?? "(no answer text)"}`);
});

Effect.runPromise(
  program.pipe(Effect.provide(accountBridge.layer), Effect.provide(MemoryHost())),
).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
