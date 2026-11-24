import type { ConversationView } from "@earendil-works/pi-durable";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { ConversationViewSchema } from "@potion.run/pi-alchemy";
import { CommandIds, next, type Failure } from "@potion.run/pi-alchemy/AgentFoldkit";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Subscription, type Update } from "foldkit";
import { defineMessageUnion } from "foldkit/message";
import { modifyFields } from "foldkit/struct";
import { Chat, type ChatClient } from "./api.ts";

// FLAGS

export const Flags = Schema.Struct({ session: Schema.String });

export type Flags = typeof Flags.Type;

// MODEL

export const Model = Schema.Struct({
  commandIds: CommandIds,
  conversationId: Schema.Int,
  draft: Schema.String,
  view: Schema.Option(ConversationViewSchema),
  status: Schema.Literals(["Connecting", "Live", "Failed"]),
  error: Schema.Option(Schema.String),
});

export type Model = typeof Model.Type;

// MESSAGE

export const Message = defineMessageUnion({
  UpdatedDraft: { value: Schema.String },
  SubmittedDraft: {},
  ReceivedAgent: { result: Chat.Message },
  ReceivedConversation: { view: ConversationViewSchema },
  RecoveredWatchFailure: { reason: Schema.String },
  FailedConversation: { reason: Schema.String },
});

export type Message = typeof Message.Type;

// UPDATE

const reasonOf = (failure: Failure): string =>
  Match.value(failure).pipe(
    Match.tag("Rejected", ({ rejection }) => rejection.message),
    Match.tag("Denied", () => "The host refused the call."),
    Match.tag("Unknown", () => "The write may have landed. Retry it with the same command id."),
    Match.exhaustive,
  );

export const update = (model: Model, message: Message) =>
  Message.match<Update.Return<Model, Message, ChatClient>>(message, {
    UpdatedDraft: ({ value }) => ({ model: modifyFields(model, { draft: () => value }) }),
    SubmittedDraft: () => {
      const text = model.draft.trim();

      if (text.length === 0) return { model };

      const allocation = next(model.commandIds);

      return {
        model: modifyFields(model, {
          commandIds: () => allocation.commandIds,
          draft: () => "",
          error: () => Option.none(),
        }),
        commands: [
          Command.mapMessage(
            Chat.Submit({
              conversationId: model.conversationId,
              draft: { type: "write", entry: { kind: "app.note", data: { text } } },
              commandId: allocation.commandId,
            }),
            (result) => Message.ReceivedAgent({ result }),
          ),
        ],
      };
    },
    ReceivedAgent: ({ result }) =>
      Match.value(result).pipe(
        Match.withReturnType<Update.Return<Model, Message, ChatClient>>(),
        Match.tag("SucceededSubmit", () => ({
          model: modifyFields(model, { status: () => "Live" as const }),
        })),
        Match.tag("FailedSubmit", ({ failure }) => ({
          model: modifyFields(model, { error: () => Option.some(reasonOf(failure)) }),
        })),
        Match.orElse(() => ({ model })),
      ),
    ReceivedConversation: ({ view }) => ({
      model: modifyFields(model, {
        view: () => Option.some(view),
        status: () => "Live" as const,
        error: () => Option.none(),
      }),
    }),
    RecoveredWatchFailure: ({ reason }) => ({
      model: modifyFields(model, { error: () => Option.some(reason) }),
    }),
    FailedConversation: ({ reason }) => ({
      model: modifyFields(model, {
        status: () => "Failed" as const,
        error: () => Option.some(reason),
      }),
    }),
  });

// INIT

export const init = (flags: Flags): Update.Return<Model, Message, ChatClient> => ({
  model: Model.make({
    commandIds: CommandIds.make({ session: flags.session, sent: 0 }),
    conversationId: ROOT_CONVERSATION_ID,
    draft: "",
    view: Option.none(),
    status: "Connecting",
    error: Option.none(),
  }),
});

// SUBSCRIPTION

export const subscriptions = Subscription.make<Model, Message, ChatClient>()(() => ({
  conversation: Chat.Conversation.watch<Model, Message>({
    conversationId: (model: Model) => model.conversationId,
    onView: (view: ConversationView) => Message.ReceivedConversation({ view }),
    onFailed: (reason) => Message.RecoveredWatchFailure({ reason }),
    onFailure: (error) => Message.FailedConversation({ reason: error._tag }),
    onDefect: () =>
      Message.FailedConversation({ reason: "The conversation watch failed unexpectedly." }),
  }),
}));
