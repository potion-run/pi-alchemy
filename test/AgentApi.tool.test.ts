import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type TextContent,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { configure, type EntryRecord } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Registry } from "../src/Domain.ts";
import { Agent, AgentApi, agentRpcClientInProcess, MemoryHost, PiDurable } from "../src/index.ts";

const zombie = createModels();

const toolResultsOf = (entries: ReadonlyArray<EntryRecord>): ReadonlyArray<ToolResultMessage> =>
  Arr.filter(
    Arr.flatMap(entries, (entry) => entry.model ?? []),
    (message): message is ToolResultMessage => message.role === "toolResult",
  );

const textsOf = (message: ToolResultMessage): ReadonlyArray<string> =>
  Arr.map(
    Arr.filter(message.content, (part): part is TextContent => part.type === "text"),
    (part) => part.text,
  );

describe("Registry.fromRpcGroup over AgentApi", () => {
  it.effect("lets a supervisor call another agent through its published Api", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const faux = fauxProvider();
        const models = createModels();
        models.setProvider(faux.provider);

        const supervisorHost = yield* Layer.build(MemoryHost());
        const subAgentHost = yield* Layer.build(MemoryHost());

        const SubAgent = Agent.define("SubAgent", { models: zombie });
        const subAgent = yield* PiDurable(SubAgent).pipe(Effect.provideContext(subAgentHost));

        const bridge = Registry.fromRpcGroup({
          apiName: "Agent",
          group: AgentApi,
          client: agentRpcClientInProcess(subAgent),
          expose: ["Submit", "Submission.wait"],
        });

        faux.setResponses([
          fauxAssistantMessage(
            [
              fauxToolCall(
                "Agent_Submit",
                {
                  conversationId: subAgent.conversationId,
                  commandId: "supervisor-write",
                  draft: {
                    type: "write",
                    entry: { kind: "app.note", data: { text: "from the supervisor" } },
                  },
                },
                { id: "call-submit" },
              ),
            ],
            { stopReason: "toolUse" },
          ),
          fauxAssistantMessage([fauxText("done")]),
        ]);

        const Supervisor = Agent.define("Supervisor", {
          models,
          registry: bridge.registry,
          conversationCreated: (tx, conversation) =>
            configure(tx, conversation.id, { model: { provider: "faux", modelId: "faux-1" } }),
        });

        yield* Effect.gen(function* () {
          const supervisor = yield* PiDurable(Supervisor).pipe(
            Effect.provideContext(supervisorHost),
          );

          const submission = yield* supervisor.submit({
            type: "input",
            content: "write through the sub-agent",
          });

          const settled = yield* supervisor.wait(submission);

          expect(settled.status).toBe("done");

          const entries = yield* supervisor.entries(50);
          const results = toolResultsOf(entries);
          expect(results.length).toBe(1);
          expect(Arr.join(Arr.flatMap(results, textsOf), "\n")).toContain("submissionId");

          const subAgentEntries = yield* subAgent.entries();
          expect(subAgentEntries[0]?.kind).toBe("app.note");
          expect(subAgentEntries[0]?.data).toStrictEqual({ text: "from the supervisor" });
        }).pipe(Effect.provide(bridge.layer));
      }),
    ),
  );

  it.effect("rejects a stream RPC because a tool cannot hold a stream open", () =>
    Effect.gen(function* () {
      const agent = yield* PiDurable(Agent.define("StreamHost", { models: zombie }));

      expect(() =>
        Registry.fromRpcGroup({
          apiName: "Agent",
          group: AgentApi,
          client: agentRpcClientInProcess(agent),
          expose: ["Conversation.watch"],
        }),
      ).toThrow("stream RPC is not a tool");
    }).pipe(Effect.provide(MemoryHost()), Effect.scoped),
  );
});
