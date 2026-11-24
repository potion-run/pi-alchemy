import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Agent, MemoryHost, PiDurable } from "../src/index.ts";
import { textOf, toolResultOf, toolTextOf } from "../src/Transcript.ts";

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
  registry.install(defineExtension({ name: "transcript", tools: [Echo] }));

  return registry;
};

describe("Transcript", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("reads assistant text and the tool result a real Harness committed", () =>
      Effect.gen(function* () {
        const Assistant = Agent.define("TranscriptAssistant", {
          models: Agent.script([
            fauxAssistantMessage([fauxToolCall("Echo", { text: "hi" }, { id: "call-1" })], {
              stopReason: "toolUse",
            }),
            fauxAssistantMessage([fauxText("done")]),
          ]),
          registry: echoRegistry(),
          agent: { model: { provider: "faux", modelId: "faux-1" } },
        });

        const agent = yield* PiDurable(Assistant);
        const answer = yield* agent.ask("echo hi");
        const entries = yield* agent.entries();
        const toolResult = toolResultOf(entries, "Echo");

        expect(answer.kind).toBe("pi.assistant");
        expect(textOf(answer)).toBe("done");
        expect(toolResult?.kind).toBe("pi.tool-result");
        expect(toolTextOf(toolResult)).toBe("echo:hi");
        expect(toolResultOf(entries, "Missing")).toBeUndefined();
        expect(textOf(toolResult)).toBeUndefined();
        expect(toolTextOf(answer)).toBeUndefined();
      }),
    );
  });
});
