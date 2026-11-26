import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Subscription } from "foldkit";
import { type ChatClient, Chat } from "../../api.ts";
import { errorText } from "../../domain/failure.ts";
import { Presence } from "../../domain/presence.ts";
import { Message } from "./message.ts";
import type { Model } from "./model.ts";

const PresenceDependencies = Schema.Struct({
  conversationId: Schema.optionalKey(Schema.Int),
  isEnabled: Schema.Boolean,
});

export const subscriptions = Subscription.make<Model, Message, ChatClient | Presence>()(() => ({
  conversations: Chat.Conversations.watch<Model, Message>({
    isEnabled: (model) => model.status !== "failed",
    onSnapshot: (conversations) =>
      Message.ReceivedConversationsSnapshot({
        conversations: [...conversations],
      }),
    onChanged: (conversation) => Message.ReceivedConversationChanged({ conversation }),
    onFailure: (failure) => Message.ConversationsFailed({ reason: errorText(failure) }),
    onDefect: () =>
      Message.ConversationsFailed({
        reason: "The conversation list read failed unexpectedly. Fix: reload the session.",
      }),
  }),
  activity: Chat.Activity.watch<Model, Message>({
    isEnabled: (model) => model.status !== "failed",
    onGraph: (activity) => Message.ReceivedActivity({ activity }),
    onFailure: (failure) => Message.ActivityFailed({ reason: errorText(failure) }),
    onDefect: () =>
      Message.ActivityFailed({
        reason: "The activity read failed unexpectedly. Fix: reload the session.",
      }),
  }),
  conversation: Chat.Conversation.watch<Model, Message>({
    conversationId: (model) => model.activeConversationId ?? ROOT_CONVERSATION_ID,
    isEnabled: (model) => model.status !== "failed" && model.activeConversationId !== undefined,
    onView: (view) =>
      Message.ReceivedConversationView({
        conversationId: view.conversation.id,
        view,
      }),
    onFailed: (reason) => Message.WatchFailed({ reason }),
    onFailure: (failure) =>
      Message.WatchEnded({
        reason: errorText(failure),
      }),
    onDefect: () =>
      Message.WatchEnded({
        reason: "The conversation watch failed unexpectedly. Fix: reload the session.",
      }),
  }),
  presence: {
    dependenciesSchema: PresenceDependencies,
    modelToDependencies: (model: Model) => ({
      conversationId: model.activeConversationId,
      isEnabled: model.status !== "failed" && model.activeConversationId !== undefined,
    }),
    dependenciesToStream: ({ conversationId, isEnabled }) =>
      isEnabled && conversationId !== undefined
        ? Stream.unwrap(
            Effect.gen(function* () {
              const presence = yield* Presence;

              return presence.messages.pipe(
                Stream.map((frame) =>
                  Message.ReceivedPresence({
                    conversationId: frame.conversationId,
                    usernames: frame.usernames,
                  }),
                ),
              );
            }),
          )
        : Stream.empty,
  },
}));
