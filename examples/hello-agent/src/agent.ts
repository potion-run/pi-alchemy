import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { Agent } from "@potion.run/pi-alchemy";

/**
 * The agent: a scripted model so this example runs without an API key, and the
 * conversation's default model, so no `conversationCreated` hook is needed.
 *
 * Swap `Agent.script(...)` for `createModels()` + `openaiProvider()` and the
 * model ref below for one that provider ships; see the README.
 */
export const helloAssistant = (answer: string) =>
  Agent.define("Assistant", {
    models: Agent.script([fauxAssistantMessage([fauxText(answer)])]),
    agent: { model: { provider: "faux", modelId: "faux-1" } },
  });
