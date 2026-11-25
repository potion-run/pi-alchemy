import type { EntryQuery } from "@earendil-works/pi-durable";
import type { AgentChat } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import type * as Headers from "effect/http/Headers";
import * as Atom from "effect/reactivity/Atom";
import type * as Rpc from "effect/rpc/Rpc";

/** One page request from `ConversationTranscript`, without the conversation the transcript owns. */
export interface PageRequest {
  readonly query: Omit<EntryQuery, "conversationId">;
  readonly limit: number;
}

/**
 * The app's history-page atom on the chat's runtime. The typed `chat.client`
 * is the raw client behind `AgentChat`, so the caller's headers travel with
 * every page explicitly, exactly as they do on the live atoms.
 */
export const makePageEntries = <Name extends string, Rpcs extends Rpc.Any>(
  chat: Pick<AgentChat<Name, Rpcs>, "runtime" | "client">,
  headers: Headers.Input,
) =>
  Atom.family((conversationId: number) =>
    chat.runtime.fn<PageRequest>()((input) =>
      Effect.gen(function* () {
        const client = yield* chat.client;

        return yield* client
          .conversation(conversationId)
          .entries({ ...input.query, take: input.limit }, { headers });
      }),
    ),
  );
