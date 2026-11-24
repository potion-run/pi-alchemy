import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Agent, AgentApi, type AgentHandle } from "@potion.run/pi-alchemy";
import { Registry } from "@potion.run/pi-alchemy/Domain";
import * as Effect from "effect/Effect";

/** The worker agent. It only accepts a write through its published Api here. */
export const NoteWriter = Agent.define("NoteWriter", {
  models: Agent.script([]),
  agent: { model: { provider: "faux", modelId: "faux-1" } },
});

export const note = "The supervisor wrote this through the worker's AgentApi.";

/**
 * The worker's `Submit` and `Submission.wait` as the supervisor's tools. The
 * client is the same flat `AgentApi` client a network bridge uses, without the
 * HTTP round trip.
 */
export const writerBridge = (writer: AgentHandle) =>
  Registry.fromRpcGroup({
    apiName: "Agent",
    group: AgentApi.group,
    client: AgentApi.clientInProcess(writer),
    expose: ["Submit", "Submission.wait"],
  });

type WriterBridge = ReturnType<typeof writerBridge>;

/** The supervisor's model: call `Agent_Submit` once, then answer. */
export const supervisorModels = (writerConversationId: number, answer: string) =>
  Agent.script([
    fauxAssistantMessage(
      [
        fauxToolCall(
          "Agent_Submit",
          {
            conversationId: writerConversationId,
            commandId: "supervisor-write",
            draft: {
              type: "write",
              entry: { kind: "app.note", data: { text: note } },
            },
          },
          { id: "call-submit" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage([fauxText(answer)]),
  ]);

export const supervisor = (
  models: ReturnType<typeof supervisorModels>,
  registry: WriterBridge["registry"],
) =>
  Agent.define("Supervisor", {
    models,
    registry,
    agent: { model: { provider: "faux", modelId: "faux-1" } },
  });
