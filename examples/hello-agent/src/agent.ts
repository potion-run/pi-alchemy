import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { configure } from "@earendil-works/pi-durable";
import { Agent } from "@potion.run/pi-alchemy";

/**
 * The agent, with a scripted model so this example runs without an API key.
 *
 * Swap `fauxProvider()` for `openaiProvider()` and change the model ref below
 * to a model that provider ships; see the README.
 */
export const helloAssistant = (answer: string) => {
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage([fauxText(answer)])]);

  const models = createModels();
  models.setProvider(faux.provider);

  return Agent.define("Assistant", {
    models,
    // A new conversation starts on the model this example configured; the
    // definition itself never names a platform.
    conversationCreated: (tx, conversation) =>
      configure(tx, conversation.id, {
        model: { provider: "faux", modelId: "faux-1" },
      }),
  });
};
