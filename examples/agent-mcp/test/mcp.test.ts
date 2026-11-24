import { describe, expect, it } from "@effect/vitest";
import { MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import { AgentApi } from "@potion.run/pi-alchemy";
import { agentMcp } from "@potion.run/pi-alchemy/AgentMcp";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpTest from "effect/ai/McpTest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { Assistant, expose } from "../src/agent.ts";

describe("agent MCP", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("publishes the exposed one-shot calls and writes through a tool", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable(Assistant);
          const client = yield* McpTest.makeClient(
            agentMcp(AgentApi.clientInProcess(agent), { expose }),
            {
              protocols: [McpProtocol.v2025_11_25],
            },
          );

          const listed = yield* client.listTools();

          expect(Arr.map(listed.tools, (tool) => tool.name).sort()).toStrictEqual([
            "Agent_Conversations_list",
            "Agent_Entries_list",
            "Agent_Submission_wait",
            "Agent_Submit",
          ]);

          const submitted = yield* client.callTool({
            name: "Agent_Submit",
            arguments: {
              conversationId: agent.conversationId,
              commandId: "mcp-write-1",
              draft: {
                type: "write",
                entry: { kind: "app.note", data: { text: "through MCP" } },
              },
            },
          });

          expect(submitted.isError).toBe(false);

          const entries = yield* agent.entries();

          expect(entries[0]?.kind).toBe("app.note");
          expect(entries[0]?.data).toStrictEqual({ text: "through MCP" });
        }),
      ),
    );
  });
});
