import { MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { NoteWriter, note, supervisor, supervisorModels, writerBridge } from "./agents.ts";
import { entryText } from "./transcript.ts";

const answer = "The worker's transcript now has the note.";

const program = Effect.gen(function* () {
  const writerHost = yield* Layer.build(MemoryHost());
  const supervisorHost = yield* Layer.build(MemoryHost());

  const writer = yield* PiDurable(NoteWriter).pipe(Effect.provideContext(writerHost));
  const bridge = writerBridge(writer);
  const Supervisor = supervisor(supervisorModels(writer.conversationId, answer), bridge.registry);

  yield* Effect.gen(function* () {
    const agent = yield* PiDurable(Supervisor).pipe(Effect.provideContext(supervisorHost));

    const submission = yield* agent.submit({
      type: "input",
      content: "Write the note through the worker.",
    });
    const settled = yield* agent.wait(submission);

    if (settled.status !== "done" || settled.type !== "input") {
      return yield* Effect.die(`The submission settled ${settled.status}.`);
    }

    const supervisorEntries = yield* agent.entries();
    const answerEntry = supervisorEntries.find((entry) => entry.id === settled.answer);

    console.log(`supervisor: ${entryText(answerEntry) ?? "(no answer text)"}`);
  }).pipe(Effect.provide(bridge.layer));

  const writerEntries = yield* writer.entries();

  console.log(`worker: ${JSON.stringify(writerEntries[0]?.data ?? null)}`);
  console.log(`worker conversation: ${writer.conversationId} (${note})`);
}).pipe(Effect.scoped);

Effect.runPromise(program).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
