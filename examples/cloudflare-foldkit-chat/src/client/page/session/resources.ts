import type { ClientKey } from "@potion.run/pi-alchemy";
import { agentWebSocketClient } from "@potion.run/pi-alchemy/AgentWebSocket";
import * as Layer from "effect/Layer";
import { sessionAgentLivePath, sessionPresencePath } from "../../../routes.ts";
import { ChatApi } from "../../api.ts";
import { Presence, presenceLayer } from "../../domain/presence.ts";

const socketUrl = (path: string): string => {
  const url = new URL(path, window.location.origin);

  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return url.href;
};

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
      agentWebSocketClient(socketUrl(sessionAgentLivePath(sessionId)), {
        retryTransientErrors: true,
      }),
    ),
    presenceLayer(socketUrl(sessionPresencePath(sessionId, username))),
  );
