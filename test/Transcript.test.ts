// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  ToolResultEntry,
  createRegistry,
  defineExtension,
  defineTool,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Agent, MemoryHost, PiDurable } from "../src/index.ts";
import { EntryRecordSchema } from "../src/Protocol.ts";
import { textOf, toolResultOf, toolTextOf } from "../src/Transcript.ts";

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A) => boolean,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 200, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

interface GeneratedPart {
  readonly type: "text" | "thinking" | "toolCall";
  readonly text: string;
}

interface ModelMessage {
  readonly role: string;
  readonly toolName?: string;
  readonly content: string | ReadonlyArray<GeneratedPart>;
}

const GeneratedPartSchema = Schema.Struct({
  type: Schema.Literals(["text", "thinking", "toolCall"]),
  text: Schema.String,
});

const generatedParts = Arbitrary.array(Arbitrary.schema(GeneratedPartSchema), { maxLength: 6 });

const partsWithText = Arbitrary.all({
  first: Arbitrary.schema(Schema.String),
  rest: generatedParts,
}).pipe(Arbitrary.map(({ first, rest }) => [{ type: "text" as const, text: first }, ...rest]));

const entryOf = (id: number, kind: string, model: ReadonlyArray<ModelMessage>): EntryRecord =>
  Option.getOrThrow(
    Schema.decodeUnknownOption(EntryRecordSchema)({ id, conversationId: 1, kind, model }),
  );

const textPartsOf = (parts: ReadonlyArray<GeneratedPart>): string =>
  Arr.join(
    Arr.flatMap(parts, (part) => (part.type === "text" ? [part.text] : [])),
    "",
  );

const toolResultEntry = (id: number, toolName: string, parts: ReadonlyArray<GeneratedPart>) =>
  entryOf(id, ToolResultEntry.kind, [{ role: "toolResult", toolName, content: parts }]);

describe("Transcript text", () => {
  property("answers an assistant entry's text parts in order", partsWithText, (parts) => {
    const entry = entryOf(1, "pi.assistant", [{ role: "assistant", content: parts }]);

    return textOf(entry) === textPartsOf(parts);
  });

  property(
    "answers string assistant content as it is",
    Arbitrary.schema(Schema.String),
    (content) => {
      const entry = entryOf(1, "pi.assistant", [{ role: "assistant", content }]);

      return textOf(entry) === content;
    },
  );

  property("answers the text parts of a tool result", generatedParts, (parts) => {
    const entry = toolResultEntry(1, "Echo", parts);

    return toolTextOf(entry) === textPartsOf(parts);
  });

  property(
    "answers the first committed result for a tool",
    Arbitrary.all({
      toolNames: Arbitrary.array(Arbitrary.schema(Schema.Literals(["Echo", "Calc", "Missing"])), {
        minLength: 1,
        maxLength: 6,
      }),
      target: Arbitrary.schema(Schema.Literals(["Echo", "Calc", "Missing"])),
    }),
    ({ toolNames, target }) => {
      const entries = Arr.map(toolNames, (toolName, index) =>
        toolResultEntry(index + 1, toolName, []),
      );

      const found = toolResultOf(entries, target);

      return Option.match(
        Arr.findFirstIndex(toolNames, (toolName) => toolName === target),
        {
          onNone: () => found === undefined,
          onSome: (index) => found?.id === entries[index]?.id,
        },
      );
    },
  );
});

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
