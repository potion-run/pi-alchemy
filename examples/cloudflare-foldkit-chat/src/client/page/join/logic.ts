import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command } from "foldkit";
import type { Update } from "foldkit";
import type { Document, HtmlBuilder } from "foldkit/html";
import { defineMessageUnion } from "foldkit/message";
import * as Navigation from "foldkit/navigation";
import { MAX_USERNAME_CHARACTERS } from "../../../identity.ts";
import { sessionPath } from "../../../routes.ts";
import { saveUsername } from "../../identity.ts";

// FLAGS

export const Flags = Schema.Struct({ sessionId: Schema.String });

export type Flags = typeof Flags.Type;

// MODEL

export const Model = Schema.Struct({
  sessionId: Schema.String,
  name: Schema.String,
  error: Schema.Option(Schema.String),
});

export type Model = typeof Model.Type;

// MESSAGE

export const Message = defineMessageUnion({
  UpdatedName: { value: Schema.String },
  Submitted: {},
  Joined: {},
  FailedJoin: { reason: Schema.String },
  Navigated: {},
});

export type Message = typeof Message.Type;

// COMMAND

export const Join = Command.define("Join", {
  args: { name: Schema.String },
  messages: [Message],
  execute: ({ name }) =>
    Effect.try({
      try: () => saveUsername(name),
      catch: (error) =>
        new Error(error instanceof Error ? error.message : "Unable to join session"),
    }).pipe(
      Effect.match({
        onFailure: (error) => Message.FailedJoin({ reason: error.message }),
        onSuccess: () => Message.Joined(),
      }),
    ),
});

export const Navigate = Command.define("Navigate", {
  args: { url: Schema.String },
  messages: [Message],
  execute: ({ url }) => Navigation.load(url).pipe(Effect.as(Message.Navigated())),
});

// UPDATE

export const update = (model: Model, message: Message): Update.Return<Model, Message> =>
  Message.match(message, {
    UpdatedName: ({ value }) => ({ model: { ...model, name: value, error: Option.none() } }),
    Submitted: () => {
      const name = model.name.trim();

      if (name.length === 0) {
        return { model: { ...model, error: Option.some("Enter a display name") } };
      }

      return { model, commands: [Join({ name })] };
    },
    Joined: () => ({ model, commands: [Navigate({ url: sessionPath(model.sessionId) })] }),
    FailedJoin: ({ reason }) => ({ model: { ...model, error: Option.some(reason) } }),
    Navigated: () => ({ model }),
  });

// INIT

export const init = (flags: Flags): Update.Return<Model, Message> => ({
  model: Model.make({ sessionId: flags.sessionId, name: "", error: Option.none() }),
});

// VIEW

export const view = (model: Model, h: HtmlBuilder<Message>): Document => ({
  title: "Join session · pi-durable",
  body: h.main(
    [],
    [
      h.header(
        [],
        [h.h1([], ["pi-durable"]), h.p([], ["You have been invited to a shared session."])],
      ),
      h.section(
        [h.AriaLabelledBy("join-session-heading")],
        [
          h.h2([h.Id("join-session-heading")], ["Join session"]),
          h.form(
            [h.OnSubmit(Message.Submitted())],
            [
              h.p(
                [],
                [
                  h.label([h.Attribute("for", "join-username")], ["Display name"]),
                  " ",
                  h.input([
                    h.Id("join-username"),
                    h.Name("username"),
                    h.Value(model.name),
                    h.Maxlength(MAX_USERNAME_CHARACTERS),
                    h.Autocomplete("nickname"),
                    h.Attribute("autofocus", ""),
                    h.Attribute("required", ""),
                    h.OnInput((value) => Message.UpdatedName({ value })),
                  ]),
                ],
              ),
              h.button([h.Type("submit")], ["Join"]),
            ],
          ),
          Option.match(model.error, {
            onNone: () => h.empty,
            onSome: (error) => h.p([h.Role("alert")], [error]),
          }),
        ],
      ),
    ],
  ),
});
