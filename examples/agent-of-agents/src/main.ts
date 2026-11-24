import { MemoryHost, PiDurable, Transcript } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { NoteWriter, note, supervisor, supervisorModels, writerBridge } from "./agents.ts";

const answer = "The worker's transcript now has the note.";

const program = Effect.gen(function* () {
  const writerHost = yield* Layer.build(MemoryHost());
  const supervisorHost = yield* Layer.build(MemoryHost());

  const writer = yield* PiDurable(NoteWriter).pipe(Effect.provideContext(writerHost));
  const bridge = writerBridge(writer);
  const Supervisor = supervisor(supervisorModels(writer.conversationId, answer), bridge.registry);

  yield* Effect.gen(function* () {
    const agent = yield* PiDurable(Supervisor).pipe(Effect.provideContext(supervisorHost));

    const answerEntry = yield* agent.ask("Write the note through the worker.");

    console.log(`supervisor: ${Transcript.textOf(answerEntry) ?? "(no answer text)"}`);
  }).pipe(Effect.provide(bridge.layer));

  const writerEntries = yield* writer.entries();

  console.log(`worker: ${JSON.stringify(writerEntries[0]?.data ?? null)}`);
  console.log(`worker conversation: ${writer.conversationId} (${note})`);
}).pipe(Effect.scoped);

Effect.runPromise(program).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
