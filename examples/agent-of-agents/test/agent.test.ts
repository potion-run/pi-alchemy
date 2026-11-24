import { describe, expect, it } from "@effect/vitest";
import { MemoryHost, PiDurable, Transcript } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { NoteWriter, note, supervisor, supervisorModels, writerBridge } from "../src/agents.ts";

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

          const answerEntry = yield* agent.ask("Write the note through the worker.");
          const supervisorEntries = yield* agent.entries();
          const toolResult = Transcript.toolResultOf(supervisorEntries, "Agent_Submit");

          expect(Transcript.toolTextOf(toolResult)).toContain("submissionId");
          expect(Transcript.textOf(answerEntry)).toBe(answer);
        }).pipe(Effect.provide(bridge.layer));

        const writerEntries = yield* writer.entries();

        expect(writerEntries[0]?.kind).toBe("app.note");
        expect(writerEntries[0]?.data).toStrictEqual({ text: note });
      }),
    ),
  );
});
