/** The browser route that opens one session. */
export const sessionPath = (sessionId: string): string =>
  `/sessions/${encodeURIComponent(sessionId)}`;

/** The published `AgentApi` route of one session. */
export const sessionAgentPath = (sessionId: string): string =>
  `/api/sessions/${encodeURIComponent(sessionId)}/api/agent`;

/** The hibernating live-read socket of one session. */
export const sessionAgentLivePath = (sessionId: string): string =>
  `/api/sessions/${encodeURIComponent(sessionId)}/api/agent/live`;

/** The ephemeral presence socket of one session, announced by display name. */
export const sessionPresencePath = (sessionId: string, username: string): string =>
  `/api/sessions/${encodeURIComponent(sessionId)}/presence?username=${encodeURIComponent(username)}`;

export const SESSION_ROUTE = /^\/sessions\/([^/]+)\/?$/;
export const AGENT_ROUTE = /^\/api\/sessions\/[^/]+\/api\/agent\/?$/;
export const AGENT_LIVE_ROUTE = /^\/api\/sessions\/[^/]+\/api\/agent\/live\/?$/;
export const PRESENCE_ROUTE = /^\/api\/sessions\/[^/]+\/presence\/?$/;

const sessionApiRoute = /^\/api\/sessions\/([^/]+)\/(?:presence|api\/agent(?:\/live)?)\/?$/;

/** The session an AgentApi, live-read, or presence path belongs to, or `undefined` for another path. */
export const sessionIdFromApiPath = (pathname: string): string | undefined =>
  sessionApiRoute.exec(pathname)?.[1];
