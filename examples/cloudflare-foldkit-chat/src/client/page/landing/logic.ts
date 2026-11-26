import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command } from "foldkit";
import type { Update } from "foldkit";
import type { Document, HtmlBuilder } from "foldkit/html";
import { defineMessageUnion } from "foldkit/message";
import * as Navigation from "foldkit/navigation";
import { MAX_USERNAME_CHARACTERS } from "../../../identity.ts";
import { saveUsername } from "../../identity.ts";

// FLAGS

export const Flags = Schema.Struct({ name: Schema.String });

export type Flags = typeof Flags.Type;

// MODEL

export const Model = Schema.Struct({
  name: Schema.String,
  creating: Schema.Boolean,
  error: Schema.Option(Schema.String),
  createdUrl: Schema.Option(Schema.String),
});

export type Model = typeof Model.Type;

// MESSAGE

export const Message = defineMessageUnion({
  UpdatedName: { value: Schema.String },
  Submitted: {},
  CreatedSession: { url: Schema.String },
  FailedCreate: { reason: Schema.String },
  Navigated: {},
});

export type Message = typeof Message.Type;

// COMMAND

export const CreateSession = Command.define("CreateSession", {
  args: { name: Schema.String },
  messages: [Message],
  execute: ({ name }) =>
    Effect.gen(function* () {
      saveUsername(name);

      const response = yield* Effect.tryPromise({
        try: () => fetch("/api/sessions", { method: "POST" }),
        catch: (error) => new Error(error instanceof Error ? error.message : "Network failure"),
      }).pipe(Effect.catch((error) => Effect.succeed(error)));

      if (response instanceof Error) {
        return Message.FailedCreate({ reason: response.message });
      }

      if (!response.ok) {
        return Message.FailedCreate({ reason: `Session creation failed (${response.status})` });
      }

      const result = yield* Effect.tryPromise({
        try: () => response.json() as Promise<{ readonly url?: unknown }>,
        catch: () => new Error("The server returned an invalid session response"),
      }).pipe(Effect.catch((error) => Effect.succeed(error)));

      if (result instanceof Error) return Message.FailedCreate({ reason: result.message });

      if (typeof result.url !== "string") {
        return Message.FailedCreate({ reason: "The server returned an invalid session URL" });
      }

      return Message.CreatedSession({ url: result.url });
    }),
});

export const Navigate = Command.define("Navigate", {
  args: { url: Schema.String },
  messages: [Message],
  execute: ({ url }) => Navigation.load(url).pipe(Effect.as(Message.Navigated())),
});

// UPDATE

export const update = (model: Model, message: Message): Update.Return<Model, Message> =>
  Message.match(message, {
    UpdatedName: ({ value }) => ({
      model: { ...model, name: value, error: Option.none() },
    }),
    Submitted: () => {
      const name = model.name.trim();

      if (name.length === 0) {
        return { model: { ...model, error: Option.some("Enter a display name") } };
      }

      return {
        model: { ...model, creating: true, error: Option.none() },
        commands: [CreateSession({ name })],
      };
    },
    CreatedSession: ({ url }) => ({
      model: { ...model, creating: false, createdUrl: Option.some(url) },
      commands: [Navigate({ url })],
    }),
    FailedCreate: ({ reason }) => ({
      model: { ...model, creating: false, error: Option.some(reason) },
    }),
    Navigated: () => ({ model }),
  });

// INIT

export const init = (flags: Flags): Update.Return<Model, Message> => ({
  model: Model.make({
    name: flags.name,
    creating: false,
    error: Option.none(),
    createdUrl: Option.none(),
  }),
});

// VIEW

export const view = (model: Model, h: HtmlBuilder<Message>): Document => ({
  title: "pi-durable",
  body: h.main(
    [],
    [
      h.header(
        [],
        [
          h.h1([], ["pi-durable"]),
          h.p([], ["A minimal chat interface for durable conversations and forks."]),
        ],
      ),
      h.section(
        [h.AriaLabelledBy("create-session-heading")],
        [
          h.h2([h.Id("create-session-heading")], ["Start a session"]),
          h.p([], ["Create an isolated durable session, send messages, and fork its transcript."]),
          h.form(
            [h.OnSubmit(Message.Submitted())],
            [
              h.p(
                [],
                [
                  h.label([h.Attribute("for", "username")], ["Display name"]),
                  " ",
                  h.input([
                    h.Id("username"),
                    h.Name("username"),
                    h.Value(model.name),
                    h.Maxlength(MAX_USERNAME_CHARACTERS),
                    h.Autocomplete("nickname"),
                    h.Attribute("required", ""),
                    h.OnInput((value) => Message.UpdatedName({ value })),
                  ]),
                ],
              ),
              h.button(
                [h.Type("submit"), h.Disabled(model.creating)],
                [model.creating ? "Creating session…" : "Create session"],
              ),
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
