import type { InboxState } from "@earendil-works/pi-durable";

/** A user input waiting in a conversation's inbox for the current turn to finish. */
export interface QueuedInput {
  readonly submissionId: number;
  readonly mode: "steer" | "followUp";
  readonly text: string;
}

/** Display text of queued user input content: a string or text/image parts. */
function userInputText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!isRecord(part)) return "";
      if (part.type === "text" && typeof part.text === "string") return part.text;
      if (part.type === "image") return "[Image]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** Queued user inputs of a conversation's `pi.inbox` document; passive writes are not user messages. */
export function queuedInputs(inbox: Readonly<InboxState> | undefined): QueuedInput[] {
  const items: QueuedInput[] = [];
  for (const item of inbox?.items ?? []) {
    if (item.mode === "write") continue;
    items.push({ submissionId: item.id, mode: item.mode, text: userInputText(item.content) });
  }
  return items;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
