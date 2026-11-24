import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  cloudflareAgentSockets,
  type CloudflareAgentLiveState,
  type RawWebSocket,
} from "../src/CloudflareAgentLive.ts";

const socket = (): RawWebSocket => ({
  send: () => undefined,
  close: () => undefined,
  serializeAttachment: () => undefined,
  deserializeAttachment: () => null,
});

const stateOf = (
  overrides: Partial<CloudflareAgentLiveState> = {},
): CloudflareAgentLiveState & { readonly kept: Array<Promise<unknown>> } => {
  const kept: Array<Promise<unknown>> = [];

  return {
    acceptWebSocket: () => undefined,
    getWebSockets: () => [],
    waitUntil: (promise) => {
      kept.push(promise);
    },
    kept,
    ...overrides,
  };
};

describe("cloudflareAgentSockets", () => {
  it.effect("reads every socket the runtime holds, by tag", () => {
    const held = socket();
    const tags: Array<Option.Option<string>> = [];

    const state = stateOf({
      getWebSockets: (tag) => {
        tags.push(Option.fromUndefinedOr(tag));

        return [held];
      },
    });

    const sockets = cloudflareAgentSockets(state);

    return Effect.gen(function* () {
      const tagged = yield* sockets.all("agent-live");
      const untagged = yield* sockets.all();

      expect(tagged).toStrictEqual([held]);
      expect(untagged).toStrictEqual([held]);
      expect(tags).toStrictEqual([Option.some("agent-live"), Option.none()]);
    });
  });

  it.effect("runs waitUntil work in the caller's context and swallows its failure", () =>
    Effect.gen(function* () {
      const state = stateOf();
      const sockets = cloudflareAgentSockets(state);
      const ran: Array<string> = [];

      yield* sockets.waitUntil(
        Effect.sync(() => {
          ran.push("kept alive");
        }),
      );

      yield* sockets.waitUntil(Effect.die("the work failed"));

      // The platform keeps each promise alive; both must settle without throwing.
      yield* Effect.forEach(state.kept, (promise) => Effect.promise(() => promise), {
        concurrency: 1,
      });

      expect(ran).toStrictEqual(["kept alive"]);
    }),
  );

  it.effect("forwards the platform's abort with the transport's reason", () => {
    const reasons: Array<Option.Option<string>> = [];

    const state = stateOf({
      abort: (reason) => reasons.push(Option.fromUndefinedOr(reason)),
    });

    const sockets = cloudflareAgentSockets(state);

    return Effect.gen(function* () {
      yield* Effect.sync(() => sockets.abort?.("Agent activation reset"));

      expect(reasons).toStrictEqual([Option.some("Agent activation reset")]);
    });
  });
});
