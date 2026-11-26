import { Agent } from "@potion.run/pi-alchemy";
import type { RawWebSocket } from "@potion.run/pi-alchemy/CloudflareAgentLive";
import {
  CloudflareAgentObject,
  type CloudflareAgentObjectContext,
} from "@potion.run/pi-alchemy/CloudflareAgentObject";
import { authorizeUpgrade, ChatApi, SessionLive } from "./auth.ts";
import { chatModels } from "./chat.ts";
import type { AgentEnv } from "./env.ts";
import { PresenceHub } from "./presence.ts";
import { AGENT_LIVE_PATH, AGENT_PATH, PRESENCE_PATH } from "./routes.ts";
import { sessionConfig } from "./session-config.ts";

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

/**
 * The one definition this object serves. The factory's `config` supplies the
 * models alchemy bound and the app's registry, so the definition carries only
 * its identity and a deploy-testable default catalog.
 */
const Chat = Agent.define("Chat", { models: chatModels() });

/**
 * The agent object plus the demo's ephemeral presence socket. The factory owns
 * the constructor's `blockConcurrencyWhile`, the session scope, the alarm
 * delegation, the Api, and the hibernating live reads; presence is the one
 * surface that needs this instance's `ctx`, so it is the one hook this class
 * adds.
 */
const ChatObject = CloudflareAgentObject<AgentEnv>(Chat, {
  config: sessionConfig,
  api: { path: AGENT_PATH, group: ChatApi.group, provide: SessionLive },
  live: {
    path: AGENT_LIVE_PATH,
    group: ChatApi.group,
    provide: SessionLive,
    authorizeUpgrade,
  },
});

/** The `Session` Durable Object the Worker binds and routes to. */
export class Session extends ChatObject {
  readonly #presence: PresenceHub;

  constructor(ctx: DurableObjectState, env: AgentEnv) {
    // SAFETY: a workerd `DurableObjectState` carries the SQLite storage, the single alarm, and the hibernating socket API the factory opens; its `storage` declaration and the structural seam spell the same members differently.
    super(ctx as unknown as CloudflareAgentObjectContext, env);

    // A hibernated object returns with the sockets it accepted, so the hub
    // reclaims its own from their attachments before the next frame arrives.
    this.#presence = new PresenceHub(ctx);
  }

  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== PRESENCE_PATH) return super.fetch(request);

    if (request.method !== "GET") {
      return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.#presence.connect(server, request);

    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(
    socket: RawWebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    // The live transport ignores sockets it did not accept, so both protocols
    // share one dispatch and presence only sees its own frames.
    await super.webSocketMessage(socket, message);

    if (this.#presence.owns(socket)) this.#presence.message(socket, message);
  }

  override async webSocketClose(socket: RawWebSocket, code: number, reason: string): Promise<void> {
    await super.webSocketClose(socket, code, reason);

    if (this.#presence.owns(socket)) this.#presence.close(socket, code, reason);
  }

  override async webSocketError(socket: RawWebSocket, error: Error): Promise<void> {
    await super.webSocketError(socket, error);

    if (this.#presence.owns(socket)) this.#presence.error(socket, error);
  }
}
