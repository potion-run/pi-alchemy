import type { EntryRecord } from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import type { Document, HtmlBuilder } from "foldkit/html";
import { Message, type Model } from "./main.ts";

/** The text of an `app.note` entry, or its kind when a different entry lands. */
const noteText = (entry: EntryRecord): string => {
  const data = entry.data;

  if (
    typeof data === "object" &&
    data !== null &&
    "text" in data &&
    typeof data.text === "string"
  ) {
    return data.text;
  }

  return entry.kind;
};

export const view = (model: Model, h: HtmlBuilder<Message>): Document => {
  const item = h.keyed("li");

  const entries = Option.match(model.view, {
    onNone: () => [h.p([h.Class("empty")], ["Waiting for the first snapshot…"])],
    onSome: (conversation) =>
      conversation.entries.length === 0
        ? [h.p([h.Class("empty")], ["No notes yet. Write one below."])]
        : conversation.entries.map((entry) =>
            item(
              String(entry.id),
              [h.Class("entry")],
              [h.span([h.Class("kind")], [entry.kind]), h.p([], [noteText(entry)])],
            ),
          ),
  });

  return {
    title: "pi-alchemy Foldkit chat",
    body: h.main(
      [h.Class("shell")],
      [
        h.header(
          [h.Class("header")],
          [h.h1([], ["pi-alchemy Foldkit chat"]), h.p([h.Class("status")], [model.status])],
        ),
        h.section([h.Class("transcript")], [h.ul([h.Class("entries")], entries)]),
        h.form(
          [h.OnSubmit(Message.SubmittedDraft()), h.Class("composer")],
          [
            h.input([
              h.Value(model.draft),
              h.OnInput((value) => Message.UpdatedDraft({ value })),
              h.Placeholder("Write a note…"),
              h.Class("input"),
            ]),
            h.button([h.Type("submit"), h.Class("send")], ["Send"]),
          ],
        ),
        Option.match(model.error, {
          onNone: () => null,
          onSome: (error) => h.p([h.Class("error")], [error]),
        }),
      ],
    ),
  };
};
