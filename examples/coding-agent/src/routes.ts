import { agentRoutes } from "@potion.run/pi-alchemy";

/**
 * The routes the conversation object serves. They carry no session prefix: the
 * object *is* the session, so the Worker names it and rewrites the public path
 * before forwarding. The object never parses a session id.
 */
export const AGENT_PATH = "/api/agent";
export const AGENT_LIVE_PATH = "/api/agent/live";
export const WORKSPACE_FILES_PATH = "/api/workspace/files";
export const WORKSPACE_FILE_PATH = "/api/workspace/file";
export const WORKSPACE_RESET_PATH = "/api/workspace/reset";

/**
 * The public URL shape: the collection sessions are created in, the page, the
 * Api, the live socket, and the app-owned workspace routes. `AgentApi.serve`
 * consumes it directly, so the Worker has no route table of its own.
 */
export const routes = agentRoutes({
  prefix: "/api/sessions",
  pagePrefix: "/sessions",
  apiPath: AGENT_PATH,
  livePath: AGENT_LIVE_PATH,
});

/** The browser route that opens one coding session. */
export const sessionPath = routes.page;

/** The published `AgentApi` route of one session. */
export const sessionAgentPath = routes.api;

/** The hibernating live-read socket of one session. */
export const sessionAgentLivePath = routes.live;

/** The workspace listing route of one session. */
export const sessionWorkspaceFilesPath = (sessionId: string, path = "."): string =>
  routes.app(sessionId, `${WORKSPACE_FILES_PATH}?path=${encodeURIComponent(path)}`);

/** The workspace file-preview route of one session. */
export const sessionWorkspaceFilePath = (sessionId: string, path: string): string =>
  routes.app(sessionId, `${WORKSPACE_FILE_PATH}?path=${encodeURIComponent(path)}`);

/** The workspace reset route of one session: a POST that kills its sandbox. */
export const sessionWorkspaceResetPath = (sessionId: string): string =>
  routes.app(sessionId, WORKSPACE_RESET_PATH);
