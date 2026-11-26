import { CommandIds } from "@potion.run/pi-alchemy/AgentFoldkit";
import * as Schema from "effect/Schema";
import type { Update } from "foldkit";
import type { ChatClient } from "../../api.ts";
import type { Presence } from "../../domain/presence.ts";
import { Message } from "./message.ts";
import type { Model as ModelState } from "./model.ts";

// FLAGS

export const Flags = Schema.Struct({
  sessionId: Schema.String,
  username: Schema.String,
  commandSession: Schema.String,
  conversationId: Schema.optionalKey(Schema.Int),
});

export type Flags = typeof Flags.Type;

// INIT

export const init = (flags: Flags): Update.Return<ModelState, Message, ChatClient | Presence> => ({
  model: {
    sessionId: flags.sessionId,
    username: flags.username,
    commandIds: CommandIds.make({ session: flags.commandSession, sent: 0 }),
    status: "connecting",
    conversations: [],
    ...(flags.conversationId === undefined ? {} : { activeConversationId: flags.conversationId }),
    activityOpen: false,
    typing: [],
    draft: "",
    submitting: false,
    creating: false,
    forking: false,
  },
});
