/* oxlint-disable effecttsgo/unstable-api-usage -- this suite drives the MCP surfaces the module publishes; effect is pinned exactly. */
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpTest from "effect/ai/McpTest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import * as S from "effect/String";
import { AgentApi, AgentApiDescriptions, type AgentApiTag } from "../src/AgentApi.ts";
import { agentMcp } from "../src/AgentMcp.ts";
import { AgentApiConfigError } from "../src/Errors.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable } from "../src/PiDurable.ts";

const models = createModels();

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A) => boolean | Effect.Effect<boolean>,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 50, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

/** Every published call, the one-shot subset, and a mask of the tools a server keeps. */
// SAFETY: every key of `AgentApi.group.requests` is one of `AgentApiTag`; the map's key type erases the union.
const allTags = Arr.fromIterable(AgentApi.group.requests.keys()) as ReadonlyArray<AgentApiTag>;

const requests = Arr.fromIterable(AgentApi.group.requests.values());

const oneShotTags = Arr.map(
  Arr.filter(requests, (rpc) => !RpcSchema.isStreamSchema(rpc.successSchema)),
  (rpc) => rpc._tag,
);

const oneShots = new Set(oneShotTags);

const masks = Arbitrary.all(Arr.map(allTags, () => Arbitrary.schema(Schema.Boolean)));

/** The one-shot calls a server may expose, and a mask of the tools it keeps. */
const toolTags = Arr.filter(allTags, (tag) => oneShots.has(tag));

const toolMasks = Arbitrary.all(Arr.map(toolTags, () => Arbitrary.schema(Schema.Boolean)));

/** The tool-name rule every MCP provider accepts: ASCII letters, digits, `_`, and `-`. */
const sanitize = (name: string): string => S.replace(/[^A-Za-z0-9_-]/g, "_")(name);

/** The connect effect is only read at construction, never run by the refusal law. */
// SAFETY: `agentMcp` reads `expose` and builds tool definitions without evaluating `connect`.
const connect = AgentApi.clientHttp("http://test/api/agent") as never;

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

  property("refuses exactly the lists that name a stream", masks, (mask) => {
    const expose = Arr.filter(allTags, (_tag, index) => mask[index] === true);
    const refuses = Arr.some(expose, (tag) => !oneShots.has(tag));

    try {
      agentMcp(connect, { expose });

      return !refuses;
    } catch (error) {
      return refuses && Schema.is(AgentApiConfigError)(error);
    }
  });

  property("publishes one safe, distinct tool per exposed call", toolMasks, (mask) =>
    Effect.scoped(
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const expose = Arr.filter(toolTags, (_tag, index) => mask[index] === true);

        const client = yield* McpTest.makeClient(
          agentMcp(AgentApi.clientInProcess(agent), { expose }),
          { protocols: [McpProtocol.v2025_11_25] },
        );

        const tools = yield* toolsOf(client);
        const names = Arr.map(tools, (tool) => tool.name);

        return (
          names.length === expose.length &&
          new Set(names).size === names.length &&
          Arr.every(names, (name) => /^[A-Za-z0-9_-]+$/.test(name)) &&
          Arr.every(expose, (tag) => Arr.contains(names, sanitize(`Agent_${tag}`)))
        );
      }),
    ).pipe(Effect.provide(MemoryHost()), Effect.orDie),
  );

  const prefix = Arbitrary.array(
    Arbitrary.schema(Schema.Literals(["Agent", "my.agent", "A B", "x/y", "é", ""])),
    { maxLength: 3 },
  ).pipe(Arbitrary.map((parts) => Arr.join(parts, "")));

  property(
    "sanitizes a caller's prefix into the same safe tool names",
    Arbitrary.all({ mask: toolMasks, prefix }),
    ({ mask, prefix: chosen }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const expose = Arr.filter(toolTags, (_tag, index) => mask[index] === true);

          const client = yield* McpTest.makeClient(
            agentMcp(AgentApi.clientInProcess(agent), { expose, name: chosen }),
            { protocols: [McpProtocol.v2025_11_25] },
          );

          const tools = yield* toolsOf(client);
          const names = Arr.map(tools, (tool) => tool.name);
          const expected = Arr.map(expose, (tag) => sanitize(`${chosen}_${tag}`));

          return (
            names.length === expose.length &&
            new Set(names).size === names.length &&
            Arr.every(names, (name) => /^[A-Za-z0-9_-]+$/.test(name)) &&
            Arr.every(expected, (name) => Arr.contains(names, name))
          );
        }),
      ).pipe(Effect.provide(MemoryHost()), Effect.orDie),
  );
});
