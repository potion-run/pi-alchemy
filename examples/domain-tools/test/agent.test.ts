import { describe, expect, it } from "@effect/vitest";
import { AgentStory, Transcript } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import { accountAssistant, accountBridge } from "../src/agent.ts";

const email = "ada@example.com";
const answer = `${email} is on the pro plan with a balance of 42.`;

describe("domain tools", () => {
  it.effect("calls the domain toolkit and answers from its typed result", () =>
    AgentStory.make(accountAssistant(email, answer))(
      AgentStory.when(`What plan is ${email} on?`),
      AgentStory.toolCalled("AccountSummary"),
      AgentStory.toolReplied("AccountSummary", JSON.stringify({ plan: "pro", balance: 42 })),
      AgentStory.replied(answer),
    ).pipe(Effect.provide(accountBridge.layer)),
  );

  it.effect("keeps the tool result in the transcript for the answer", () =>
    AgentStory.make(accountAssistant(email, answer))(
      AgentStory.when(`What plan is ${email} on?`),
      AgentStory.steps.then((transcript) => {
        const toolResult = Transcript.toolResultOf(transcript.toolResults, "AccountSummary");

        expect(Transcript.toolTextOf(toolResult)).toBe(
          JSON.stringify({ plan: "pro", balance: 42 }),
        );
        expect(transcript.textOf(transcript.answer)).toBe(answer);
      }),
    ).pipe(Effect.provide(accountBridge.layer)),
  );
});
