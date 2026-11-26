import { AgentApi, agentHybridClient, type ClientKey } from "@potion.run/pi-alchemy";
import { agentWebSocketClient } from "@potion.run/pi-alchemy/AgentWebSocket";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { sessionAgentLivePath, sessionAgentPath } from "../../../routes.ts";

const socketUrl = (path: string): string => {
  const url = new URL(path, window.location.origin);

  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return url.href;
};

/**
 * The two halves of the page: one-shot calls (`Submit`, `Entries.list`) take
 * HTTP so the Worker's Api and its middleware run, and live reads ride the
 * session's hibernating socket. Workspace files are plain HTTP reads, because
 * they are host state, not conversation state.
 */
export const sessionResources = (sessionId: string): Layer.Layer<ClientKey<"AgentApi">> =>
  Layer.effect(
    AgentApi.Client,
    Effect.gen(function* () {
      const http = yield* AgentApi.clientHttp(sessionAgentPath(sessionId)).pipe(
        Effect.provide(FetchHttpClient.layer),
      );
      const live = yield* agentWebSocketClient(socketUrl(sessionAgentLivePath(sessionId)), {
        retryTransientErrors: true,
      });

      return agentHybridClient(http, live);
    }),
  );
