import type { EntryRecord } from "@earendil-works/pi-durable";

/** The text of a committed assistant entry; `undefined` for any other entry. */
export const assistantText = (entry: EntryRecord | undefined): string | undefined => {
  const message = entry?.model?.[0];

  if (message === undefined || message.role !== "assistant") return undefined;

  return typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
};
