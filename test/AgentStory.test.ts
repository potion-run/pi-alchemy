import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as AgentStory from "../src/AgentStory.ts";
import { Agent } from "../src/index.ts";

const Echo = defineTool({
  name: "Echo",
  description: "Echo the text it receives",
  parameters: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  execute: (args: { text: string }) =>
    Promise.resolve({ output: [{ type: "text" as const, text: `echo:${args.text}` }] }),
});

const echoRegistry = () => {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "story", tools: [Echo] }));

  return registry;
};

const model = { model: { provider: "faux", modelId: "faux-1" } };

describe("AgentStory", () => {
  it.effect("replies to a turn after the given history", () => {
    const Assistant = Agent.define("StoryReply", {
      models: Agent.script([fauxAssistantMessage([fauxText("Hi Ada.")])]),
      agent: model,
    });

    return AgentStory.make(Assistant)(
      AgentStory.given({ type: "write", entry: { kind: "app.note", data: { text: "history" } } }),
      AgentStory.givenEntries(
        { type: "write", entry: { kind: "app.note", data: { text: "older" } } },
        { type: "write", entry: { kind: "app.note", data: { text: "newest" } } },
      ),
      AgentStory.when("hello"),
      AgentStory.replied("Hi Ada."),
      AgentStory.repliedWith((entry) => entry.kind === "pi.assistant"),
      AgentStory.steps.then((transcript) => {
        expect(transcript.answer?.kind).toBe("pi.assistant");
        expect(transcript.textOf(transcript.answer)).toBe("Hi Ada.");
        expect(Arr.map(transcript.entries, (entry) => entry.kind)).toEqual(
          expect.arrayContaining(["app.note", "pi.user", "pi.assistant"]),
        );
      }),
    );
  });

  it.effect("calls a tool and replies with its result", () => {
    const Assistant = Agent.define("StoryTool", {
      models: Agent.script([
        fauxAssistantMessage([fauxToolCall("Echo", { text: "hi" }, { id: "call-1" })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage([fauxText("done")]),
      ]),
      registry: echoRegistry(),
      agent: model,
    });

    return AgentStory.make(Assistant)(
      AgentStory.when("echo hi"),
      AgentStory.toolCalled("Echo"),
      AgentStory.toolReplied("Echo", "echo:hi"),
      AgentStory.replied("done"),
      AgentStory.steps.then((transcript) => {
        expect(transcript.toolResults).toHaveLength(1);
        expect(transcript.textOf(transcript.answer)).toBe("done");
      }),
    );
  });

  it.effect("asserts a rejection and reports the transcript when another step fails", () => {
    const Assistant = Agent.define("StoryRejected", {
      models: Agent.script([fauxAssistantMessage([fauxText("unused")])]),
      agent: model,
    });

    return Effect.gen(function* () {
      yield* AgentStory.make(Assistant, { models: Agent.script([]) })(
        AgentStory.when("hello"),
        AgentStory.rejected("model_error"),
      );

      const failure = yield* AgentStory.make(Assistant, { models: Agent.script([]) })(
        AgentStory.when("hello"),
        AgentStory.replied("Hi Ada."),
      ).pipe(Effect.flip);

      expect(failure._tag).toBe("StoryFailure");
      expect(failure.message).toContain("The story step `replied(...)` failed");
      expect(failure.message).toContain("pi.user");
      expect(failure.message).toContain("Fix:");
    });
  });
});
