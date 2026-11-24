/* oxlint-disable effecttsgo/unstable-api-usage -- this suite drives the MCP surfaces the module publishes; effect is pinned exactly. */
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpTest from "effect/ai/McpTest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AgentApi, AgentApiDescriptions } from "../src/AgentApi.ts";
import { agentMcp } from "../src/AgentMcp.ts";
import { AgentApiConfigError } from "../src/Errors.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable } from "../src/PiDurable.ts";

const models = createModels();

const toolsOf = (client: McpTest.Client) =>
  Effect.gen(function* () {
    const listed = yield* client.listTools();

    return listed.tools;
  });

const textOf = (result: { readonly content: ReadonlyArray<{ readonly type: string }> }): string =>
  Arr.join(
    Arr.map(
      Arr.filter(result.content, (content) => content.type === "text"),
      (content) => ("text" in content ? String(content.text) : ""),
    ),
    "\n",
  );

describe("agentMcp", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("publishes exactly the exposed one-shot calls with agent descriptions", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const client = yield* McpTest.makeClient(
            agentMcp(AgentApi.clientInProcess(agent), { expose: ["Submit", "Entries.list"] }),
            { protocols: [McpProtocol.v2025_11_25] },
          );

          const tools = yield* toolsOf(client);

          expect(Arr.map(tools, (tool) => tool.name).sort()).toStrictEqual([
            "Agent_Entries_list",
            "Agent_Submit",
          ]);

          const submit = Arr.findFirst(tools, (tool) => tool.name === "Agent_Submit");

          expect(Option.isSome(submit) ? submit.value.description : undefined).toBe(
            AgentApiDescriptions.Submit,
          );
        }),
      ),
    );

    it.effect("commits a write through a tool call", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const client = yield* McpTest.makeClient(
            agentMcp(AgentApi.clientInProcess(agent), { expose: ["Submit"] }),
            {
              protocols: [McpProtocol.v2025_11_25],
            },
          );

          const result = yield* client.callTool({
            name: "Agent_Submit",
            arguments: {
              conversationId: agent.conversationId,
              commandId: "mcp-write-1",
              draft: {
                type: "write",
                entry: { kind: "app.note", data: { text: "through mcp" } },
              },
            },
          });

          expect(result.isError).toBe(false);

          const entries = yield* agent.entries();

          expect(entries[0]?.kind).toBe("app.note");
          expect(entries[0]?.data).toStrictEqual({ text: "through mcp" });
        }),
      ),
    );

    it.effect("returns an AgentApiError as an encoded tool error", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const client = yield* McpTest.makeClient(
            agentMcp(AgentApi.clientInProcess(agent), { expose: ["Entries.list"] }),
            {
              protocols: [McpProtocol.v2025_11_25],
            },
          );

          const result = yield* client.callTool({
            name: "Agent_Entries_list",
            arguments: { conversationId: 999_999 },
          });

          expect(result.isError).toBe(true);
          expect(textOf(result)).toContain("Fix:");
        }),
      ),
    );
  });

  it.effect("rejects a stream tag at construction and names the one-shot calls", () =>
    Effect.gen(function* () {
      const agent = yield* PiDurable({ models });

      expect(() =>
        agentMcp(AgentApi.clientInProcess(agent), { expose: ["Activity.watch"] }),
      ).toThrow(AgentApiConfigError);

      expect(() =>
        agentMcp(AgentApi.clientInProcess(agent), { expose: ["Activity.watch"] }),
      ).toThrow(/"Submit".*"Entries.list"/);
    }).pipe(Effect.provide(MemoryHost())),
  );
});
