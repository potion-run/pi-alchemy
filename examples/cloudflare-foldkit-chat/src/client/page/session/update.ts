import type { ConversationRecord, TaskGraph, TranscriptView } from "@earendil-works/pi-durable";
import type { AgentFailure } from "@potion.run/pi-alchemy";
import { next } from "@potion.run/pi-alchemy/AgentFoldkit";
import { Command, type Update } from "foldkit";
import { attributedPrompt } from "../../../identity.ts";
import { type ChatClient, Chat } from "../../api.ts";
import { type ConversationSnapshot, conversationSnapshot } from "../../domain/conversation.ts";
import { failureMessage } from "../../domain/failure.ts";
import { Presence } from "../../domain/presence.ts";
import { type TranscriptGap, transcriptStoreFor } from "../../domain/transcript.ts";
import { FillGap, LoadEarlier, NoteTyping, StopTyping, SyncConversationUrl } from "./command.ts";
import { Message } from "./message.ts";
import { chooseConversation, type Model } from "./model.ts";

type Return = Update.Return<Model, Message, ChatClient | Presence>;

const mergeSnapshot = (
  model: Model,
  conversationId: number,
  transcript: TranscriptView,
): ConversationSnapshot => conversationSnapshot(conversationId, transcript, model.typing);

const chatResult = (
  command:
    | ReturnType<typeof Chat.Submit>
    | ReturnType<typeof Chat.CreateConversation>
    | ReturnType<typeof Chat.ForkConversation>,
) => Command.mapMessage(command, (result) => Message.ReceivedChat({ result }));

const reasonOf = (failure: AgentFailure): string => failureMessage(failure);

const select = (model: Model, conversationId: number): Return => {
  if (model.activeConversationId === conversationId) return { model };

  return {
    model: {
      ...model,
      activeConversationId: conversationId,
      snapshot: undefined,
      typing: [],
    },
    commands: [StopTyping(), SyncConversationUrl({ conversationId })],
  };
};

export const update = (model: Model, message: Message): Return =>
  Message.match<Return, Message>(message, {
    UpdatedDraft: ({ value }) => {
      const commands: Array<ReturnType<typeof NoteTyping> | ReturnType<typeof StopTyping>> = [];

      if (model.status === "connected" && model.activeConversationId !== undefined) {
        commands.push(
          value.length > 0
            ? NoteTyping({ conversationId: model.activeConversationId })
            : StopTyping(),
        );
      }

      return { model: { ...model, draft: value }, commands };
    },
    SubmittedDraft: () => {
      const content = model.draft.trim();
      const conversationId = model.activeConversationId;

      if (content.length === 0 || conversationId === undefined) return { model };

      const allocation = next(model.commandIds);

      return {
        model: {
          ...model,
          commandIds: allocation.commandIds,
          draft: "",
          submitting: true,
          error: undefined,
        },
        commands: [
          StopTyping(),
          chatResult(
            Chat.Submit({
              conversationId,
              draft: {
                type: "input",
                content: attributedPrompt(model.username, content),
                whenBusy: "followUp",
              },
              commandId: allocation.commandId,
            }),
          ),
        ],
      };
    },
    RequestedEarlier: () => {
      const conversationId = model.activeConversationId;

      if (conversationId === undefined) return { model };

      return {
        model,
        commands: [
          LoadEarlier({
            sessionId: model.sessionId,
            username: model.username,
            conversationId,
          }),
        ],
      };
    },
    RequestedGap: ({ after, upTo }) => {
      const conversationId = model.activeConversationId;

      if (conversationId === undefined) return { model };

      return {
        model,
        commands: [
          FillGap({
            sessionId: model.sessionId,
            username: model.username,
            conversationId,
            after,
            upTo,
          }),
        ],
      };
    },
    LoadedTranscript: ({ conversationId, transcript }) => {
      if (conversationId !== model.activeConversationId) return { model };

      return {
        model: {
          ...model,
          snapshot: mergeSnapshot(model, conversationId, transcript as TranscriptView),
          error: undefined,
        },
      };
    },
    TranscriptLoadFailed: ({ reason }) => ({
      model: { ...model, error: reason },
    }),
    ReceivedConversationView: ({ conversationId, view }) => {
      if (conversationId !== model.activeConversationId) return { model };

      const transcript = transcriptStoreFor(model.sessionId, model.username).merge(
        conversationId,
        view,
      );

      return {
        model: {
          ...model,
          status: "connected",
          snapshot: mergeSnapshot(model, conversationId, transcript),
        },
      };
    },
    ReceivedConversationsSnapshot: ({ conversations }) => {
      const activeConversationId = chooseConversation(
        conversations as readonly ConversationRecord[],
        model.activeConversationId,
      );
      const changed = activeConversationId !== model.activeConversationId;

      return {
        model: {
          ...model,
          status: "connected",
          conversations: conversations as readonly ConversationRecord[],
          activeConversationId,
          ...(changed ? { snapshot: undefined, typing: [] } : {}),
        },
        commands: changed ? [SyncConversationUrl({ conversationId: activeConversationId })] : [],
      };
    },
    ReceivedConversationChanged: ({ conversation }) => {
      const conversations: readonly ConversationRecord[] = [
        ...model.conversations.filter(({ id }) => id !== conversation.id),
        conversation as ConversationRecord,
      ].sort((left, right) => left.id - right.id);

      return { model: { ...model, conversations } };
    },
    ReceivedActivity: ({ activity }) => ({
      model: { ...model, activity: activity as TaskGraph },
    }),
    ConversationsFailed: ({ reason }) => ({
      model: { ...model, status: "failed", error: reason },
    }),
    ActivityFailed: ({ reason }) => ({ model: { ...model, error: reason } }),
    WatchFailed: ({ reason }) => ({ model: { ...model, error: reason } }),
    WatchEnded: ({ reason }) => ({
      model: { ...model, status: "failed", error: reason },
    }),
    SelectedConversation: ({ conversationId }) => select(model, conversationId),
    RequestedCreateConversation: () => {
      if (model.creating) return { model };

      const allocation = next(model.commandIds);

      return {
        model: { ...model, commandIds: allocation.commandIds, creating: true, error: undefined },
        commands: [chatResult(Chat.CreateConversation({ commandId: allocation.commandId }))],
      };
    },
    RequestedForkConversation: ({ entryId }) => {
      const conversationId = model.activeConversationId;

      if (conversationId === undefined || model.forking) return { model };

      const allocation = next(model.commandIds);

      return {
        model: { ...model, commandIds: allocation.commandIds, forking: true, error: undefined },
        commands: [
          chatResult(
            Chat.ForkConversation({
              conversationId,
              entryId,
              commandId: allocation.commandId,
            }),
          ),
        ],
      };
    },
    ToggledActivity: () => ({
      model: { ...model, activityOpen: !model.activityOpen },
    }),
    ReceivedPresence: ({ conversationId, usernames }) =>
      conversationId === model.activeConversationId
        ? { model: { ...model, typing: usernames } }
        : { model },
    ReceivedChat: ({ result }) =>
      Chat.Message.match<Return>(result, {
        SucceededSubmit: () => ({
          model: { ...model, status: "connected", submitting: false, error: undefined },
        }),
        FailedSubmit: ({ failure }) => ({
          model: {
            ...model,
            submitting: false,
            error: reasonOf(failure as AgentFailure),
          },
        }),
        SucceededCreateConversation: ({ conversationId }) => ({
          model: {
            ...model,
            status: "connected",
            creating: false,
            activeConversationId: conversationId,
            snapshot: undefined,
            typing: [],
            error: undefined,
          },
          commands: [SyncConversationUrl({ conversationId })],
        }),
        FailedCreateConversation: ({ failure }) => ({
          model: { ...model, creating: false, error: reasonOf(failure as AgentFailure) },
        }),
        SucceededForkConversation: ({ conversationId }) => ({
          model: {
            ...model,
            status: "connected",
            forking: false,
            activeConversationId: conversationId,
            snapshot: undefined,
            typing: [],
            error: undefined,
          },
          commands: [SyncConversationUrl({ conversationId })],
        }),
        FailedForkConversation: ({ failure }) => ({
          model: { ...model, forking: false, error: reasonOf(failure as AgentFailure) },
        }),
        SucceededGetAgent: () => ({ model }),
        FailedGetAgent: () => ({ model }),
        SucceededConfigureConversation: () => ({ model }),
        FailedConfigureConversation: () => ({ model }),
        SucceededListEntries: () => ({ model }),
        FailedListEntries: () => ({ model }),
        SucceededSubmissionStatus: () => ({ model }),
        FailedSubmissionStatus: () => ({ model }),
        SucceededSubmissionWait: () => ({ model }),
        FailedSubmissionWait: () => ({ model }),
        SucceededListConversations: () => ({ model }),
        FailedListConversations: () => ({ model }),
      }),
    SyncedUrl: () => ({ model }),
    PresenceNoted: () => ({ model }),
  });
