/* oxlint-disable effecttsgo/missed-pipeable-opportunity -- the Workerd test crosses the platform promise boundary around Effect.scoped(agentWebSocketClient(...)); the nested calls are the socket handshake, not an Effect pipeline. */
/* oxlint-disable effecttsgo/unstable-api-usage -- the test supplies effect/socket's constructor to dial the Workerd socket it just accepted; effect is pinned exactly. */
/// <reference types="@cloudflare/workers-types" />
/// <reference types="@cloudflare/vitest-plugin/types" />

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import { agentWebSocketClient } from "../src/AgentWebSocket.ts";
import { FactoryWake } from "./fixtures/AgentObjectFactory.ts";

const stubOf = (name: string) => env.AGENT_FACTORY.getByName(name);

interface NoteBody {
  readonly conversationId: number;
  readonly kinds: ReadonlyArray<string>;
}

describe("CloudflareAgentObject on workerd", () => {
  // oxlint-disable-next-line effecttsgo/async-function -- this suite tests the platform's promise-based seam: the Durable Object stub and `runInDurableObject` return promises, and an Effect wrapper would hide the boundary under test.
  it("opens the host and shares one conversation through fetch", async () => {
    const stub = stubOf("opens");

    const response = await stub.fetch("https://agent.test/note?text=first", { method: "POST" });
    const body: NoteBody = await response.json();

    const opened = await runInDurableObject(
      stub,
      // oxlint-disable-next-line effecttsgo/async-function -- `runInDurableObject` takes a promise callback it runs inside the object; this is the platform boundary, not control flow Effect owns.
      async (instance) => {
        const session = await instance.session;

        return session.agent.conversationId;
      },
    );

    expect(body.kinds).toStrictEqual(["app.note"]);
    expect(body.conversationId).toBe(opened);
  });

  // oxlint-disable-next-line effecttsgo/async-function -- the factory's `fetch` is the promise handler Workerd invokes; calling it through the stub is the seam under test.
  it("answers the app's fetch handler through the generated class", async () => {
    const stub = stubOf("fetch");

    const response = await stub.fetch("https://agent.test/conversation");
    const body: { readonly conversationId: number } = await response.json();

    expect(response.status).toBe(200);
    expect(body.conversationId).toBeGreaterThan(0);
  });

  // oxlint-disable-next-line effecttsgo/async-function -- the socket handshake is the platform boundary: the stub returns a Workerd `Response.webSocket`, and accepting it is What the runtime requires.
  it("serves a live read over a hibernatable WebSocket", async () => {
    const stub = stubOf("live");

    const note = await stub.fetch("https://agent.test/note?text=live", { method: "POST" });
    const body: NoteBody = await note.json();

    const refused = await stub.fetch("https://agent.test/api/agent/live", {
      headers: { Upgrade: "websocket" },
    });

    expect(refused.status).toBe(401);

    const response = await stub.fetch("https://agent.test/api/agent/live", {
      headers: { Upgrade: "websocket", "x-live-token": "test-token" },
    });

    expect(response.status).toBe(101);

    const socket = response.webSocket;

    if (socket === null) throw new Error("the live route returned no WebSocket");

    socket.accept();

    const first = await Effect.runPromise(
      Effect.scoped(
        agentWebSocketClient("https://agent.test/api/agent/live", {
          webSocketConstructor: Layer.succeed(Socket.WebSocketConstructor, () => socket),
        }).pipe(
          Effect.flatMap((client) =>
            client.conversation(body.conversationId).watch().pipe(Stream.take(1), Stream.runHead),
          ),
        ),
      ),
    );

    expect(Option.isSome(first)).toBe(true);
    expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");
  });

  // oxlint-disable-next-line effecttsgo/async-function -- the socket survives a real Workerd eviction; the test crosses the platform promise boundary and the Effect client scope.
  it("restores a live socket across hibernation and serves a call after wake", async () => {
    const stub = stubOf("hibernate-restore");

    const response = await stub.fetch("https://agent.test/api/agent/live", {
      headers: { Upgrade: "websocket", "x-live-token": "test-token" },
    });

    const socket = response.webSocket;

    if (socket === null) throw new Error("the live route returned no WebSocket");

    socket.accept();

    const autoResponse = await runInDurableObject(stub, (_instance, state) => {
      try {
        return state.getWebSocketAutoResponse();
      } catch {
        return null;
      }
    });

    expect(autoResponse).not.toBeNull();

    const scope = Scope.makeUnsafe();

    try {
      const client = await Effect.runPromise(
        agentWebSocketClient("https://agent.test/api/agent/live", {
          webSocketConstructor: Layer.succeed(Socket.WebSocketConstructor, () => socket),
        }).pipe(Scope.provide(scope)),
      );

      const first = await Effect.runPromise(
        client
          .conversation(1)
          .submit(
            { type: "write", entry: { kind: "app.note", data: { text: "before" } } },
            { commandId: "before-hibernation" },
          ),
      );

      await evictDurableObject(stub);

      const second = await Effect.runPromise(
        client
          .conversation(first.conversationId)
          .submit(
            { type: "write", entry: { kind: "app.note", data: { text: "after" } } },
            { commandId: "after-hibernation" },
          ),
      );

      expect(second.conversationId).toBe(first.conversationId);

      // A wake rebuilds the host from durable storage, so the transcript before
      // the eviction must still be there, in commit order.
      const page = await Effect.runPromise(
        client.conversation(first.conversationId).entries({ order: "ascending" }),
      );

      expect(Arr.map(page.items, (entry) => entry.kind)).toStrictEqual(["app.note", "app.note"]);
      expect(page.items[0]?.data).toStrictEqual({ text: "before" });
      expect(page.items[1]?.data).toStrictEqual({ text: "after" });
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  // oxlint-disable-next-line effecttsgo/async-function -- the alarm handler is the platform boundary: Workerd calls a promise, and `runInDurableObject` is how a test reaches the instance.
  it("delegates alarm() to the session and wakes a committed task", async () => {
    const stub = stubOf("alarm");

    const outcome = await runInDurableObject(
      stub,
      // oxlint-disable-next-line effecttsgo/async-function -- the callback runs inside the Durable Object to reach its live instance; Effect owns the code under test, not this platform bridge.
      async (instance) => {
        const session = await instance.session;
        const conversation = await session.agent.harness.root(BACKGROUND_CONTEXT);

        const task = await conversation.commit(
          (tx) => tx.createTask(FactoryWake, null, { ownership: { kind: "conversation" } }),
          BACKGROUND_CONTEXT,
        );

        await instance.alarm();

        const settled = await session.agent.harness.waitForTask(task, BACKGROUND_CONTEXT);

        return settled.state.outcome;
      },
    );

    expect(outcome).toStrictEqual({ status: "completed", result: "woken" });
  });

  // oxlint-disable-next-line effecttsgo/async-function -- the whole point is the platform boundary: commit, evict, then let a cold alarm handler run in a new instance.
  it("wakes a committed task from a cold alarm after eviction", async () => {
    const stub = stubOf("alarm-after-eviction");

    const task = await runInDurableObject(
      stub,
      // oxlint-disable-next-line effecttsgo/async-function -- the callback runs inside the Durable Object to reach its live instance; the test only commits and returns the task id.
      async (instance) => {
        const session = await instance.session;
        const conversation = await session.agent.harness.root(BACKGROUND_CONTEXT);

        return conversation.commit(
          (tx) => tx.createTask(FactoryWake, null, { ownership: { kind: "conversation" } }),
          BACKGROUND_CONTEXT,
        );
      },
    );

    await evictDurableObject(stub);

    const outcome = await runInDurableObject(
      stub,
      // oxlint-disable-next-line effecttsgo/async-function -- Workerd re-instantiates the object and runs this callback on the new activation; the alarm and wait are the platform bridge.
      async (instance) => {
        const session = await instance.session;

        await instance.alarm();

        const settled = await session.agent.harness.waitForTask(task, BACKGROUND_CONTEXT);

        return settled.state.outcome;
      },
    );

    expect(outcome).toStrictEqual({ status: "completed", result: "woken" });
  });
});
