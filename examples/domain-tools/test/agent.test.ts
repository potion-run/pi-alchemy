import { describe, expect, it } from "@effect/vitest";
import { MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import { accountAssistant, accountBridge } from "../src/agent.ts";
import { entryText } from "../src/transcript.ts";

const email = "ada@example.com";
const answer = `${email} is on the pro plan with a balance of 42.`;

describe("domain tools", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("calls the domain toolkit and answers from its typed result", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable(accountAssistant(email, answer));
        const submission = yield* agent.submit({
          type: "input",
          content: `What plan is ${email} on?`,
        });
        const settled = yield* agent.wait(submission);

        expect(settled.status).toBe("done");

        if (settled.status !== "done" || settled.type !== "input") {
          throw new Error("the input was not answered");
        }

        const entries = yield* agent.entries();
        const toolResult = entries.find((entry) => entry.kind === "pi.tool-result");
        const answerEntry = entries.find((entry) => entry.id === settled.answer);

        expect(entryText(toolResult)).toBe(JSON.stringify({ plan: "pro", balance: 42 }));
        expect(entryText(answerEntry)).toBe(answer);
      }).pipe(Effect.provide(accountBridge.layer)),
    );
  });
});
