import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, type Update } from "foldkit";
import type { Document, HtmlBuilder } from "foldkit/html";
import { defineMessageUnion } from "foldkit/message";
import * as Navigation from "foldkit/navigation";
import { routes } from "../../../routes.ts";

// MODEL

export const Model = Schema.Struct({
  creating: Schema.Boolean,
  error: Schema.Option(Schema.String),
  createdUrl: Schema.Option(Schema.String),
});

export type Model = typeof Model.Type;

// MESSAGE

export const Message = defineMessageUnion({
  Submitted: {},
  CreatedSession: { url: Schema.String },
  FailedCreate: { reason: Schema.String },
  Navigated: {},
});

export type Message = typeof Message.Type;

// COMMAND

export const CreateSession = Command.define("CreateSession", {
  messages: [Message],
  execute: Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () => fetch(routes.collectionPath, { method: "POST" }),
      catch: (error) => new Error(error instanceof Error ? error.message : "Network failure"),
    }).pipe(Effect.catch((error) => Effect.succeed(error)));

    if (response instanceof Error) return Message.FailedCreate({ reason: response.message });

    if (!response.ok) {
      return Message.FailedCreate({ reason: `Workspace creation failed (${response.status})` });
    }

    const body = yield* Effect.tryPromise({
      try: () => response.json() as Promise<{ readonly url?: unknown }>,
      catch: () => new Error("The server returned an invalid session response"),
    }).pipe(Effect.catch((error) => Effect.succeed(error)));

    if (body instanceof Error) return Message.FailedCreate({ reason: body.message });

    if (typeof body.url !== "string") {
      return Message.FailedCreate({ reason: "The server returned an invalid session URL" });
    }

    return Message.CreatedSession({ url: body.url });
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
    Submitted: () =>
      model.creating
        ? { model }
        : {
            model: { ...model, creating: true, error: Option.none() },
            commands: [CreateSession()],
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

export const init = (): Update.Return<Model, Message> => ({
  model: Model.make({
    creating: false,
    error: Option.none(),
    createdUrl: Option.none(),
  }),
});

// VIEW

export const view = (model: Model, h: HtmlBuilder<Message>): Document => ({
  title: "pi-durable · coding agent",
  body: h.main(
    [h.Class("landing")],
    [
      h.header(
        [h.Class("landing-header")],
        [
          h.p([h.Class("eyebrow")], ["pi-durable · alchemy · foldkit"]),
          h.h1([], ["A coding agent with a persistent workspace"]),
          h.p(
            [h.Class("lede")],
            [
              "Give the agent a task. It reads, writes, and runs commands in a Linux sandbox that belongs to the conversation — the files outlive the host.",
            ],
          ),
        ],
      ),
      h.section(
        [h.Class("landing-card"), h.AriaLabelledBy("start-heading")],
        [
          h.h2([h.Id("start-heading")], ["Start a workspace"]),
          h.p(
            [],
            [
              "Each session gets its own E2B sandbox, paused and resumed with the conversation. The client shows the transcript, the file tree, and the terminal as the agent works.",
            ],
          ),
          h.button(
            [h.Type("button"), h.Disabled(model.creating), h.OnClick(Message.Submitted())],
            [model.creating ? "Creating workspace…" : "Create workspace"],
          ),
          Option.match(model.error, {
            onNone: () => h.empty,
            onSome: (error) => h.p([h.Role("alert"), h.Class("error")], [error]),
          }),
        ],
      ),
    ],
  ),
});
