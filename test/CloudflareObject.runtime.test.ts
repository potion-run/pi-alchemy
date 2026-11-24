/// <reference types="@cloudflare/workers-types" />
/// <reference types="@cloudflare/vitest-plugin/types" />

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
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
});
