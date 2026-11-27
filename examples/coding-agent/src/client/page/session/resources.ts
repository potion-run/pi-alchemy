import { AgentApi, agentHybridClient, type ClientKey } from "@potion.run/pi-alchemy";
import { agentWebSocketClient } from "@potion.run/pi-alchemy/AgentWebSocket";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { sessionAgentLivePath, sessionAgentPath } from "../../../routes.ts";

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

      // The local dev server has no hibernating socket host, so the live reads
      // ride the same HTTP Api (its protocol keeps streams open). The deployed
      // Worker keeps the socket split.
      if (import.meta.env.VITE_LOCAL_AGENT === "1") return http;

      const live = yield* agentWebSocketClient(sessionAgentLivePath(sessionId), {
        retryTransientErrors: true,
      });

      return agentHybridClient(http, live);
    }),
  );
