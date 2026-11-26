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

type AutoResponsePair = { readonly request: string; readonly response: string };

type AutoResponseConstructor = new (request: string, response: string) => AutoResponsePair;

/** The runtime's auto-response constructor, which workerd exposes and Node does not. */
// SAFETY: Node's `globalThis` has no auto-response constructor; the adapter reads it only when a runtime provides one, and the test below installs it for its own case.
const globalWithAutoResponse = globalThis as typeof globalThis & {
  WebSocketRequestResponsePair?: AutoResponseConstructor;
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

  it.effect("wraps the auto-response pair in the runtime's own constructor", () => {
    const created: Array<AutoResponsePair> = [];

    class NativePair implements AutoResponsePair {
      readonly request: string;
      readonly response: string;

      constructor(request: string, response: string) {
        this.request = request;
        this.response = response;
        created.push(this);
      }
    }

    return Effect.acquireUseRelease(
      Effect.sync(() => {
        globalWithAutoResponse.WebSocketRequestResponsePair = NativePair;
      }),
      () =>
        Effect.gen(function* () {
          let current: Option.Option<AutoResponsePair> = Option.none();
          const written: Array<AutoResponsePair> = [];

          const state = stateOf({
            getWebSocketAutoResponse: () => Option.getOrNull(current),
            setWebSocketAutoResponse: (pair) => {
              current = Option.fromNullishOr(pair);

              if (pair !== null) written.push(pair);
            },
          });

          const heartbeat = cloudflareAgentSockets(state).heartbeat;

          if (heartbeat === undefined) {
            return yield* Effect.die(
              new Error("The adapter served no heartbeat on a runtime with auto-response."),
            );
          }

          expect(heartbeat.get()).toBeNull();

          // The caller names the encoded RPC pair; the runtime needs its own object.
          heartbeat.set({ request: "ping", response: "pong" });

          expect(created).toHaveLength(1);
          expect(created[0]?.request).toBe("ping");
          expect(created[0]?.response).toBe("pong");
          expect(written).toHaveLength(1);
          expect(written[0]).toBe(created[0]);
          expect(heartbeat.get()).toBe(created[0]);

          heartbeat.set(null);

          expect(Option.isNone(current)).toBe(true);
        }),
      () =>
        Effect.sync(() => {
          delete globalWithAutoResponse.WebSocketRequestResponsePair;
        }),
    );
  });
});
