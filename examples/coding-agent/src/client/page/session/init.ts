import { CommandIds } from "@potion.run/pi-alchemy/AgentFoldkit";
import * as Schema from "effect/Schema";
import type { Update } from "foldkit";
import type { CoderClient } from "../../api.ts";
import { Message } from "./message.ts";
import { Model } from "./model.ts";

// FLAGS

export const Flags = Schema.Struct({
  sessionId: Schema.String,
  commandSession: Schema.String,
});

export type Flags = typeof Flags.Type;

// INIT

export const init = (flags: Flags): Update.Return<Model, Message, CoderClient> => ({
  model: Model.make({
    sessionId: flags.sessionId,
    commandIds: CommandIds.make({ session: flags.commandSession, sent: 0 }),
    status: "connecting",
    sidebar: "files",
    workspaceStatus: "idle",
    workspace: [],
    workspaceTruncated: false,
    fileStatus: "idle",
    draft: "",
    submitting: false,
  }),
});
