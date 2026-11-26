import type { ConversationRecord, TaskGraph } from "@earendil-works/pi-durable";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { CommandIds } from "@potion.run/pi-alchemy/AgentFoldkit";
import * as Schema from "effect/Schema";
import type { ConversationSnapshot } from "../../domain/conversation.ts";

export const ConnectionStatus = Schema.Literals(["connecting", "connected", "failed"]);

export type ConnectionStatus = typeof ConnectionStatus.Type;

export const ConversationSummary = Schema.Struct({
  id: Schema.Int,
  parent: Schema.optionalKey(Schema.Struct({ conversationId: Schema.Int, at: Schema.Int })),
  owner: Schema.optionalKey(Schema.Struct({ conversationId: Schema.Int })),
});

export type ConversationSummary = typeof ConversationSummary.Type;

/** The page's editable state: what the user is doing, not the session's durable state. */
export interface Model {
  readonly sessionId: string;
  readonly username: string;
  readonly commandIds: CommandIds;
  readonly status: ConnectionStatus;
  readonly conversations: readonly ConversationRecord[];
  readonly activeConversationId?: number;
  readonly snapshot?: ConversationSnapshot;
  readonly activity?: TaskGraph;
  readonly activityOpen: boolean;
  readonly typing: readonly string[];
  readonly draft: string;
  readonly error?: string;
  readonly submitting: boolean;
  readonly creating: boolean;
  readonly forking: boolean;
}

const ModelSchema = Schema.Struct({
  sessionId: Schema.String,
  username: Schema.String,
  commandIds: Schema.Struct({ session: Schema.String, sent: Schema.Int }),
  status: ConnectionStatus,
  conversations: Schema.Array(ConversationSummary),
  activeConversationId: Schema.optionalKey(Schema.Int),
  snapshot: Schema.optionalKey(Schema.Unknown),
  activity: Schema.optionalKey(Schema.Unknown),
  activityOpen: Schema.Boolean,
  typing: Schema.Array(Schema.String),
  draft: Schema.String,
  error: Schema.optionalKey(Schema.String),
  submitting: Schema.Boolean,
  creating: Schema.Boolean,
  forking: Schema.Boolean,
});

export const Model = ModelSchema as unknown as Schema.Schema<Model>;

/** Keep a caller's desired conversation when it exists, otherwise fall back to the root, then the first. */
export const chooseConversation = (
  conversations: readonly ConversationRecord[],
  desired: number | undefined,
): number | undefined =>
  conversations.some(({ id }) => id === desired)
    ? desired
    : (conversations.find(({ id }) => id === ROOT_CONVERSATION_ID)?.id ?? conversations[0]?.id);
