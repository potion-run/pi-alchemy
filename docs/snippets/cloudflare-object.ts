import { Agent, AgentApiError, Models } from "@potion.run/pi-alchemy";
import type { RawWebSocket } from "@potion.run/pi-alchemy/CloudflareAgentLive";
import {
  CloudflareAgentObject,
  type CloudflareAgentObjectContext,
} from "@potion.run/pi-alchemy/CloudflareAgentObject";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export interface AgentEnv {
  readonly OPENAI_API_KEY: string;
}

// The definition's defaults; the object's `config` supplies the real models.
const Assistant = Agent.define("Assistant", { models: Agent.script([]) });

const verifyOriginOrCookie = (request: Request) =>
  request.headers.get("cookie") === "session"
    ? Effect.void
    : Effect.fail(
        AgentApiError.make({
          reason: "Unauthorized",
          message:
            "The upgrade carried no session cookie. Fix: sign in before opening the live read.",
        }),
      );

// #region object
export class AssistantObject extends CloudflareAgentObject<AgentEnv>(Assistant, {
  config: Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } }).pipe(
    Effect.map((models) => ({ ...Assistant.config, models })),
  ),
  api: { path: "/api/agent" },
  // The app's own routes are alchemy's object handler: an `HttpEffect` that
  // returns an `HttpServerResponse`, with `HttpServerRequest` in context.
  fetch: () =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      return HttpServerResponse.text(`The app served ${request.url}`);
    }),
  // Optional: hibernating live reads, authorized before the socket is accepted.
  live: {
    path: "/api/agent/live",
    authorizeUpgrade: verifyOriginOrCookie,
  },
}) {}
// #endregion object

/** The app's own socket protocol, built per instance from the object's state. */
interface Presence {
  readonly owns: (socket: RawWebSocket) => boolean;
  readonly message: (socket: RawWebSocket, frame: string | ArrayBuffer) => void;
}

declare const presenceOf: (ctx: CloudflareAgentObjectContext) => Presence;

// #region owned-sockets
/**
 * An app-owned socket surface is built per instance, because a woken object
 * restores the sockets it already accepted from `ctx`. Extend the class the
 * factory returns: the agent's live transport ignores the sockets it did not
 * accept, so the two protocols share one dispatch.
 */
export class AssistantWithPresence extends AssistantObject {
  readonly #presence: Presence;

  constructor(ctx: CloudflareAgentObjectContext, env: AgentEnv) {
    super(ctx, env);
    this.#presence = presenceOf(ctx);
  }

  // oxlint-disable-next-line effecttsgo/async-function -- the platform's socket handler is promise-based; this override must return what the base class returns.
  override async webSocketMessage(
    socket: RawWebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    await super.webSocketMessage(socket, message);

    if (this.#presence.owns(socket)) this.#presence.message(socket, message);
  }
}
// #endregion owned-sockets
// #endregion object
