/** The browser route that opens one coding session. */
export const sessionPath = (sessionId: string): string =>
  `/sessions/${encodeURIComponent(sessionId)}`;

/** The published `AgentApi` route of one session. */
export const sessionAgentPath = (sessionId: string): string =>
  `/api/sessions/${encodeURIComponent(sessionId)}/api/agent`;

/** The hibernating live-read socket of one session. */
export const sessionAgentLivePath = (sessionId: string): string =>
  `/api/sessions/${encodeURIComponent(sessionId)}/api/agent/live`;

/** The workspace listing route of one session. */
export const sessionWorkspaceFilesPath = (sessionId: string, path = "."): string =>
  `/api/sessions/${encodeURIComponent(sessionId)}/api/workspace/files?path=${encodeURIComponent(path)}`;

/** The workspace file-preview route of one session. */
export const sessionWorkspaceFilePath = (sessionId: string, path: string): string =>
  `/api/sessions/${encodeURIComponent(sessionId)}/api/workspace/file?path=${encodeURIComponent(path)}`;

/**
 * The routes the `Session` object serves. They carry no session prefix: the
 * object *is* the session, so the Worker names it and rewrites the public path
 * before forwarding. The object never parses a session id.
 */
export const AGENT_PATH = "/api/agent";
export const AGENT_LIVE_PATH = "/api/agent/live";
export const WORKSPACE_FILES_PATH = "/api/workspace/files";
export const WORKSPACE_FILE_PATH = "/api/workspace/file";

export const SESSION_ROUTE = /^\/sessions\/([^/]+)\/?$/;

const SESSION_API_ROUTE = /^\/api\/sessions\/([^/]+)((?:\/[^/]*)+)$/;

const OBJECT_PATHS: Readonly<Record<string, string>> = {
  [AGENT_PATH]: AGENT_PATH,
  [AGENT_LIVE_PATH]: AGENT_LIVE_PATH,
  [WORKSPACE_FILES_PATH]: WORKSPACE_FILES_PATH,
  [WORKSPACE_FILE_PATH]: WORKSPACE_FILE_PATH,
};

/** One public session request: the session it names and the route its object serves. */
export interface SessionRoute {
  readonly sessionId: string;
  readonly path: string;
}

/**
 * The session and object-local path a public AgentApi, live-read, or workspace
 * request belongs to, or `undefined` for another path. This is the one place
 * the public URL shape is translated, so the object stays prefix-free.
 */
export const sessionRouteOf = (pathname: string): SessionRoute | undefined => {
  const match = SESSION_API_ROUTE.exec(pathname);
  const sessionId = match?.[1];
  // The Api client appends a trailing slash; the object's routes do not.
  const rest = match?.[2]?.replace(/\/$/, "");

  if (sessionId === undefined || rest === undefined) return undefined;

  const path = OBJECT_PATHS[rest];

  return path === undefined ? undefined : { sessionId, path };
};
