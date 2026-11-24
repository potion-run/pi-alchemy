import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import * as Agent from "../src/Agent.ts";
import type { AgentLiveSocket, AgentLiveSockets } from "../src/AgentLive.ts";
import { agentObject, type AgentObjectRuntime } from "../src/AgentObject.ts";
import { AgentLiveError } from "../src/Errors.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable } from "../src/PiDurable.ts";

const models = createModels();

const Assistant = Agent.define("Assistant", { models });

interface FakeSocket extends AgentLiveSocket {
  readonly attachments: Array<unknown>;
  readonly closed: Array<number>;
}

/** A socket the fake registry hands the transport, kept across a "wake" by rebuilding the object. */
const makeSocket = (): FakeSocket => {
  const attachments: Array<unknown> = [];
  const closed: Array<number> = [];

  return {
    attachments,
    closed,
    send: () => undefined,
    close: (code = 0) => {
      closed.push(code);
    },
    serializeAttachment: (value) => {
      attachments.push(value);
    },
    deserializeAttachment: () => {
      const last = attachments[attachments.length - 1];

      // SAFETY: the fake stores only values the transport serialized, which are JSON by construction.
      return last === undefined ? null : (last as Schema.Json);
    },
  };
};

const makeSockets = () => {
  const held: Array<FakeSocket> = [];
  const accepted: Array<ReadonlyArray<string>> = [];
  let allCalls = 0;

  const sockets: AgentLiveSockets = {
    accept: (tags) => {
      accepted.push(tags);
      const socket = makeSocket();
      held.push(socket);

      return Effect.succeed([new Response(null, { status: 200 }), socket] as const);
    },
    all: () => {
      allCalls += 1;

      return Effect.succeed(held);
    },
    waitUntil: () => Effect.void,
  };

  return {
    sockets,
    held,
    accepted,
    allCalls: () => allCalls,
  };
};

const runtime = (sockets?: AgentLiveSockets): AgentObjectRuntime => {
  const open = (config: Parameters<AgentObjectRuntime["open"]>[0]) =>
    Effect.map(PiDurable(config).pipe(Effect.provide(MemoryHost())), (agent) => ({
      agent,
      alarm: Effect.void,
      close: agent.close,
    }));

  return sockets === undefined ? { open } : { open, sockets };
};

const liveRequest = () =>
  new Request("https://agent.test/live", { headers: { Upgrade: "websocket" } });

describe("agentObject", () => {
  it.effect("serves the app's fetch and answers 404 without one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const core = yield* agentObject(
          Assistant.config,
          { fetch: () => Response.json({ ok: true }) },
          runtime(),
        );

        const response = yield* core.fetch(new Request("https://agent.test/health"));

        const body = yield* Effect.promise(() => response.json());

        expect(response.status).toBe(200);
        expect(body).toStrictEqual({ ok: true });

        const bare = yield* agentObject(Assistant.config, {}, runtime());
        const missing = yield* bare.fetch(new Request("https://agent.test/"));

        expect(missing.status).toBe(404);
      }),
    ),
  );

  it.effect("accepts a live read and stores its subscription on the socket", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = makeSockets();

        const core = yield* agentObject(
          Assistant.config,
          { live: { path: "/live" } },
          runtime(fake.sockets),
        );

        const response = yield* core.fetch(liveRequest());

        expect(response.status).toBe(200);
        expect(fake.accepted).toStrictEqual([["pi-alchemy:agent-live"]]);
        expect(fake.held).toHaveLength(1);
        expect(fake.held[0]?.attachments.length).toBeGreaterThan(0);
      }),
    ),
  );

  it.effect("restores a socket from its attachment after a wake", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = makeSockets();

        const first = yield* agentObject(
          Assistant.config,
          { live: { path: "/live" } },
          runtime(fake.sockets),
        );

        yield* first.fetch(liveRequest());

        // A wake rebuilds the object: the same socket comes back through
        // `all()`, and its attachment is enough to restore the connection.
        yield* agentObject(Assistant.config, { live: { path: "/live" } }, runtime(fake.sockets));

        expect(fake.allCalls()).toBe(2);
        expect(fake.held[0]?.closed).toStrictEqual([]);
      }),
    ),
  );

  it.effect("fails a live route on a host with no sockets", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        agentObject(Assistant.config, { live: { path: "/live" } }, runtime()).pipe(Effect.scoped),
      );

      expect(failure).toBeInstanceOf(AgentLiveError);
    }),
  );
});
