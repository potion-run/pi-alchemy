import { describe, expect, it } from "@effect/vitest";
import { agentClientInProcess, MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import { helloAssistant } from "../src/agent.ts";
import { assistantText } from "../src/transcript.ts";

const answer = "Hello from a durable agent.";

describe("hello agent", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("answers and commits the answer to the durable transcript", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable(helloAssistant(answer));
        const submission = yield* agent.submit({
          type: "input",
          content: "Say hello.",
        });
        const settled = yield* agent.wait(submission);

        expect(settled.status).toBe("done");
        expect(settled.type).toBe("input");

        if (settled.status !== "done" || settled.type !== "input") {
          throw new Error("the input was not answered");
        }

        const entries = yield* agent.entries();
        const answerEntry = entries.find((entry) => entry.id === settled.answer);

        expect(answerEntry?.kind).toBe("pi.assistant");
        expect(assistantText(answerEntry)).toBe(answer);
      }),
    );
  });

  it.effect("reaches the same conversation through the in-process AgentApi client", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const agent = yield* PiDurable(helloAssistant(answer));
        const client = yield* agentClientInProcess(agent);

        const accepted = yield* client.Submit({
          conversationId: agent.conversationId,
          commandId: "hello-1",
          draft: { type: "input", content: "Say hello." },
        });
        const settled = yield* client.Submission.wait({
          conversationId: agent.conversationId,
          submissionId: accepted.submissionId,
        });

        expect(settled.status).toBe("done");

        const page = yield* client.Entries.list({ conversationId: agent.conversationId });
        const answerEntry = page.items.find((entry) => entry.id === settled.answer);

        expect(assistantText(answerEntry)).toBe(answer);
      }),
    ).pipe(Effect.provide(MemoryHost())),
  );
});
