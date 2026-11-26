import * as Docker from "@alchemy.run/docker";
import * as Rivet from "@alchemy.run/rivet";
import { Agent, AgentApi } from "@potion.run/pi-alchemy";
import { RivetAgentObject } from "@potion.run/pi-alchemy/RivetAgentObject";
import { RivetAgentPlatform } from "@potion.run/pi-alchemy/RivetAgentWorker";
import * as Effect from "effect/Effect";
import { RIVET_FRONT_PORT, RivetCluster, RivetPool } from "./Cluster.ts";

/** A pure write never calls the model; the script stays empty on purpose. */
const Chat = Agent.define("Chat", { models: Agent.script([]) });

export class ChatActor extends Rivet.DurableObject<ChatActor>()("Chat") {}

/** The Layer the pool loads; `ChatActorLive` is the handler in the props. */
export const ChatActorLive = ChatActor.make(
  { main: import.meta.url, handler: "ChatActorLive" },
  RivetAgentObject(Chat, { live: { path: "/api/agent/live" } }).pipe(Effect.provide(RivetPool)),
);

/** The HTTP front: one alchemy Docker service serving the published Api. */
export default class ChatFront extends Docker.Service<ChatFront>()(
  "ChatFront",
  Effect.gen(function* () {
    const cluster = yield* Rivet.Cluster;

    return {
      main: import.meta.url,
      port: 3000,
      ports: [{ external: RIVET_FRONT_PORT, internal: 3000 }],
      networks: cluster.network?.kind === "docker" ? [{ name: cluster.network.name }] : [],
      build: { input: { external: ["rivetkit", /^rivetkit\//, /^@rivetkit\//] } },
    };
  }).pipe(Effect.provide(RivetCluster)),
  Effect.gen(function* () {
    const conversations = yield* RivetAgentPlatform(ChatActor, ChatActorLive, {
      path: "/api/agent",
      livePath: "/api/agent/live",
    });

    return {
      fetch: AgentApi.serve(conversations, {
        conversationOf: () => "demo",
        path: "/api/agent",
      }),
    };
  }),
) {}
