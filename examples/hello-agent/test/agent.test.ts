import { describe, expect, it } from "@effect/vitest";
import { AgentStory } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import { helloAssistant } from "../src/agent.ts";

const answer = "Hello from a durable agent.";

describe("hello agent", () => {
  it.effect("answers and commits the answer to the durable transcript", () =>
    Effect.gen(function* () {
      const story = AgentStory.make(helloAssistant(answer));

      yield* story(AgentStory.when("Say hello."), AgentStory.replied(answer));
    }),
  );
});
