import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { CommandIds, next } from "@potion.run/pi-alchemy/AgentFoldkit";
import * as Schema from "effect/Schema";
import { Command, type Update } from "foldkit";
import { Coder, type CoderClient } from "../../api.ts";
import { failureMessage } from "../../domain/failure.ts";
import { Message } from "./message.ts";
import { Model } from "./model.ts";

// FLAGS

export const Flags = Schema.Struct({
  sessionId: Schema.String,
  commandSession: Schema.String,
});

export type Flags = typeof Flags.Type;

// INIT

export const init = (flags: Flags): Update.Return<Model, Message, CoderClient> => {
  const commandIds = CommandIds.make({ session: flags.commandSession, sent: 0 });
  const allocation = next(commandIds);

  return {
    model: Model.make({
      sessionId: flags.sessionId,
      commandIds: allocation.commandIds,
      status: "connecting",
      sidebar: "files",
      workspaceStatus: "idle",
      workspace: [],
      workspaceTruncated: false,
      fileStatus: "idle",
      settingsStatus: "loading",
      draft: "",
      submitting: false,
    }),
    commands: [
      Command.mapMessage(
        Coder.Agent.get({
          conversationId: ROOT_CONVERSATION_ID,
          requestId: allocation.commandId,
        }),
        (result) =>
          result._tag === "SucceededGetAgent"
            ? Message.ReceivedAgentInfo({ info: result.info })
            : Message.FailedAgentInfo({ reason: failureMessage(result.failure) }),
      ),
    ],
  };
};
