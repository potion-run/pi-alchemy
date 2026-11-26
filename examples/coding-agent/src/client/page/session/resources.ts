import { AgentApi, type ClientKey } from "@potion.run/pi-alchemy";
import { agentWebSocketClient } from "@potion.run/pi-alchemy/AgentWebSocket";
import * as Layer from "effect/Layer";
import { sessionAgentLivePath } from "../../../routes.ts";

const socketUrl = (path: string): string => {
  const url = new URL(path, window.location.origin);

  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return url.href;
};

/**
 * The live half of the page: every AgentApi call and live read rides the
 * session's hibernating socket, so a dropped connection redials and the
 * conversation resumes instead of holding an HTTP response open. Workspace
 * files are plain HTTP reads, because they are host state, not conversation
 * state.
 */
export const sessionResources = (sessionId: string): Layer.Layer<ClientKey<"AgentApi">> =>
  Layer.effect(
    AgentApi.Client,
    agentWebSocketClient(socketUrl(sessionAgentLivePath(sessionId)), {
      retryTransientErrors: true,
    }),
  );
