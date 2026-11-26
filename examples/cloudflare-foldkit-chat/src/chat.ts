import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  configure,
  createRegistry,
  defineExtension,
  section,
  type HarnessOptions,
} from "@earendil-works/pi-durable";
import { DeliverScheduledInstruction } from "./schedule.ts";
import { conversationSearchExtension, searchHistoryTool } from "./search.ts";
import { getWeatherTool, scheduleTool } from "./tools.ts";

/**
 * pi-ai's OpenAI provider; its key is resolved when a request is made. Tests
 * point `OPENAI_BASE_URL` at the emulate.dev AI server, so the same
 * production provider talks to a deterministic local responder.
 */
export function chatModels(baseUrl?: string) {
  const models = createModels();
  const provider = openaiProvider();

  models.setProvider(
    baseUrl === undefined || baseUrl.length === 0 ? provider : { ...provider, baseUrl },
  );

  return models;
}

/**
 * Application-owned, platform-independent agent composition.
 *
 * The deployed Session passes models built from the secret alchemy
 * provisioned; tests pass their own provider.
 */
export function createChatHarnessOptions(
  models: HarnessOptions["models"] = chatModels(),
): HarnessOptions {
  const chatExtension = defineExtension({
    name: "chat",
    tasks: [DeliverScheduledInstruction],
    tools: [getWeatherTool, scheduleTool, searchHistoryTool],
    sections: [
      section(
        "preamble",
        () =>
          "You are a concise assistant. User messages may begin with a display name in brackets; treat it as speaker attribution.",
        { tag: false },
      ),
      section(
        "clock",
        // Minute precision: finer values would append a system-prompt delta on every request.
        () => `Current time: ${new Date().toISOString().slice(0, 16)}Z.`,
        { tag: false },
      ),
    ],
  });
  const registry = createRegistry();
  registry.install(chatExtension);
  registry.install(conversationSearchExtension);
  const defaultAgent = {
    model: { provider: "openai", modelId: "gpt-6-luna" },
    thinkingLevel: "off" as const,
    tools: [getWeatherTool, scheduleTool, searchHistoryTool],
  };

  return {
    models,
    registry,
    settings: { extensions: [chatExtension] },
    conversationCreated: (tx, conversation) =>
      conversation.owner === undefined && conversation.parent === undefined
        ? configure(tx, conversation.id, defaultAgent)
        : undefined,
  };
}
