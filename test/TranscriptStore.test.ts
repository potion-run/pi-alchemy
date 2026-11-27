/* oxlint-disable effecttsgo/new-promise, effecttsgo/global-timers -- page loads sit behind a Promise boundary; a real macrotask starts the loader before the test disposes. */
import { createModels } from "@earendil-works/pi-ai/models";
import type {
  ConversationView,
  Cursor,
  EntryQuery,
  EntryRecord,
  Page,
  TranscriptItem,
} from "@earendil-works/pi-durable";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { MemoryHost, PiDurable } from "../src/index.ts";
import {
  makeTranscriptStore,
  type PageLoader,
  type TranscriptGap,
} from "../src/TranscriptStore.ts";

const models = createModels();

const at = (entries: ReadonlyArray<EntryRecord>, index: number): EntryRecord => {
  const entry = entries[index];

  if (entry === undefined) throw new Error(`The seeded transcript has no entry ${index}`);

  return entry;
};

const view = (
  entries: ReadonlyArray<EntryRecord>,
  before?: EntryRecord["id"],
): ConversationView => {
  const base: ConversationView = {
    conversation: { id: entries[0]?.conversationId ?? ROOT_CONVERSATION_ID },
    entries,
    docs: {},
  };

  return before === undefined ? base : { ...base, before };
};

/** The items a renderer sees: entry ids, with markers by name. */
const renderedItems = (items: ReadonlyArray<TranscriptItem>) =>
  Arr.map(items, (item) => (item.kind === "entry" ? item.entry.id : item.kind));

const gapOf = (items: ReadonlyArray<TranscriptItem>): TranscriptGap =>
  Option.getOrThrow(
    Arr.findFirst<TranscriptItem, TranscriptGap>((item) => item.kind === "gap")(items),
  );

const noteEntry = (id: number): EntryRecord => ({
  // SAFETY: the test names a positive entry id and the root conversation; both are the Harness's branded numbers.
  id: id as EntryRecord["id"],
  // SAFETY: the test names the root conversation; the Harness brands its id.
  conversationId: ROOT_CONVERSATION_ID as EntryRecord["conversationId"],
  kind: "app.note",
});

describe("makeTranscriptStore", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    /** Four committed notes, oldest first, with the ids the Harness assigned. */
    const seed = Effect.gen(function* () {
      const agent = yield* PiDurable({ models });

      yield* Effect.forEach(
        ["one", "two", "three", "four"],
        (text) => agent.submit({ type: "write", entry: { kind: "app.note", data: { text } } }),
        { concurrency: 1 },
      );

      const newestFirst = yield* agent.entries();

      return { agent, notes: Arr.reverse(newestFirst) };
    });

    it.effect("folds a live view and pages earlier history into one transcript", () =>
      Effect.gen(function* () {
        const { agent, notes } = yield* seed;
        const one = at(notes, 0);
        const two = at(notes, 1);
        const three = at(notes, 2);
        const four = at(notes, 3);
        const queries: Array<Omit<EntryQuery, "conversationId">> = [];

        // The real paging transport: the transcript's query is what the Api receives.
        const loadPage: PageLoader = (_conversationId, query, limit) => {
          queries.push(query);

          // oxlint-disable-next-line effecttsgo/run-effect-inside-effect -- `PageLoader` is the store's promise boundary; this drives the real paging effect through it.
          return Effect.runPromise(agent.entriesPage(agent.conversationId, query, limit));
        };

        const store = makeTranscriptStore(loadPage);
        const live = store.merge(1, view([three, four], two.id));

        expect(renderedItems(live.items)).toStrictEqual(["earlier", three.id, four.id]);

        const earlier = yield* Effect.promise(() => store.loadEarlier(1));

        expect(queries).toStrictEqual([{ maxEntryId: two.id, order: "descending" }]);
        // The page reaches the start of the transcript, so the marker goes away.
        expect(renderedItems(earlier.items)).toStrictEqual([one.id, two.id, three.id, four.id]);
      }),
    );

    it.effect("serializes a conversation's page loads, so a one-result sink never races", () =>
      Effect.gen(function* () {
        const { notes } = yield* seed;
        const one = at(notes, 0);
        const two = at(notes, 1);
        const three = at(notes, 2);
        const four = at(notes, 3);

        let active = 0;
        let maxActive = 0;
        const order: Array<string> = [];

        const page = (
          items: ReadonlyArray<EntryRecord>,
          next: boolean,
        ): Page<EntryRecord, Cursor> => (next ? { items, next: { more: true } } : { items });

        const loadPage: PageLoader = (_conversationId, query) => {
          const load = Effect.gen(function* () {
            active += 1;
            maxActive = Math.max(maxActive, active);
            order.push(`start:${String(query.order)}`);

            yield* Effect.sleep("5 millis");

            active -= 1;
            order.push(`end:${String(query.order)}`);

            return query.order === "ascending" ? page([three], false) : page([one], true);
          });

          // oxlint-disable-next-line effecttsgo/run-effect-inside-effect -- `PageLoader` is the store's promise boundary; the fake needs a real clock delay, which the test's synchronous scheduler would otherwise skip.
          return Effect.runPromise(load);
        };

        const store = makeTranscriptStore(loadPage);
        const transcript = store.transcript(1);

        // A window whose `before` sits above the oldest entry leaves an
        // "earlier" page; a disconnected later window leaves a gap to fill.
        transcript.merge(view([two], one.id));
        const withGap = transcript.merge(view([four], three.id));

        yield* Effect.all(
          [
            Effect.promise(() => store.loadEarlier(1)),
            Effect.promise(() => store.fillGap(1, gapOf(withGap.items))),
          ],
          { concurrency: "unbounded" },
        );

        expect(maxActive).toBe(1);
        expect(order).toStrictEqual([
          "start:descending",
          "end:descending",
          "start:ascending",
          "end:ascending",
        ]);
      }),
    );

    it.effect("lets a failed page be retried with the same transcript", () =>
      Effect.gen(function* () {
        const { notes } = yield* seed;
        const one = at(notes, 0);
        const two = at(notes, 1);
        const three = at(notes, 2);
        const four = at(notes, 3);

        let attempts = 0;

        const loadPage: PageLoader = () => {
          attempts += 1;

          return attempts === 1
            ? Promise.reject(new Error("The page request failed"))
            : Promise.resolve({ items: [one], next: { more: true } });
        };

        const store = makeTranscriptStore(loadPage);
        const transcript = store.transcript(1);

        transcript.merge(view([two], one.id));
        transcript.merge(view([four], three.id));

        const failed = yield* Effect.exit(Effect.promise(() => store.loadEarlier(1)));

        expect(Exit.isFailure(failed)).toBe(true);

        const retried = yield* Effect.promise(() => store.loadEarlier(1));

        expect(attempts).toBe(2);
        expect(renderedItems(retried.items)).toStrictEqual([
          "earlier",
          one.id,
          two.id,
          "gap",
          four.id,
        ]);
      }),
    );
    it.effect("keeps a reopened conversation behind its in-flight page", () =>
      Effect.gen(function* () {
        let active = 0;
        let maxActive = 0;
        const releases: Array<() => void> = [];

        const loadPage: PageLoader = () => {
          active += 1;
          maxActive = Math.max(maxActive, active);

          return new Promise((resolve) => {
            releases.push(() => {
              active -= 1;
              resolve({ items: [] });
            });
          });
        };

        const store = makeTranscriptStore(loadPage);
        store.transcript(1).merge(view([noteEntry(2)], noteEntry(1).id));
        const first = store.loadEarlier(1);

        // Let the first page reach the loader before the page disposes.
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));

        store.dispose(1);
        store.transcript(1).merge(view([noteEntry(2)], noteEntry(1).id));
        const second = store.loadEarlier(1);

        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));

        expect(maxActive).toBe(1);
        expect(releases).toHaveLength(1);

        for (const release of releases.splice(0)) release();

        // The queued page starts when the first settles; release it too.
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));

        for (const release of releases.splice(0)) release();

        yield* Effect.promise(() => Promise.all([first, second]));

        expect(maxActive).toBe(1);
      }),
    );

    it("disposes one conversation without disturbing another", () => {
      const store = makeTranscriptStore(() => Promise.resolve({ items: [] }));
      const first = store.transcript(1);
      const second = store.transcript(2);

      store.dispose(1);

      expect(store.transcript(1)).not.toBe(first);
      expect(store.transcript(2)).toBe(second);
    });
  });
});
