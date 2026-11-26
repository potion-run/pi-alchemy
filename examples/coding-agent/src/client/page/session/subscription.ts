import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { Subscription } from "foldkit";
import { Coder, type CoderClient } from "../../api.ts";
import { errorText } from "../../domain/failure.ts";
import { Message } from "./message.ts";
import type { Model } from "./model.ts";

export const subscriptions = Subscription.make<Model, Message, CoderClient>()(() => ({
  conversation: Coder.Conversation.watch<Model, Message>({
    conversationId: () => ROOT_CONVERSATION_ID,
    isEnabled: (model) => model.status !== "failed",
    onView: (view) => Message.ReceivedConversationView({ view }),
    onFailed: (reason) => Message.WatchFailed({ reason }),
    onFailure: (failure) => Message.WatchEnded({ reason: errorText(failure) }),
    onDefect: () =>
      Message.WatchEnded({
        reason: "The conversation watch failed unexpectedly. Fix: reload the session.",
      }),
  }),
}));
