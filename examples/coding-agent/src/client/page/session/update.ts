import { ROOT_CONVERSATION_ID, type TranscriptView } from "@earendil-works/pi-durable";
import { next } from "@potion.run/pi-alchemy/AgentFoldkit";
import { Command, type Update } from "foldkit";
import { thinkingLevelOf, type ThinkingLevel } from "../../../models.ts";
import { Coder, type CoderClient } from "../../api.ts";
import { conversationSnapshot, workspaceSignatureOf } from "../../domain/conversation.ts";
import { failureMessage } from "../../domain/failure.ts";
import { transcriptStoreFor } from "../../domain/transcript.ts";
import { LoadEarlier, LoadFile, LoadWorkspace, ResetWorkspace } from "./command.ts";
import { Message } from "./message.ts";
import type { Model } from "./model.ts";

type Return = Update.Return<Model, Message, CoderClient>;

const root = ROOT_CONVERSATION_ID;

type SettingsChange = {
  readonly model?: { readonly provider: string; readonly modelId: string };
  readonly thinkingLevel?: ThinkingLevel;
};

/** One configure call: the page's command id, then the settings the Api confirms. */
const configureSettings = (model: Model, change: SettingsChange): Return => {
  const allocation = next(model.commandIds);

  return {
    model: {
      ...model,
      commandIds: allocation.commandIds,
      settingsStatus: "loading",
      settingsError: undefined,
    },
    commands: [
      Command.mapMessage(
        Coder.Conversation.configure({
          conversationId: root,
          requestId: allocation.commandId,
          ...change,
        }),
        (result) =>
          result._tag === "SucceededConfigureConversation"
            ? Message.ReceivedAgentInfo({ info: result.info })
            : Message.FailedAgentInfo({ reason: failureMessage(result.failure) }),
      ),
    ],
  };
};

/** Keep a selected file only while it is still in the tree. */
const keepSelection = (model: Model, paths: ReadonlySet<string>): Partial<Model> => {
  if (model.selectedPath === undefined || paths.has(model.selectedPath)) return {};

  return { selectedPath: undefined, file: undefined, fileStatus: "idle", fileError: undefined };
};

export const update = (model: Model, message: Message): Return =>
  Message.match<Return, Message>(message, {
    UpdatedDraft: ({ value }) => ({ model: { ...model, draft: value } }),
    SubmittedDraft: () => {
      const content = model.draft.trim();

      if (content.length === 0 || model.submitting) return { model };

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
          Command.mapMessage(
            Coder.Submit({
              conversationId: root,
              draft: { type: "input", content, whenBusy: "followUp" },
              commandId: allocation.commandId,
            }),
            (result) =>
              result._tag === "SucceededSubmit"
                ? Message.SucceededSubmit()
                : Message.FailedSubmit({
                    reason: failureMessage(result.failure, allocation.commandId),
                  }),
          ),
        ],
      };
    },
    ReceivedConversationView: ({ view }) => {
      const snapshot = conversationSnapshot(
        root,
        transcriptStoreFor(model.sessionId).merge(root, view),
      );
      const signature = workspaceSignatureOf(snapshot);
      const changed = signature !== model.workspaceSignature;
      const loadWorkspace = changed && model.workspaceStatus !== "loading";

      return {
        model: {
          ...model,
          status: "connected",
          snapshot,
          workspaceSignature: signature,
          ...(loadWorkspace ? { workspaceStatus: "loading" as const } : {}),
        },
        commands: loadWorkspace ? [LoadWorkspace({ sessionId: model.sessionId })] : [],
      };
    },
    RequestedEarlier: () => ({
      model,
      commands: [LoadEarlier({ sessionId: model.sessionId })],
    }),
    LoadedEarlier: ({ transcript }) => ({
      model: {
        ...model,
        // History does not change the workspace, so the signature stays put and
        // the Files panel is not refetched.
        snapshot: conversationSnapshot(root, transcript as TranscriptView),
      },
    }),
    FailedEarlier: ({ reason }) => ({ model: { ...model, error: reason } }),
    WatchFailed: ({ reason }) => ({ model: { ...model, error: reason } }),
    WatchEnded: ({ reason }) => ({
      model: { ...model, status: "failed", error: reason },
    }),
    SucceededSubmit: () => ({
      model: { ...model, status: "connected", submitting: false, error: undefined },
    }),
    FailedSubmit: ({ reason }) => ({ model: { ...model, submitting: false, error: reason } }),
    RequestedWorkspace: () => ({
      model: { ...model, workspaceStatus: "loading", workspaceError: undefined },
      commands: [LoadWorkspace({ sessionId: model.sessionId })],
    }),
    ReceivedWorkspace: ({ listing }) => {
      const paths = new Set(listing.entries.map((entry) => entry.path));

      return {
        model: {
          ...model,
          workspaceStatus: "ready",
          workspace: listing.entries,
          workspaceTruncated: listing.truncated,
          workspaceError: undefined,
          ...keepSelection(model, paths),
        },
      };
    },
    FoundNoWorkspace: () => ({
      model: {
        ...model,
        workspaceStatus: "absent",
        workspace: [],
        workspaceTruncated: false,
        workspaceError: undefined,
        selectedPath: undefined,
        file: undefined,
        fileStatus: "idle",
        fileError: undefined,
      },
    }),
    FailedWorkspace: ({ reason }) => ({
      model: { ...model, workspaceStatus: "failed", workspaceError: reason, error: reason },
    }),
    RequestedReset: () => ({
      model: {
        ...model,
        workspaceStatus: "loading",
        workspaceError: undefined,
        selectedPath: undefined,
        fileStatus: "idle",
        file: undefined,
        fileError: undefined,
      },
      commands: [ResetWorkspace({ sessionId: model.sessionId })],
    }),
    ResetWorkspace: () => ({
      model: { ...model, workspaceError: undefined },
      commands: [LoadWorkspace({ sessionId: model.sessionId })],
    }),
    FailedReset: ({ reason }) => ({
      model: { ...model, workspaceStatus: "failed", workspaceError: reason },
    }),
    SelectedFile: ({ path }) => ({
      model: {
        ...model,
        selectedPath: path,
        fileStatus: "loading",
        file: undefined,
        fileError: undefined,
      },
      commands: [LoadFile({ sessionId: model.sessionId, path })],
    }),
    ClosedFile: () => ({
      model: {
        ...model,
        selectedPath: undefined,
        file: undefined,
        fileStatus: "idle",
        fileError: undefined,
      },
    }),
    ReceivedFile: ({ file }) => ({
      model: {
        ...model,
        fileStatus: "ready",
        file,
        selectedPath: file.path,
        fileError: undefined,
      },
    }),
    FailedFile: ({ reason }) => ({
      model: { ...model, fileStatus: "failed", fileError: reason },
    }),
    ChangedSidebar: ({ sidebar }) => ({ model: { ...model, sidebar } }),
    ReceivedAgentInfo: ({ info }) => ({
      model: { ...model, agentInfo: info, settingsStatus: "ready", settingsError: undefined },
    }),
    FailedAgentInfo: ({ reason }) => ({
      model: { ...model, settingsStatus: "failed", settingsError: reason },
    }),
    ChangedModel: ({ provider, modelId }) => {
      const current = model.agentInfo?.model;

      if (current?.provider === provider && current.modelId === modelId) return { model };

      return configureSettings(model, { model: { provider, modelId } });
    },
    ChangedThinkingLevel: ({ level }) => {
      const chosen = thinkingLevelOf(level);

      if (chosen === undefined || chosen === model.agentInfo?.thinkingLevel) return { model };

      return configureSettings(model, { thinkingLevel: chosen });
    },
  });
