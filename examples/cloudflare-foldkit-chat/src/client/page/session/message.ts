import { ConversationViewSchema } from "@potion.run/pi-alchemy";
import * as Schema from "effect/Schema";
import { defineMessageUnion } from "foldkit/message";
import { ConversationSummary } from "./model.ts";

export const Message = defineMessageUnion({
  UpdatedDraft: { value: Schema.String },
  SubmittedDraft: {},
  RequestedEarlier: {},
  RequestedGap: { after: Schema.Int, upTo: Schema.Int },
  LoadedTranscript: { conversationId: Schema.Int, transcript: Schema.Unknown },
  TranscriptLoadFailed: { reason: Schema.String },
  ReceivedConversationView: {
    conversationId: Schema.Int,
    view: ConversationViewSchema,
  },
  ReceivedConversationsSnapshot: {
    conversations: Schema.Array(ConversationSummary),
  },
  ReceivedConversationChanged: { conversation: ConversationSummary },
  ReceivedActivity: { activity: Schema.Unknown },
  ConversationsFailed: { reason: Schema.String },
  ActivityFailed: { reason: Schema.String },
  WatchFailed: { reason: Schema.String },
  WatchEnded: { reason: Schema.String },
  SelectedConversation: { conversationId: Schema.Int },
  RequestedCreateConversation: {},
  RequestedForkConversation: { entryId: Schema.Int },
  ToggledActivity: {},
  ReceivedPresence: { conversationId: Schema.Int, usernames: Schema.Array(Schema.String) },
  SucceededSubmit: {},
  FailedSubmit: { reason: Schema.String },
  SucceededCreateConversation: { conversationId: Schema.Int },
  FailedCreateConversation: { reason: Schema.String },
  SucceededForkConversation: { conversationId: Schema.Int },
  FailedForkConversation: { reason: Schema.String },
  SyncedUrl: {},
  PresenceNoted: {},
});

export type Message = typeof Message.Type;
