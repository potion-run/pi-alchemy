import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { Agent, AgentApi, MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import { Registry } from "@potion.run/pi-alchemy/Domain";
import * as Effect from "effect/Effect";

const Assistant = Agent.define("Assistant", {
  models: Agent.script([fauxAssistantMessage([fauxText("ok")])]),
});

export const program = Effect.gen(function* () {
  const agent = yield* PiDurable(Assistant);

  // #region calls
  // #region in-process
  // No socket: the client writes straight into the Api's in-process server.
  const inProcess = yield* AgentApi.clientInProcess(agent);
  const page = yield* inProcess.conversation(1).entries();
  // #endregion in-process

  // #region bridge
  // One agent's published Api as another agent's tools.
  const subAgent = yield* PiDurable(Assistant);

  const bridge = Registry.fromRpcGroup({
    apiName: "Agent",
    group: AgentApi.group,
    client: AgentApi.clientInProcess(subAgent),
    expose: ["Submit", "Submission.status", "Entries.list"],
  });
  // #endregion bridge
  // #endregion calls

  return { page, bridge };
}).pipe(Effect.provide(MemoryHost()));
