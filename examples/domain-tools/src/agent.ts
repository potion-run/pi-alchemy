import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Agent } from "@potion.run/pi-alchemy";
import { Registry } from "@potion.run/pi-alchemy/Domain";
import { AccountApi, AccountHandlers } from "./domain.ts";

/**
 * The domain as pi-durable tools, plus the layer that keeps its handlers
 * alive. Provide `accountBridge.layer` wherever the agent runs.
 */
export const accountBridge = Registry.fromToolkit({
  toolkit: AccountApi,
  layer: AccountHandlers,
  name: "account",
});

/**
 * The agent: a scripted model that calls `AccountSummary` once and then answers
 * from the tool result, and the conversation's default model.
 */
export const accountAssistant = (email: string, answer: string) =>
  Agent.define("AccountAssistant", {
    models: Agent.script([
      fauxAssistantMessage([fauxToolCall("AccountSummary", { email }, { id: "call-1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText(answer)]),
    ]),
    agent: { model: { provider: "faux", modelId: "faux-1" } },
    registry: accountBridge.registry,
  });
