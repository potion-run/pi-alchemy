import type { AgentInfo } from "@potion.run/pi-alchemy";
import type { CommandIds } from "@potion.run/pi-alchemy/AgentFoldkit";
import * as Schema from "effect/Schema";
import type { WorkspaceEntry, WorkspaceFile } from "../../../workspace-wire.ts";
import type { ConversationSnapshot } from "../../domain/conversation.ts";
import { WorkspaceStatus } from "../../domain/workspace.ts";

export const Sidebar = Schema.Literals(["files", "terminal"]);

export type Sidebar = typeof Sidebar.Type;

export const ConnectionStatus = Schema.Literals(["connecting", "connected", "failed"]);

export type ConnectionStatus = typeof ConnectionStatus.Type;

export const LoadStatus = Schema.Literals(["idle", "loading", "ready", "failed"]);

export type LoadStatus = typeof LoadStatus.Type;
/** The page's editable state: what the user is doing, not the session's durable state. */
export interface Model {
  readonly sessionId: string;
  readonly commandIds: CommandIds;
  readonly status: ConnectionStatus;
  readonly snapshot?: ConversationSnapshot;
  readonly workspaceSignature?: string;
  readonly sidebar: Sidebar;
  readonly workspaceStatus: WorkspaceStatus;
  readonly workspace: readonly WorkspaceEntry[];
  readonly workspaceTruncated: boolean;
  readonly workspaceError?: string;
  readonly selectedPath?: string;
  readonly fileStatus: LoadStatus;
  readonly file?: WorkspaceFile;
  readonly fileError?: string;
  /** The conversation's configured model and thinking level, as the Api reports them. */
  readonly agentInfo?: AgentInfo;
  readonly settingsStatus: LoadStatus;
  readonly settingsError?: string;
  readonly draft: string;
  readonly submitting: boolean;
  readonly error?: string;
}

const ModelSchema = Schema.Struct({
  sessionId: Schema.String,
  commandIds: Schema.Struct({ session: Schema.String, sent: Schema.Int }),
  status: ConnectionStatus,
  snapshot: Schema.optionalKey(Schema.Unknown),
  workspaceSignature: Schema.optionalKey(Schema.String),
  sidebar: Sidebar,
  workspaceStatus: WorkspaceStatus,
  workspace: Schema.Array(Schema.Unknown),
  workspaceTruncated: Schema.Boolean,
  workspaceError: Schema.optionalKey(Schema.String),
  selectedPath: Schema.optionalKey(Schema.String),
  fileStatus: LoadStatus,
  file: Schema.optionalKey(Schema.Unknown),
  fileError: Schema.optionalKey(Schema.String),
  agentInfo: Schema.optionalKey(Schema.Unknown),
  settingsStatus: LoadStatus,
  settingsError: Schema.optionalKey(Schema.String),
  draft: Schema.String,
  submitting: Schema.Boolean,
  error: Schema.optionalKey(Schema.String),
});

export const Model = ModelSchema as unknown as Schema.Schema<Model>;
