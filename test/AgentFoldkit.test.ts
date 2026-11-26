/* oxlint-disable effecttsgo/unstable-api-usage -- this suite declares an effect/rpc middleware and names the group types it guards; effect is pinned exactly. */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the assertions read the message's public `_tag`, as an app's `Message.match` does; they do not construct a tagged value. */
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command } from "foldkit";
import { expectTypeOf } from "vitest";
import { AgentApi } from "../src/AgentApi.ts";
import { AgentHeaders, CommandIds, agentFoldkit, next } from "../src/AgentFoldkit.ts";
import { AgentApiConfigError } from "../src/Errors.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable, type AgentHandle } from "../src/PiDurable.ts";
import { ConversationViewSchema } from "../src/Protocol.ts";

const models = createModels();

const Agent = agentFoldkit(AgentApi);

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A) => boolean,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 200, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

const ViewMessage = Schema.TaggedStruct("View", { view: ConversationViewSchema });

const FailedMessage = Schema.TaggedStruct("Failed", { reason: Schema.String });

const WatchMessage = Schema.Union([ViewMessage, FailedMessage]);

type WatchMessage = typeof WatchMessage.Type;

/** The client layer the Foldkit Commands and Subscriptions require. */
const clientOf = (agent: AgentHandle) => AgentApi.layerClientInProcess(agent);

/** A write draft the Harness accepts as a passive entry. */
const note = { type: "write", entry: { kind: "app.note", data: { text: "live" } } } as const;

describe("AgentFoldkit", () => {
  it("gives each adapted call its own result pair", () => {
    const submit = Agent.Submit({ conversationId: 1, draft: note, commandId: "types:0" });

    // The mapper sees exactly what `Submit` can produce. This stops compiling
    // if the Command carries the whole published surface again, which is what
    // forced every consumer to answer for calls it never makes.
    const mapped = Command.mapMessage(submit, (message) => {
      expectTypeOf(message).toEqualTypeOf<
        (typeof Agent.Message.SucceededSubmit)["Type"] | (typeof Agent.Message.FailedSubmit)["Type"]
      >();

      return message;
    });

    expect(mapped.name).toBe("Submit");
  });

  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it("allocates command ids without changing the prior state", () => {
      const ids = CommandIds.make({ session: "page", sent: 0 });

      expect(next(ids)).toStrictEqual({
        commandId: "page:0",
        commandIds: { session: "page", sent: 1 },
      });
      expect(ids.sent).toBe(0);
    });

    it.effect("submits a write as a Succeeded message", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const result = yield* Agent.Submit({
            conversationId: agent.conversationId,
            draft: note,
            commandId: "page:0",
          }).effect.pipe(Effect.provide(clientOf(agent)));

          expect(result).toMatchObject({
            _tag: "SucceededSubmit",
            commandId: "page:0",
            accepted: { conversationId: agent.conversationId },
          });
        }),
      ),
    );

    it.effect("folds the conversation watch into views", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const queue = yield* Queue.unbounded<WatchMessage>();

          const subscription = Agent.Conversation.watch<number, WatchMessage>({
            conversationId: () => agent.conversationId,
            onView: (view) => {
              const message = ViewMessage.make({ view });
              Queue.offerUnsafe(queue, message);

              return message;
            },
            onFailed: (reason) => FailedMessage.make({ reason }),
            onFailure: (error) => FailedMessage.make({ reason: error._tag }),
            onDefect: () => FailedMessage.make({ reason: "watch defect" }),
          });

          const fiber = yield* subscription
            .dependenciesToStream({ conversationId: agent.conversationId, isEnabled: true })
            .pipe(Stream.runDrain, Effect.provide(clientOf(agent)), Effect.forkChild);

          const first = yield* Queue.take(queue);

          expect(Predicate.isTagged(first, "View")).toBe(true);

          const result = yield* Agent.Submit({
            conversationId: agent.conversationId,
            draft: note,
            commandId: "page:1",
          }).effect.pipe(Effect.provide(clientOf(agent)));

          expect(Predicate.isTagged(result, "SucceededSubmit")).toBe(true);

          const second = yield* Queue.take(queue).pipe(Effect.timeout("5 seconds"));

          const view = Schema.decodeUnknownOption(ViewMessage)(second);

          expect(
            Option.match(view, {
              onNone: () => false,
              onSome: (message) =>
                Arr.some(message.view.entries, (entry) => entry.kind === "app.note"),
            }),
          ).toBe(true);

          yield* Fiber.interrupt(fiber);
        }),
      ),
    );

    it.effect("classifies a middleware refusal as Denied", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const result = yield* Refused.Submit({
            conversationId: agent.conversationId,
            draft: note,
            commandId: "page:2",
          }).effect.pipe(Effect.provide(refusedLayer(agent)));

          expect(result).toMatchObject({
            _tag: "FailedSubmit",
            commandId: "page:2",
            failure: { _tag: "Denied", error: { _tag: "Unauthorized" } },
          });
        }),
      ),
    );

    it.effect("runs every one-shot command", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const client = clientOf(agent);

          const accepted = yield* Agent.Submit({
            conversationId: agent.conversationId,
            draft: note,
            commandId: "page:10",
          }).effect.pipe(Effect.provide(client));

          if (!Predicate.isTagged(accepted, "SucceededSubmit")) {
            throw new Error("the write was not accepted");
          }

          const page = yield* Agent.Entries.list({
            conversationId: agent.conversationId,
            requestId: "read:1",
            take: 10,
          }).effect.pipe(Effect.provide(client));

          if (!Predicate.isTagged(page, "SucceededListEntries")) {
            throw new Error("the page did not load");
          }

          const entryId = page.page.items[0]?.id;

          if (entryId === undefined) throw new Error("the note did not land");

          const info = yield* Agent.Agent.get({
            conversationId: agent.conversationId,
            requestId: "read:2",
          }).effect.pipe(Effect.provide(client));

          expect(info._tag).toBe("SucceededGetAgent");

          const configured = yield* Agent.Conversation.configure({
            conversationId: agent.conversationId,
            requestId: "read:3",
            thinkingLevel: "low",
          }).effect.pipe(Effect.provide(client));

          expect(configured).toMatchObject({
            _tag: "SucceededConfigureConversation",
            info: { thinkingLevel: "low" },
          });

          const status = yield* Agent.Submission.status({
            conversationId: agent.conversationId,
            submissionId: accepted.accepted.submissionId,
            requestId: "read:4",
          }).effect.pipe(Effect.provide(client));

          expect(status._tag).toBe("SucceededSubmissionStatus");

          const settled = yield* Agent.Submission.wait({
            conversationId: agent.conversationId,
            submissionId: accepted.accepted.submissionId,
            requestId: "read:5",
          }).effect.pipe(Effect.provide(client));

          expect(settled._tag).toBe("SucceededSubmissionWait");

          const conversations = yield* Agent.Conversations.list({
            requestId: "read:6",
          }).effect.pipe(Effect.provide(client));

          expect(conversations._tag).toBe("SucceededListConversations");

          const created = yield* Agent.CreateConversation({ commandId: "page:11" }).effect.pipe(
            Effect.provide(client),
          );

          expect(created._tag).toBe("SucceededCreateConversation");

          const forked = yield* Agent.ForkConversation({
            conversationId: agent.conversationId,
            entryId,
            commandId: "page:12",
          }).effect.pipe(Effect.provide(client));

          expect(forked._tag).toBe("SucceededForkConversation");
        }),
      ),
    );

    it.effect("watches activity and the conversation list", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const client = clientOf(agent);

          const activity = yield* Agent.Activity.watch<string, string>({
            onGraph: () => "graph",
            onFailure: (error) => `failed:${error._tag}`,
            onDefect: () => "defect",
          })
            .dependenciesToStream({ isEnabled: true })
            .pipe(Stream.take(1), Stream.runHead, Effect.provide(client));

          expect(Option.isSome(activity)).toBe(true);

          const conversations = yield* Agent.Conversations.watch<string, string>({
            onSnapshot: (records) => `snapshot:${records.length}`,
            onChanged: (conversation) => `changed:${conversation.id}`,
            onFailure: (error) => `failed:${error._tag}`,
            onDefect: () => "defect",
          })
            .dependenciesToStream({ isEnabled: true })
            .pipe(Stream.take(1), Stream.runHead, Effect.provide(client));

          expect(Option.isSome(conversations)).toBe(true);
        }),
      ),
    );

    it.effect("maps a watch model to its conversation and serves nothing when disabled", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const entry = Agent.Conversation.watch<string, string>({
            conversationId: (model) => (model === "main" ? agent.conversationId : 2),
            isEnabled: (model) => model !== "hidden",
            onView: () => "view",
            onFailed: (message) => `failed:${message}`,
            onFailure: () => "failure",
            onDefect: () => "defect",
          });

          expect(entry.modelToDependencies("main")).toStrictEqual({
            conversationId: agent.conversationId,
            isEnabled: true,
          });
          expect(entry.modelToDependencies("hidden")).toStrictEqual({
            conversationId: 2,
            isEnabled: false,
          });

          const disabled = yield* entry
            .dependenciesToStream({ conversationId: 2, isEnabled: false })
            .pipe(Stream.runHead, Effect.provide(clientOf(agent)));

          expect(Option.isNone(disabled)).toBe(true);
        }),
      ),
    );

    it.effect("classifies a refused watch as onFailure", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const refused = yield* Refused.Conversations.watch<string, string>({
            onSnapshot: () => "snapshot",
            onChanged: () => "changed",
            onFailure: (error) => `failed:${error._tag}`,
            onDefect: () => "defect",
          })
            .dependenciesToStream({ isEnabled: true })
            .pipe(Stream.take(1), Stream.runHead, Effect.provide(refusedLayer(agent)));

          expect(Option.contains(refused, "failed:Unauthorized")).toBe(true);
        }),
      ),
    );

    it.effect("passes a header defect to onDefect for every watch", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const brokenHeaders = Effect.provideService(AgentHeaders, {
            get: () => Effect.die("the header store is down"),
          });

          const conversation = yield* Agent.Conversation.watch<string, string>({
            conversationId: () => agent.conversationId,
            onView: () => "view",
            onFailed: (message) => `failed:${message}`,
            onFailure: () => "failure",
            onDefect: () => "defect",
          })
            .dependenciesToStream({ conversationId: agent.conversationId, isEnabled: true })
            .pipe(Stream.runHead, brokenHeaders, Effect.provide(clientOf(agent)));

          const activity = yield* Agent.Activity.watch<string, string>({
            onGraph: () => "graph",
            onFailure: () => "failure",
            onDefect: () => "defect",
          })
            .dependenciesToStream({ isEnabled: true })
            .pipe(Stream.runHead, brokenHeaders, Effect.provide(clientOf(agent)));

          const conversations = yield* Agent.Conversations.watch<string, string>({
            onSnapshot: () => "snapshot",
            onChanged: () => "changed",
            onFailure: () => "failure",
            onDefect: () => "defect",
          })
            .dependenciesToStream({ isEnabled: true })
            .pipe(Stream.runHead, brokenHeaders, Effect.provide(clientOf(agent)));

          expect([conversation, activity, conversations]).toStrictEqual([
            Option.some("defect"),
            Option.some("defect"),
            Option.some("defect"),
          ]);
        }),
      ),
    );

    it.effect("answers a fork the host cannot make with FailedForkConversation", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });

          const result = yield* Agent.ForkConversation({
            conversationId: 999_999,
            entryId: 1,
            commandId: "fork:9",
          }).effect.pipe(Effect.provide(clientOf(agent)));

          expect(result).toMatchObject({
            _tag: "FailedForkConversation",
            commandId: "fork:9",
            failure: { _tag: "Rejected" },
          });
        }),
      ),
    );

    it.effect("classifies a typed failure as Rejected and a defect as Unknown", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const agent = yield* PiDurable({ models });
          const client = clientOf(agent);

          const rejected = yield* Agent.Entries.list({
            conversationId: 999_999,
            requestId: "read:9",
          }).effect.pipe(Effect.provide(client));

          expect(rejected).toMatchObject({
            _tag: "FailedListEntries",
            failure: { _tag: "Rejected" },
          });

          const unknown = yield* Agent.Agent.get({
            conversationId: agent.conversationId,
            requestId: "read:10",
          }).effect.pipe(
            Effect.provideService(AgentHeaders, {
              get: () => Effect.die("the header store is down"),
            }),
            Effect.provide(client),
          );

          expect(unknown).toMatchObject({
            _tag: "FailedGetAgent",
            failure: { _tag: "Unknown" },
          });
        }),
      ),
    );

    it("refuses an Api that does not publish every adapted call", () => {
      expect(() => agentFoldkit(AgentApi.subset({ expose: ["Submit"] }))).toThrow(
        AgentApiConfigError,
      );
    });
  });
});

/** A caller the middleware refuses. */
class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()(
  "Unauthorized",
  {},
) {}

/** The middleware the Api declares: every call is refused. */
class Session extends RpcMiddleware.Service<Session>()("test/FoldkitSession", {
  error: Unauthorized,
}) {}

const RefusedApi = AgentApi.make("RefusedApi", { middleware: [Session] });

const Refused = agentFoldkit(RefusedApi);

const refusedLayer = (agent: AgentHandle) =>
  RefusedApi.layerClientInProcess(agent, {
    provide: Layer.succeed(Session, () => Effect.fail(Unauthorized.make())),
  });

/** A page-local counter stays in the range a loaded page reaches. */
const counter = Schema.Int.pipe(
  Schema.check(Schema.isBetween({ minimum: -1_000, maximum: 1_000 })),
);

const started = Arbitrary.all({
  session: Arbitrary.schema(Schema.String),
  sent: Arbitrary.schema(counter),
});

describe("next", () => {
  property(
    "names the current counter and advances the state by one",
    started,
    ({ session, sent }) => {
      const ids = CommandIds.make({ session, sent });
      const allocated = next(ids);

      return (
        allocated.commandId === `${session}:${sent}` &&
        allocated.commandIds.session === session &&
        allocated.commandIds.sent === sent + 1
      );
    },
  );

  property("leaves the supplied state unchanged", started, ({ session, sent }) => {
    const ids = CommandIds.make({ session, sent });
    const before = { ...ids };

    next(ids);

    return ids.session === before.session && ids.sent === before.sent;
  });

  property("answers the same id for the same state", started, ({ session, sent }) => {
    const ids = CommandIds.make({ session, sent });

    return next(ids).commandId === next(ids).commandId;
  });

  property(
    "never repeats an id across a page's sequence",
    Arbitrary.all({
      session: Arbitrary.schema(Schema.String),
      start: Arbitrary.schema(counter),
      length: Arbitrary.schema(
        Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
      ),
    }),
    ({ session, start, length }) => {
      const ids: string[] = [];
      let state = CommandIds.make({ session, sent: start });

      for (let index = 0; index < length; index++) {
        const allocated = next(state);

        ids.push(allocated.commandId);
        state = allocated.commandIds;
      }

      return (
        new Set(ids).size === ids.length &&
        Arr.every(ids, (id, index) => id === `${session}:${start + index}`)
      );
    },
  );

  property(
    "keeps two sessions apart at the same counter",
    Arbitrary.all({
      left: Arbitrary.schema(Schema.String),
      right: Arbitrary.schema(Schema.String),
      sent: Arbitrary.schema(counter),
    }),
    ({ left, right, sent }) =>
      left === right ||
      next(CommandIds.make({ session: left, sent })).commandId !==
        next(CommandIds.make({ session: right, sent })).commandId,
  );
});
