import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Agent, MemoryHost, PiDurable } from "../src/index.ts";

describe("Agent.script", () => {
  it.effect("reports the script's remaining and consumed responses", () =>
    Effect.gen(function* () {
      const scripted = Agent.script([
        fauxAssistantMessage([fauxText("first")]),
        fauxAssistantMessage([fauxText("second")]),
      ]);

      const Assistant = Agent.define("ScriptedAssistant", {
        models: scripted,
        agent: { model: { provider: "faux", modelId: "faux-1" } },
      });

      expect(scripted.pending()).toBe(2);
      expect(scripted.calls()).toBe(0);

      const agent = yield* PiDurable(Assistant);

      yield* agent.ask("one");
      expect(scripted.pending()).toBe(1);
      expect(scripted.calls()).toBe(1);

      const unconsumed = yield* scripted.assertExhausted.pipe(Effect.flip);
      expect(unconsumed._tag).toBe("AgentModelError");
      expect(unconsumed.message).toContain("1 unconsumed response");
      expect(unconsumed.message).toContain("Fix:");

      yield* agent.ask("two");
      expect(scripted.pending()).toBe(0);
      expect(scripted.calls()).toBe(2);

      yield* scripted.assertExhausted;
    }).pipe(Effect.provide(MemoryHost())),
  );
});
