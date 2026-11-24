import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type TextContent,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  configure,
  createRegistry,
  defineExtension,
  defineTool,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Agent, AgentRuntime, MemoryHost, PiDurable } from "../src/index.ts";

const models = createModels();

const Assistant = Agent.define("Assistant", { models });

const Reviewer = Agent.define("Reviewer", { models });

const toolResultOf = (entries: ReadonlyArray<EntryRecord>): Option.Option<ToolResultMessage> =>
  Arr.findFirst(
    Arr.flatMap(entries, (entry) => entry.model ?? []),
    (message): message is ToolResultMessage => message.role === "toolResult",
  );

const textOf = (message: ToolResultMessage): Option.Option<string> =>
  Arr.findFirst(message.content, (part): part is TextContent => part.type === "text").pipe(
    Option.map((part) => part.text),
  );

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
  registry.install(defineExtension({ name: "test", tools: [Echo] }));

  return registry;
};

describe("Agent.define", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("shares one conversation between every PiDurable call for one definition", () =>
      Effect.gen(function* () {
        const first = yield* PiDurable(Assistant);
        const second = yield* PiDurable(Assistant);

        expect(second.conversationId).toBe(first.conversationId);
      }),
    );

    it.effect("provides the acquired agent as AgentRuntime for the layer's lifetime", () =>
      Effect.gen(function* () {
        const first = yield* AgentRuntime;
        const second = yield* AgentRuntime;

        expect(second.conversationId).toBe(first.conversationId);
      }).pipe(Effect.provide(Agent.layer(Assistant))),
    );

    it.effect("starts the root conversation with the definition's agent change", () =>
      Effect.gen(function* () {
        const Configured = Agent.define("Configured", {
          models: Agent.script([fauxAssistantMessage([fauxText("configured")])]),
          agent: { model: { provider: "faux", modelId: "faux-1" } },
        });

        const agent = yield* PiDurable(Configured);
        const conversation = yield* agent.conversation(agent.conversationId);
        const resolved = yield* Effect.promise(() => conversation.agent(BACKGROUND_CONTEXT));

        expect(resolved.model).toStrictEqual({ provider: "faux", modelId: "faux-1" });
      }),
    );

    it.effect("starts created and forked conversations with the definition's agent change", () =>
      Effect.gen(function* () {
        const Configured = Agent.define("ConfiguredChildren", {
          models: Agent.script([]),
          agent: { model: { provider: "faux", modelId: "faux-1" } },
        });

        const agent = yield* PiDurable(Configured);
        const created = yield* agent.createConversation;
        const createdAgent = yield* Effect.promise(() => created.agent(BACKGROUND_CONTEXT));

        expect(createdAgent.model).toStrictEqual({ provider: "faux", modelId: "faux-1" });

        yield* agent.submit({
          type: "write",
          entry: { kind: "app.note", data: { text: "fork me" } },
        });

        const page = yield* agent.entriesPage(agent.conversationId, {}, 10);
        const entry = page.items[0];

        if (entry === undefined) throw new Error("the submitted entry is missing");

        const forked = yield* agent.forkConversation(agent.conversationId, entry.id);
        const forkedAgent = yield* Effect.promise(() => forked.agent(BACKGROUND_CONTEXT));

        expect(forkedAgent.model).toStrictEqual({ provider: "faux", modelId: "faux-1" });
      }),
    );

    it.effect("keeps plain options working without a definition", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });

        yield* agent.submit({
          type: "write",
          entry: { kind: "app.note", data: { text: "plain" } },
        });

        const entries = yield* agent.entries();
        expect(entries[0]?.data).toStrictEqual({ text: "plain" });
      }),
    );

    it.effect("rejects a second, different definition on one host", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable(Assistant);
        const failure = yield* PiDurable(Reviewer).pipe(Effect.flip);

        expect(failure._tag).toBe("AgentHostConflict");
        expect(failure.message).toContain('the agent "Assistant"');
        expect(failure.message).toContain('the agent "Reviewer"');
        expect(failure.message).toContain("Fix:");
        expect(agent.conversationId).toBeTypeOf("number");
      }),
    );

    it.effect("rejects anonymous options after a named definition", () =>
      Effect.gen(function* () {
        yield* PiDurable(Assistant);
        const failure = yield* PiDurable({ models }).pipe(Effect.flip);

        expect(failure._tag).toBe("AgentHostConflict");
        expect(failure.message).toContain("anonymous options");
        expect(failure.message).toContain("Fix:");
      }),
    );

    it.effect("keeps the legacy first-wins behavior for anonymous callers", () =>
      Effect.gen(function* () {
        const first = yield* PiDurable({ models });
        const second = yield* PiDurable({ models });

        expect(second.conversationId).toBe(first.conversationId);
      }),
    );
  });

  it.effect("runs two definitions independently when each has its own host", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const supportHost = yield* Layer.build(MemoryHost());
        const reviewerHost = yield* Layer.build(MemoryHost());

        const support = yield* PiDurable(Assistant).pipe(Effect.provideContext(supportHost));
        const reviewer = yield* PiDurable(Reviewer).pipe(Effect.provideContext(reviewerHost));

        yield* support.submit({
          type: "write",
          entry: { kind: "app.note", data: { text: "support only" } },
        });

        const supportEntries = yield* support.entries();
        const reviewerEntries = yield* reviewer.entries();

        expect(supportEntries[0]?.data).toStrictEqual({ text: "support only" });
        expect(reviewerEntries).toStrictEqual([]);
      }),
    ),
  );
});

describe("Agent story", () => {
  it.effect("answers, calls a tool, and commits its result with a faux model", () =>
    Effect.gen(function* () {
      const faux = fauxProvider();
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("Echo", { text: "hi" }, { id: "call-1" })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage([fauxText("done")]),
      ]);

      const storyModels = createModels();
      storyModels.setProvider(faux.provider);

      const Story = Agent.define("Story", {
        models: storyModels,
        registry: echoRegistry(),
        conversationCreated: (tx, conversation) =>
          configure(tx, conversation.id, { model: { provider: "faux", modelId: "faux-1" } }),
      });

      const agent = yield* PiDurable(Story);
      const submission = yield* agent.submit({ type: "input", content: "echo hi" });
      const settled = yield* agent.wait(submission);

      expect(settled.status).toBe("done");
      expect(settled.type).toBe("input");

      const entries = yield* agent.entries(50);
      const result = Option.getOrThrow(toolResultOf(entries));

      expect(result.isError).toBe(false);
      expect(Option.getOrThrow(textOf(result))).toBe("echo:hi");
    }).pipe(Effect.provide(MemoryHost())),
  );

  it.effect("reports a typed failure with the fix when the conversation is missing", () =>
    Effect.gen(function* () {
      const agent = yield* PiDurable(Assistant);

      // SAFETY: a positive integer is a ConversationId; this one deliberately belongs to no host.
      const missing = 9_999 as ConversationId;

      const failure = yield* agent
        .submitTo(missing, { type: "input", content: "nowhere" })
        .pipe(Effect.flip);

      expect(failure._tag).toBe("AgentRequestError");
      expect(failure.message).toContain("Fix:");
    }).pipe(Effect.provide(MemoryHost())),
  );
});
