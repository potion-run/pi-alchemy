import type { EntryRecord } from "@earendil-works/pi-durable";

/** The text of a committed entry's first model message, for terminal output. */
export const entryText = (entry: EntryRecord | undefined): string | undefined => {
  const message = entry?.model?.[0];

  if (message === undefined) return undefined;

  if (typeof message.content === "string") return message.content;

  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
};
