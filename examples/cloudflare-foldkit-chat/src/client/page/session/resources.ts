import type { ClientKey } from "@potion.run/pi-alchemy";
import { agentSocketUrl, agentWebSocketClient } from "@potion.run/pi-alchemy/AgentWebSocket";
import * as Layer from "effect/Layer";
import { sessionAgentLivePath, sessionPresencePath } from "../../../routes.ts";
import { ChatApi } from "../../api.ts";
import { Presence, presenceLayer } from "../../domain/presence.ts";

/**
 * The live half of the page: every AgentApi call and live read rides the
 * session's hibernating socket, so a dropped connection redials and the
 * conversation resumes instead of holding an HTTP response open. Presence is
 * the one ephemeral socket beside it.
 */
export const sessionResources = (
  sessionId: string,
  username: string,
): Layer.Layer<ClientKey<"ChatApi"> | Presence> =>
  Layer.mergeAll(
    Layer.effect(
      ChatApi.Client,
      agentWebSocketClient(sessionAgentLivePath(sessionId), {
        retryTransientErrors: true,
      }),
    ),
    presenceLayer(agentSocketUrl(sessionPresencePath(sessionId, username))),
  );
