import { NodeServices } from "@effect/platform-node";
import { AgentApi } from "@potion.run/pi-alchemy";
import { agentCli } from "@potion.run/pi-alchemy/AgentCli";
import * as Command from "effect/cli/Command";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { expose } from "./agent.ts";

/**
 * The agent's one-shot calls as subcommands. The CLI reads the URL from
 * `AGENT_URL`; `src/server.ts` serves that URL locally.
 */
const url = process.env.AGENT_URL ?? "http://localhost:8787/api/agent";

const cli = agentCli(
  AgentApi.clientHttp(url).pipe(Effect.provide(FetchHttpClient.layer)),
  {
    name: "agent",
    expose,
  },
);

Effect.runPromise(
  Command.run(cli, { version: "0.0.0" }).pipe(Effect.provide(NodeServices.layer)),
).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
