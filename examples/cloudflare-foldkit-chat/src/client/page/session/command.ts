import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command } from "foldkit";
import { Presence } from "../../domain/presence.ts";
import { transcriptStoreFor } from "../../domain/transcript.ts";
import { Message } from "./message.ts";

export const LoadEarlier = Command.define("LoadEarlier", {
  args: {
    sessionId: Schema.String,
    username: Schema.String,
    conversationId: Schema.Int,
  },
  messages: [Message],
  execute: ({ sessionId, username, conversationId }) =>
    Effect.tryPromise({
      try: () => transcriptStoreFor(sessionId, username).loadEarlier(conversationId),
      catch: (error) =>
        new Error(error instanceof Error ? error.message : "Loading earlier messages failed"),
    }).pipe(
      Effect.match({
        onFailure: (error) => Message.TranscriptLoadFailed({ reason: error.message }),
        onSuccess: (transcript) => Message.LoadedTranscript({ conversationId, transcript }),
      }),
    ),
});

export const FillGap = Command.define("FillGap", {
  args: {
    sessionId: Schema.String,
    username: Schema.String,
    conversationId: Schema.Int,
    after: Schema.Int,
    upTo: Schema.Int,
  },
  messages: [Message],
  execute: ({ sessionId, username, conversationId, after, upTo }) =>
    Effect.tryPromise({
      try: () =>
        transcriptStoreFor(sessionId, username).fillGap(conversationId, {
          kind: "gap",
          after: after as never,
          upTo: upTo as never,
        }),
      catch: (error) =>
        new Error(error instanceof Error ? error.message : "Loading missing messages failed"),
    }).pipe(
      Effect.match({
        onFailure: (error) => Message.TranscriptLoadFailed({ reason: error.message }),
        onSuccess: (transcript) => Message.LoadedTranscript({ conversationId, transcript }),
      }),
    ),
});

export const NoteTyping = Command.define("NoteTyping", {
  args: { conversationId: Schema.Int },
  messages: [Message],
  execute: ({ conversationId }) =>
    Effect.gen(function* () {
      const presence = yield* Presence;

      yield* presence.noteTyping(conversationId);

      return Message.PresenceNoted();
    }),
});

export const StopTyping = Command.define("StopTyping", {
  messages: [Message],
  execute: Effect.gen(function* () {
    const presence = yield* Presence;

    yield* presence.stopTyping;

    return Message.PresenceNoted();
  }),
});

export const SyncConversationUrl = Command.define("SyncConversationUrl", {
  args: { conversationId: Schema.optionalKey(Schema.Int) },
  messages: [Message],
  execute: ({ conversationId }) =>
    Effect.sync(() => {
      const url = new URL(window.location.href);

      if (conversationId === undefined) url.searchParams.delete("conversation");
      else url.searchParams.set("conversation", String(conversationId));

      window.history.replaceState(null, "", url);
    }).pipe(Effect.as(Message.SyncedUrl())),
});
