import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { Agent, AgentApi, MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import { agentCli } from "@potion.run/pi-alchemy/AgentCli";
import { agentMcp } from "@potion.run/pi-alchemy/AgentMcp";
import * as Effect from "effect/Effect";

const Assistant = Agent.define("Assistant", {
  models: Agent.script([fauxAssistantMessage([fauxText("ok")])]),
});

export const surfaces = Effect.gen(function* () {
  const agent = yield* PiDurable(Assistant);
  const token = "token";

  // #region surfaces
  const cli = agentCli(AgentApi.clientHttp("https://app.example/api/agent"), {
    expose: ["Submit", "Submission.wait", "Entries.list", "Conversations.list"],
    headers: { authorization: `Bearer ${token}` },
  });

  const mcp = agentMcp(AgentApi.clientInProcess(agent), {
    expose: ["Submit", "Submission.status", "Entries.list"],
  });
  // #endregion surfaces

  return { cli, mcp };
}).pipe(Effect.provide(MemoryHost()));
