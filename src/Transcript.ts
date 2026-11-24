// oxlint-disable enfect/prefer-option-over-null -- this mirrors pi-durable's transcript vocabulary, where `EntryRecord.model` is optional and the examples' helpers take and return `undefined`; wrapping that absence in `Option` would force every caller to unwrap an entry the Harness already models as absent.
import { ToolResultEntry, type EntryRecord } from "@earendil-works/pi-durable";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

const joinText = (
  parts: ReadonlyArray<{ readonly type: string; readonly text?: string }>,
): string =>
  Arr.join(
    Arr.flatMap(parts, (part) =>
      part.type === "text" && part.text !== undefined ? [part.text] : [],
    ),
    "",
  );

/**
 * The assistant text a committed entry contributes to the transcript.
 *
 * `undefined` for an entry that carries no assistant message, such as a user
 * write or a tool result, and for one whose message has no text parts.
 */
export const textOf = (entry: EntryRecord | undefined): string | undefined => {
  const message = entry?.model?.[0];

  if (message === undefined || message.role !== "assistant") return undefined;

  return Predicate.isString(message.content) ? message.content : joinText(message.content);
};

const toolResultMessageOf = (entry: EntryRecord | undefined) => {
  if (entry === undefined || entry.kind !== ToolResultEntry.kind) return undefined;

  const message = entry.model?.[0];

  return message?.role === "toolResult" ? message : undefined;
};

/**
 * The committed `pi.tool-result` entry for `toolName`, newest first because
 * the transcript is; `undefined` when the tool never ran.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the entries and the tool name are the whole lookup; a data-last form would make one of them the `this`, not a value.
export const toolResultOf = (
  entries: ReadonlyArray<EntryRecord>,
  toolName: string,
): EntryRecord | undefined =>
  Option.getOrUndefined(
    Arr.findFirst(entries, (entry) => toolResultMessageOf(entry)?.toolName === toolName),
  );

/**
 * The text a committed `pi.tool-result` entry carries, including any
 * diagnostics the Harness rendered into it.
 */
export const toolTextOf = (entry: EntryRecord | undefined): string | undefined => {
  const message = toolResultMessageOf(entry);

  return message === undefined ? undefined : joinText(message.content);
};
