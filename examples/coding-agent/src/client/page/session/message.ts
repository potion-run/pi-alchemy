import { ConversationViewSchema } from "@potion.run/pi-alchemy";
import * as Schema from "effect/Schema";
import { defineMessageUnion } from "foldkit/message";
import { WorkspaceFile, WorkspaceListing } from "../../../workspace-wire.ts";
import { Sidebar } from "./model.ts";

export const Message = defineMessageUnion({
  UpdatedDraft: { value: Schema.String },
  SubmittedDraft: {},
  ReceivedConversationView: { view: ConversationViewSchema },
  RequestedEarlier: {},
  LoadedEarlier: { transcript: Schema.Unknown },
  FailedEarlier: { reason: Schema.String },
  WatchFailed: { reason: Schema.String },
  WatchEnded: { reason: Schema.String },
  SucceededSubmit: {},
  FailedSubmit: { reason: Schema.String },
  RequestedWorkspace: {},
  RequestedReset: {},
  ReceivedWorkspace: { listing: WorkspaceListing },
  ResetWorkspace: {},
  FailedWorkspace: { reason: Schema.String },
  FailedReset: { reason: Schema.String },
  SelectedFile: { path: Schema.String },
  ClosedFile: {},
  ReceivedFile: { file: WorkspaceFile },
  FailedFile: { reason: Schema.String },
  ChangedSidebar: { sidebar: Sidebar },
});

export type Message = typeof Message.Type;
