/// <reference types="@cloudflare/workers-types" />
/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, runInDurableObject } from "cloudflare:test";
import * as Arr from "effect/Array";
import { describe, expect, it } from "vitest";
import type { AgentObject } from "./fixtures/AgentObject.ts";

const stubOf = (name: string) => env.AGENT_OBJECT.getByName(name);

const alarmOf = (stub: DurableObjectStub<AgentObject>) =>
  runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());

describe("CloudflareHost on workerd", () => {
  // oxlint-disable-next-line effecttsgo/async-function -- this suite tests the platform's promise-based seam: `cloudflare:test` RPC and `runInDurableObject` return promises, and wrapping them in Effect would hide the boundary under test without adding a typed failure.
  it("serves two calls through one memoized conversation", async () => {
    const stub = stubOf("two-calls");

    const first = await stub.note("first");
    const second = await stub.note("second");

    expect(second.conversationId).toBe(first.conversationId);
    expect(Arr.map(second.entries, (entry) => entry.kind)).toStrictEqual(["app.note", "app.note"]);
    expect(second.entries[0]?.text).toBe("second");
    expect(second.entries[1]?.text).toBe("first");
  });

  // oxlint-disable-next-line effecttsgo/async-function -- the alarm half is the same platform seam: the RPC stub and `runInDurableObject` are promise-based, and Effect wrappers would add no typed failure.
  it("delegates an alarm after the host layer is built", async () => {
    const stub = stubOf("alarm-delegates");

    await expect(runInDurableObject(stub, (instance) => instance.alarm())).resolves.toBeUndefined();
  });

  // oxlint-disable-next-line effecttsgo/async-function -- the alarm half is the same platform seam: the RPC stub and `runInDurableObject` are promise-based, and Effect wrappers would add no typed failure.
  it("keeps a recovery heartbeat after idle work and arms the earliest sleep", async () => {
    const stub = stubOf("alarm");

    await stub.note("idle");
    // The pre-submit arm hands over an active heartbeat even when the write
    // itself starts no task, so an idle object is still recoverable.
    await expect.poll(() => alarmOf(stub), { timeout: 10_000 }).not.toBeNull();

    // oxlint-disable-next-line effecttsgo/global-date -- a Durable Object alarm is wall-clock epoch milliseconds; this is the clock the platform stores and fires, not the TestClock.
    const at = Date.now() + 60 * 60 * 1000;
    await stub.sleepUntil(at);

    await expect.poll(() => alarmOf(stub), { timeout: 10_000 }).toBe(at);
  });
});
