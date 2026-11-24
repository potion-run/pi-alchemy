import { NodeServices } from "@effect/platform-node";
import { AgentApi, MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import { agentMcp } from "@potion.run/pi-alchemy/AgentMcp";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpServer from "effect/ai/McpServer";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { Assistant, expose } from "./agent.ts";

/**
 * The same one-shot calls as MCP tools over stdio. An MCP client launches this
 * process and speaks newline-delimited JSON-RPC on stdin/stdout.
 */
const program = Effect.gen(function* () {
  const agent = yield* PiDurable(Assistant);

  const server = agentMcp(AgentApi.clientInProcess(agent), {
    expose,
    name: "Agent",
  }).pipe(
    Layer.provide(
      McpServer.layerStdio({
        name: "pi-alchemy-agent",
        version: "0.0.0",
        instructions:
          "Use Agent_Submit with a write draft to add a note, then Agent_Entries_list to read the transcript.",
        protocols: [McpProtocol.v2025_11_25],
      }),
    ),
  );

  return yield* Layer.launch(server);
});

void Effect.runPromiseExit(
  program.pipe(Effect.provide(MemoryHost()), Effect.provide(NodeServices.layer)),
).then((exit) => {
  // A closed stdin ends the stdio server; that is a normal shutdown, not a failure.
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return;

  console.error(Cause.pretty(exit.cause));
  process.exitCode = 1;
});
