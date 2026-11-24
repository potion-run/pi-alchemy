import { describe, expect, it } from "@effect/vitest";
import { MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { NoteWriter, note, supervisor, supervisorModels, writerBridge } from "../src/agents.ts";
import { entryText } from "../src/transcript.ts";

const answer = "The worker's transcript now has the note.";

describe("agent of agents", () => {
  it.effect("the supervisor writes through the worker's published AgentApi", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const writerHost = yield* Layer.build(MemoryHost());
        const supervisorHost = yield* Layer.build(MemoryHost());

        const writer = yield* PiDurable(NoteWriter).pipe(Effect.provideContext(writerHost));
        const bridge = writerBridge(writer);
        const Supervisor = supervisor(
          supervisorModels(writer.conversationId, answer),
          bridge.registry,
        );

        yield* Effect.gen(function* () {
          const agent = yield* PiDurable(Supervisor).pipe(Effect.provideContext(supervisorHost));

          const submission = yield* agent.submit({
            type: "input",
            content: "Write the note through the worker.",
          });
          const settled = yield* agent.wait(submission);

          expect(settled.status).toBe("done");

          if (settled.status !== "done" || settled.type !== "input") {
            throw new Error("the supervisor was not answered");
          }

          const supervisorEntries = yield* agent.entries();
          const toolResult = supervisorEntries.find((entry) => entry.kind === "pi.tool-result");
          const answerEntry = supervisorEntries.find((entry) => entry.id === settled.answer);

          expect(entryText(toolResult)).toContain("submissionId");
          expect(entryText(answerEntry)).toBe(answer);
        }).pipe(Effect.provide(bridge.layer));

        const writerEntries = yield* writer.entries();

        expect(writerEntries[0]?.kind).toBe("app.note");
        expect(writerEntries[0]?.data).toStrictEqual({ text: note });
      }),
    ),
  );
});
