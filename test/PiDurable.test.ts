import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { MemoryHost, PiDurable } from "../src/index.ts";

const models = createModels();

describe("PiDurable", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("shares one conversation between every PiDurable call on the host", () =>
      Effect.gen(function* () {
        const first = yield* PiDurable({ models });
        const second = yield* PiDurable({ models });

        expect(second.conversationId).toBe(first.conversationId);
      }),
    );

    it.effect("round-trips a passive entry through the durable transcript", () =>
      Effect.gen(function* () {
        const writer = yield* PiDurable({ models });
        const reader = yield* PiDurable({ models });

        yield* writer.submit({
          type: "write",
          entry: { kind: "app.note", data: { text: "hello" } },
        });

        const entries = yield* reader.entries();
        expect(entries[0]?.kind).toBe("app.note");
        expect(entries[0]?.data).toStrictEqual({ text: "hello" });
      }),
    );

    it.effect("maps a call on a closed Harness to AgentRequestError", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        yield* agent.close;

        const failure = yield* agent.entries().pipe(Effect.flip);

        expect(failure._tag).toBe("AgentRequestError");
      }),
    );

    it.effect("maps wake and resume after close to AgentRequestError", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        yield* agent.close;

        const wake = yield* agent.wake.pipe(Effect.flip);
        expect(wake._tag).toBe("AgentRequestError");
        expect(wake.message).toContain("Fix:");

        const resume = yield* agent.resume.pipe(Effect.flip);
        expect(resume._tag).toBe("AgentRequestError");
        expect(resume.message).toContain("Fix:");
      }),
    );
  });
});
