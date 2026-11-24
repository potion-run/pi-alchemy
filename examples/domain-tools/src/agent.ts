import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { configure } from "@earendil-works/pi-durable";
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
 * The agent, with a scripted model that calls `AccountSummary` once and then
 * answers from the tool result.
 */
export const accountAssistant = (email: string, answer: string) => {
  const faux = fauxProvider();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("AccountSummary", { email }, { id: "call-1" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxText(answer)]),
  ]);

  const models = createModels();
  models.setProvider(faux.provider);

  return Agent.define("AccountAssistant", {
    models,
    registry: accountBridge.registry,
    conversationCreated: (tx, conversation) =>
      configure(tx, conversation.id, {
        model: { provider: "faux", modelId: "faux-1" },
      }),
  });
};
