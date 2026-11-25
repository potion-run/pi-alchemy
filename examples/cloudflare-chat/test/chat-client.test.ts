import type {
  ConversationView,
  EntryRecord,
  Page,
  Cursor,
  TranscriptView,
} from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vitest";
import { settledAtom } from "../src/client/settled-atom.ts";
import { makeTranscriptStore } from "../src/client/transcript-store.ts";

const entry = (id: number): EntryRecord =>
  ({
    id,
    conversationId: 1,
    kind: "pi.user",
    model: [{ role: "user", content: `Message ${id}`, timestamp: 1 }],
  }) as unknown as EntryRecord;

const viewOf = (ids: readonly number[], before?: number): ConversationView =>
  ({
    conversation: { id: 1 },
    entries: ids.map(entry),
    docs: {},
    ...(before === undefined ? {} : { before }),
  }) as unknown as ConversationView;

const ids = (view: TranscriptView): readonly number[] =>
  view.items.flatMap((item) => (item.kind === "entry" ? [item.entry.id] : []));

const page = (ids: readonly number[], next?: Cursor): Page<EntryRecord, Cursor> => ({
  items: ids.map(entry),
  ...(next === undefined ? {} : { next }),
});

describe("chat transcript store", () => {
  it("settles the page atom without a second subscription racing the write", async () => {
    const registry = AtomRegistry.make();
    const double = Atom.fn<{ readonly value: number }>()(({ value }) => Effect.succeed(value * 2));

    try {
      await expect(settledAtom(registry, double, { value: 21 })).resolves.toBe(42);
      await expect(settledAtom(registry, double, { value: 20 })).resolves.toBe(40);
    } finally {
      registry.dispose();
    }
  });

  it("pages before the oldest held entry without losing the live window", async () => {
    const queries: unknown[] = [];
    const store = makeTranscriptStore(async (_conversationId, query, limit) => {
      queries.push({ query, limit });
      return page([9, 8]);
    });

    const live = store.merge(1, viewOf([11, 12], 10));

    expect(ids(live)).toEqual([11, 12]);
    expect(live.items[0]).toEqual({ kind: "earlier" });

    const earlier = await store.loadEarlier(1);

    expect(ids(earlier)).toEqual([8, 9, 11, 12]);
    expect(earlier.items[0]).not.toEqual({ kind: "earlier" });
    expect(queries).toEqual([{ query: { maxEntryId: 10, order: "descending" }, limit: 50 }]);
  });

  it("fills a gap left by a reconnect and keeps the newest entry", async () => {
    const queries: unknown[] = [];
    const store = makeTranscriptStore(async (_conversationId, query, limit) => {
      queries.push({ query, limit });
      return page([17, 18]);
    });

    store.merge(1, viewOf([11, 12], 10));
    const dropped = store.merge(1, viewOf([20], 15));
    const gap = dropped.items.find((item) => item.kind === "gap");

    if (gap === undefined) throw new Error("The dropped window did not leave a gap");

    const filled = await store.fillGap(1, gap);

    expect(ids(filled)).toEqual([11, 12, 17, 18, 20]);
    expect(filled.items.some((item) => item.kind === "gap")).toBe(false);
    expect(queries).toEqual([
      { query: { minEntryId: 13, maxEntryId: 19, order: "ascending" }, limit: 50 },
    ]);
  });

  it("serializes pages so one atom result serves one request", async () => {
    let running = 0;
    let most = 0;
    const releases: Array<() => void> = [];
    const store = makeTranscriptStore(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => releases.push(resolve));
      running -= 1;
      return page([]);
    });

    store.merge(1, viewOf([11, 12], 10));
    const dropped = store.merge(1, viewOf([20], 15));
    const gap = dropped.items.find((item) => item.kind === "gap");

    if (gap === undefined) throw new Error("The dropped window did not leave a gap");

    const earlier = store.loadEarlier(1);
    const filled = store.fillGap(1, gap);

    await Promise.resolve();
    await Promise.resolve();

    expect(most).toBe(1);
    expect(releases).toHaveLength(1);

    releases[0]?.();
    await earlier;
    await Promise.resolve();

    expect(releases).toHaveLength(2);
    releases[1]?.();
    await filled;

    expect(most).toBe(1);
  });
});
