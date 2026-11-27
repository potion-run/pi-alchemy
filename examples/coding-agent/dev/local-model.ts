import { createModels, type Models as PiModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";

const textOf = (
  content: string | ReadonlyArray<{ readonly type: string; readonly text?: string }>,
) =>
  typeof content === "string"
    ? content
    : content
        .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
        .filter((part) => part.length > 0)
        .join("\n");

/**
 * A local model for the credential-free dev loop. Every prompt becomes a
 * `write` tool call that puts the prompt in `local-prompt.txt`, then a short
 * answer; the next prompt does the same again. It is a harness for the page and
 * the real tool pipeline, not a model: set `OPENAI_API_KEY` to use one.
 */
export const localModels = (): PiModels => {
  const faux = fauxProvider();
  const models = createModels();

  models.setProvider(faux.provider);

  const respond: FauxResponseFactory = (context) => {
    const last = context.messages.at(-1);

    // One response per model turn: a tool call for the prompt, then the answer
    // for the tool result. Requeue the factory so the next prompt answers too.
    faux.appendResponses([respond]);

    if (last?.role === "user") {
      return fauxAssistantMessage(
        [
          fauxToolCall("write", {
            path: "local-prompt.txt",
            content: textOf(last.content),
          }),
        ],
        { stopReason: "toolUse" },
      );
    }

    return fauxAssistantMessage(
      fauxText(
        "Local mode: your prompt is in `local-prompt.txt`. Set `OPENAI_API_KEY` and restart `pnpm dev:local` for a real model.",
      ),
    );
  };

  faux.setResponses([respond]);

  return models;
};
