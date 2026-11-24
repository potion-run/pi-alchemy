/* oxlint-disable effecttsgo/unstable-api-usage -- the atom registry and its AsyncResult values are this test's subject: `makeAgentAtoms` is built on `effect/reactivity`, which effect marks unstable at this exact pin, so the test must use the same surface it proves. */
import { applyImmutable } from "@earendil-works/chord/delta";
import { createModels } from "@earendil-works/pi-ai/models";
import type { ConversationView } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type * as Scope from "effect/Scope";
import { AgentApi, agentApiHandler, agentProtocolHttp, makeAgentAtoms } from "../src/AgentApi.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable, type AgentHandle } from "../src/PiDurable.ts";
import type { ConversationFrame } from "../src/Protocol.ts";

const models = createModels();

/** Routes the atom runtime's RPC requests into the in-process `agentApiHandler`. */
const handlerClient = (handler: (request: Request) => Promise<Response>): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const response = yield* Effect.promise(() => handler(web));

      return HttpClientResponse.fromWeb(request, response);
    }),
  );

/**
 * Subscribe before reading: a value that lands between the read and the wait
 * would otherwise be missed, and the failure would be a five second hang.
 */
const awaitSettled = <A, B>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  settle: (value: A) => Option.Option<B>,
  expectation: string,
): Effect.Effect<B, never, Scope.Scope> =>
  Effect.gen(function* () {
    const settled = yield* Deferred.make<B>();

    const unsubscribe = registry.subscribe(atom, (value) => {
      const accepted = settle(value);

      if (Option.isSome(accepted)) {
        Deferred.doneUnsafe(settled, Effect.succeed(accepted.value));
      }
    });

    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

    const current = settle(registry.get(atom));

    if (Option.isSome(current)) return current.value;

    return yield* Deferred.await(settled).pipe(
      Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () => Effect.die(new Error(`Timed out waiting for ${expectation}.`)),
      }),
    );
  });

type Chunk = {
  readonly done: boolean;
  readonly items: Arr.NonEmptyArray<ConversationFrame>;
};

/** Settled chunk of a stream query atom, once it holds at least `atLeast` items. */
const chunkOf = <E>(
  value: Atom.PullResult<ConversationFrame, E>,
  atLeast: number,
): Option.Option<Chunk> =>
  AsyncResult.isSuccess(value) && !value.waiting && value.value.items.length >= atLeast
    ? Option.some(value.value)
    : Option.none();

/** Fold a watch's frames into the view they describe; a later snapshot replaces it. */
const viewOf = (frames: ReadonlyArray<ConversationFrame>): Option.Option<ConversationView> =>
  Arr.reduce(frames, Option.none<ConversationView>(), (view, frame) => {
    if (frame.kind === "snapshot") return Option.some(frame.view);

    if (frame.kind === "failed") return view;

    return Option.map(view, (current) => applyImmutable(current, frame.ops));
  });

const openAtoms = (agent: AgentHandle) =>
  Effect.gen(function* () {
    const { handler, dispose } = agentApiHandler(agent);
    yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

    const Agent = makeAgentAtoms(
      AgentApi,
      agentProtocolHttp("http://test/api/agent").pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, handlerClient(handler))),
      ),
    );

    const registry = AtomRegistry.make();

    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

    return { Agent, registry };
  });

describe("AgentAtoms", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("submits through the mutation atom and pulls the commit from the watch atom", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { Agent, registry } = yield* openAtoms(agent);

        const submit = Agent.mutation("Submit");
        const watch = Agent.query("Conversation.watch", { conversationId: agent.conversationId });

        yield* Effect.sync(() => {
          registry.mount(submit);
          registry.mount(watch);
        });

        const snapshot = yield* awaitSettled(
          registry,
          watch,
          (value) => chunkOf(value, 1),
          "the conversation watch's snapshot",
        );

        expect(snapshot.done).toBe(false);
        expect(snapshot.items[0].kind).toBe("snapshot");

        yield* Effect.sync(() => {
          registry.set(submit, {
            payload: {
              conversationId: agent.conversationId,
              commandId: "atoms-submit-1",
              draft: {
                type: "write",
                entry: { kind: "app.note", data: { text: "from atoms" } },
              },
            },
          });
        });

        const accepted = yield* awaitSettled(
          registry,
          submit,
          AsyncResult.value,
          "the Submit mutation's result",
        );

        expect(Number.isInteger(accepted.submissionId)).toBe(true);
        expect(accepted.submissionId).toBeGreaterThan(0);
        expect(accepted.conversationId).toBe(agent.conversationId);

        yield* Effect.sync(() => registry.set(watch, undefined));

        const after = yield* awaitSettled(
          registry,
          watch,
          (value) => chunkOf(value, snapshot.items.length + 1),
          "the frame the committed write produced",
        );

        expect(after.items.length).toBeGreaterThan(snapshot.items.length);

        const committed = Option.flatMap(viewOf(after.items), (view) =>
          Arr.findFirst(view.entries, (entry) => entry.kind === "app.note"),
        );

        expect(Option.isSome(committed)).toBe(true);
        expect(Option.map(committed, (entry) => entry.data)).toStrictEqual(
          Option.some({ text: "from atoms" }),
        );
      }),
    );

    it.effect("reads every conversation through a one-shot query atom", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { Agent, registry } = yield* openAtoms(agent);

        const conversations = Agent.query("Conversations.list", undefined);

        yield* Effect.sync(() => {
          registry.mount(conversations);
        });

        const listed = yield* awaitSettled(
          registry,
          conversations,
          AsyncResult.value,
          "the Conversations.list query",
        );

        expect(Arr.map(listed, (conversation) => conversation.id)).toContain(agent.conversationId);
      }),
    );
  });
});
