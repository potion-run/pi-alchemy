import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { DurableObjectSqliteStorage } from "@earendil-works/chord/sqlite/cloudflare";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTask } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import { fromRpcStreamEnvelope } from "alchemy/Rpc";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as Agent from "../src/Agent.ts";
import { AgentApi } from "../src/AgentApi.ts";
import { cloudflareAgentStub } from "../src/CloudflareAgent.ts";
import {
  CloudflareAgentObject,
  type CloudflareAgentObjectContext,
} from "../src/CloudflareAgentObject.ts";
import { Models } from "../src/Models.ts";
import { ConversationFrameSchema } from "../src/Protocol.ts";

const models = createModels();

const Assistant = Agent.define("Assistant", { models });

type SqlValue = Exclude<Parameters<DurableObjectSqliteStorage["sql"]["exec"]>[1], undefined>;

type BindableValue = Exclude<SqlValue, ArrayBuffer> | Uint8Array;

type ResultValue = Exclude<SqlValue, ArrayBuffer>;

type AlarmCall = { readonly kind: "set"; readonly at: number } | { readonly kind: "delete" };

/** The same node:sqlite stand-in `test/Cloudflare.test.ts` drives, with the alarm methods added. */
const durableObjectStorage = (database: DatabaseSync): DurableObjectSqliteStorage => {
  const toNode = (value: SqlValue): BindableValue =>
    // oxlint-disable-next-line anti-slop/no-instanceof -- a Durable Object SQL binds a BLOB as an `ArrayBuffer`; the fake mirrors the platform's own value contract.
    value instanceof ArrayBuffer ? new Uint8Array(value) : value;

  const cursor = (rows: Record<string, ResultValue>[]) => {
    let index = 0;

    return {
      next():
        | { readonly done?: false; readonly value: Record<string, SqlValue> }
        | { readonly done: true } {
        const value = rows[index++];

        return value === undefined ? { done: true } : { done: false, value };
      },
      toArray(): Record<string, SqlValue>[] {
        const remaining = rows.slice(index);
        index = rows.length;

        return remaining;
      },
    };
  };

  return {
    sql: {
      exec(query, ...bindings) {
        if (
          bindings.length === 0 &&
          Str.includes(";")(query) &&
          !Str.endsWith(";")(Str.trim(query))
        ) {
          database.exec(query);

          return cursor([]);
        }

        const statement = database.prepare(query);

        if (statement.columns().length === 0) {
          statement.run(...Arr.map(bindings, toNode));

          return cursor([]);
        }

        // SAFETY: this fake stores only JSON text, safe integers, and null, so node:sqlite's rows already match Durable Object SQL's scalar values.
        const rows = statement.all(...Arr.map(bindings, toNode)) as Record<string, ResultValue>[];

        return cursor(rows);
      },
    },
    transaction(closure) {
      database.exec("BEGIN");

      return closure().then(
        (result) => {
          database.exec("COMMIT");

          return result;
        },
        (error) => {
          database.exec("ROLLBACK");
          throw error;
        },
      );
    },
  };
};

const Once = defineTask<null, { phase: "run" }, number>({
  name: "object.once",
  version: 1,
  initial: () => ({ phase: "run" }),
  phases: {
    run: (_task, runtime, context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: 1 } }),
        context,
      ),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

const registry = () => {
  const installed = createRegistry();
  installed.install(defineExtension({ name: "object", tasks: [Once] }));

  return installed;
};

const makeState = () => {
  const database = new DatabaseSync(":memory:");
  const stored = { value: Option.none<number>() };
  const calls: AlarmCall[] = [];
  const aborted: string[] = [];
  const abortWaiters: Array<() => void> = [];

  const notifyAborted = () => {
    for (const waiter of abortWaiters.splice(0)) waiter();
  };

  const storage: CloudflareAgentObjectContext["storage"] = {
    ...durableObjectStorage(database),
    setAlarm: (time) => {
      calls.push({ kind: "set", at: time });
      stored.value = Option.some(time);

      return Promise.resolve();
    },
    getAlarm: () => Promise.resolve(Option.getOrNull(stored.value)),
    deleteAlarm: () => {
      stored.value = Option.none();
      calls.push({ kind: "delete" });

      return Promise.resolve();
    },
  };

  const state: CloudflareAgentObjectContext = {
    storage,
    abort: (reason = "") => {
      aborted.push(reason);
      notifyAborted();
    },
    blockConcurrencyWhile: (callback) => callback(),
    acceptWebSocket: () => {},
    getWebSockets: () => [],
    waitUntil: () => {},
  };

  return {
    state,
    calls,
    aborted,
    waitForAbort: (): Effect.Effect<void> =>
      Effect.callback((resume) => {
        const check = () => {
          if (aborted.length > 0) resume(Effect.void);
          else abortWaiters.push(check);
        };

        check();
      }),
    /** Make every later storage call reject, as a broken disk does. */
    failStorage: () => database.close(),
  };
};

const env = () => ({ AGENT_API_KEY: "test-key" });

type ObjectEnv = ReturnType<typeof env>;

/** Routes the typed client's requests into the object's own fetch, so the object's route is what runs. */
const objectClient = (fetch: (request: Request) => Promise<Response>): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const response = yield* Effect.promise(() => fetch(web));

      return HttpClientResponse.fromWeb(request, response);
    }),
  );

const typedStubOf = (
  object: { fetch(request: Request): Promise<Response> },
  options: { readonly path?: string } = {},
) =>
  cloudflareAgentStub(
    {
      fetch: (request) =>
        Effect.gen(function* () {
          const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie);
          const response = yield* Effect.promise(() => object.fetch(web));

          return HttpServerResponse.fromWeb(response);
        }),
    },
    options,
  );

describe("CloudflareAgentObject", () => {
  it.effect("opens the host, exposes the session, and arms the alarm from the constructor", () =>
    Effect.gen(function* () {
      const fake = makeState();
      const seen: string[] = [];

      const AssistantObject = CloudflareAgentObject<ObjectEnv>(Assistant, {
        config: (bound) =>
          Effect.sync(() => {
            seen.push(bound.AGENT_API_KEY);

            return { ...Assistant.config, registry: registry() };
          }),
      });

      const object = new AssistantObject(fake.state, env());
      const session = yield* Effect.promise(() => object.session);

      yield* session.agent.submit({
        type: "write",
        entry: { kind: "app.note", data: { text: "object" } },
      });

      const entries = yield* session.agent.entries();

      expect(seen).toStrictEqual(["test-key"]);
      expect(entries[0]?.kind).toBe("app.note");
      expect(fake.calls.length).toBeGreaterThan(0);
    }),
  );

  it.effect("exposes the flat remote surface directly over Workers RPC", () =>
    Effect.gen(function* () {
      const fake = makeState();

      const AssistantObject = CloudflareAgentObject<ObjectEnv>(Assistant, {
        config: () => Assistant.config,
      });

      const object = new AssistantObject(fake.state, env());
      const session = yield* Effect.promise(() => object.session);
      const conversationId = session.agent.conversationId;

      const accepted = yield* Effect.promise(() =>
        object.agentSubmit({
          conversationId,
          draft: { type: "write", entry: { kind: "app.note", data: { text: "remote" } } },
        }),
      );

      if ("_tag" in accepted) throw new Error("the submit returned an RPC error envelope");

      expect(accepted.conversationId).toBe(conversationId);

      const entries = yield* Effect.promise(() => object.agentEntries({ conversationId }));

      if ("_tag" in entries) throw new Error("the page returned an RPC error envelope");

      expect(entries.items[0]?.kind).toBe("app.note");

      const envelope = yield* Effect.promise(() =>
        object.agentWatchConversation({ conversationId }),
      );

      const frames = fromRpcStreamEnvelope(envelope).pipe(
        Stream.mapEffect((frame) =>
          Schema.decodeUnknownEffect(ConversationFrameSchema)(frame).pipe(Effect.orDie),
        ),
      );

      const first = yield* Stream.runHead(frames).pipe(Effect.orDie, Effect.scoped);

      expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");
    }),
  );

  it.effect("resolves Config from the object's env without an env read in the app", () =>
    Effect.gen(function* () {
      const fake = makeState();

      const AssistantObject = CloudflareAgentObject<ObjectEnv>(Assistant, {
        config: Models.fromConfig({ providers: { openai: "AGENT_API_KEY" } }).pipe(
          Effect.map((models) => ({ ...Assistant.config, models })),
        ),
      });

      const object = new AssistantObject(fake.state, env());
      const session = yield* Effect.promise(() => object.session);
      const entries = yield* session.agent.entries();

      expect(entries).toStrictEqual([]);
    }),
  );

  it.effect("delegates alarm() to the session and resumes work a lost instance left", () =>
    Effect.gen(function* () {
      const fake = makeState();

      const AssistantObject = CloudflareAgentObject<ObjectEnv>(Assistant, {
        config: () => ({ ...Assistant.config, registry: registry() }),
      });

      const object = new AssistantObject(fake.state, env());
      const session = yield* Effect.promise(() => object.session);

      const conversation = yield* Effect.promise(() =>
        session.agent.harness.root(BACKGROUND_CONTEXT),
      );

      const task = yield* Effect.promise(() =>
        conversation.commit(
          (tx) => tx.createTask(Once, null, { ownership: { kind: "conversation" } }),
          BACKGROUND_CONTEXT,
        ),
      );

      const before = fake.calls.length;

      yield* Effect.promise(() => object.alarm());

      const settled = yield* Effect.promise(() =>
        session.agent.harness.waitForTask(task, BACKGROUND_CONTEXT),
      );

      expect(settled.state.outcome.status).toBe("completed");
      expect(fake.calls.length).toBeGreaterThan(before);
    }),
  );

  it.effect("answers 404 without a fetch handler and delegates to the app's handler with one", () =>
    Effect.gen(function* () {
      const fake = makeState();

      const Bare = CloudflareAgentObject<ObjectEnv>(Assistant, {
        config: () => Assistant.config,
      });

      const bare = new Bare(fake.state, env());

      yield* Effect.promise(() => bare.session);

      const missing = yield* Effect.promise(() => bare.fetch(new Request("https://agent.test/")));
      expect(missing.status).toBe(404);

      const App = CloudflareAgentObject<ObjectEnv>(Assistant, {
        config: () => Assistant.config,
        fetch: (request, route) =>
          Effect.succeed(
            HttpServerResponse.jsonUnsafe({
              path: new URL(request.url).pathname,
              kinds: route.session.agent.conversationId,
            }),
          ),
      });

      const app = new App(makeState().state, env());

      const answered = yield* Effect.promise(() =>
        app.fetch(new Request("https://agent.test/api")),
      );

      const body = yield* Effect.promise(() => answered.json());

      expect(answered.status).toBe(200);
      expect(body).toStrictEqual({ path: "/api", kinds: 1 });
    }),
  );

  it.effect("serves the agent's Api and builds `provide` before the session opens", () =>
    Effect.gen(function* () {
      const fake = makeState();
      const events: Array<string> = [];

      const bridge = Layer.effectDiscard(
        Effect.acquireRelease(
          Effect.sync(() => {
            events.push("provide");
          }),
          () =>
            Effect.sync(() => {
              events.push("release");
            }),
        ),
      );

      const AssistantObject = CloudflareAgentObject<ObjectEnv>(Assistant, {
        config: () => Assistant.config,
        provide: bridge,
        api: { path: "/api/agent" },
        fetch: () => Effect.succeed(HttpServerResponse.jsonUnsafe({ source: "app" })),
      });

      const object = new AssistantObject(fake.state, env());
      const session = yield* Effect.promise(() => object.session);

      expect(events).toStrictEqual(["provide"]);

      const client = yield* AgentApi.clientHttp("http://test/api/agent").pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          objectClient((request) => object.fetch(request)),
        ),
      );

      const listed = yield* client.conversation(session.agent.conversationId).entries();

      expect(listed.items).toStrictEqual([]);

      const app = yield* Effect.promise(() => object.fetch(new Request("https://agent.test/app")));

      const body = yield* Effect.promise(() => app.json());

      expect(body).toStrictEqual({ source: "app" });
    }),
  );

  it.effect("wraps one object as the typed AgentApi client and its root conversation", () =>
    Effect.gen(function* () {
      const fake = makeState();

      const AssistantObject = CloudflareAgentObject<ObjectEnv>(Assistant, {
        config: () => Assistant.config,
        api: { path: "/api/agent" },
      });

      const object = new AssistantObject(fake.state, env());
      const session = yield* Effect.promise(() => object.session);

      const stub = typedStubOf(object);

      const client = yield* stub.client;
      const listed = yield* client.Conversations.list();

      expect(Arr.map(listed, (conversation) => conversation.id)).toStrictEqual([
        session.agent.conversationId,
      ]);

      const root = yield* stub.root;

      expect(root.id).toBe(session.agent.conversationId);
      expect((yield* root.entries()).items).toStrictEqual([]);
    }),
  );

  it.effect("honors a custom AgentApi path on the typed stub", () =>
    Effect.gen(function* () {
      const fake = makeState();

      const AssistantObject = CloudflareAgentObject<ObjectEnv>(Assistant, {
        config: () => Assistant.config,
        api: { path: "/custom/agent" },
      });

      const object = new AssistantObject(fake.state, env());
      const session = yield* Effect.promise(() => object.session);
      const stub = typedStubOf(object, { path: "/custom/agent" });

      expect(stub.path).toBe("/custom/agent");

      const root = yield* stub.root;

      expect(root.id).toBe(session.agent.conversationId);
    }),
  );

  it.effect("aborts the object when the Harness fails", () =>
    Effect.gen(function* () {
      const fake = makeState();

      const AssistantObject = CloudflareAgentObject<ObjectEnv>(Assistant, {
        config: () => Assistant.config,
      });

      const object = new AssistantObject(fake.state, env());
      const session = yield* Effect.promise(() => object.session);

      fake.failStorage();

      yield* Effect.exit(session.agent.entries());

      yield* fake.waitForAbort();

      expect(fake.aborted).toStrictEqual(["Harness failed"]);
    }),
  );

  it.effect("replaces the default failed-Harness handler", () =>
    Effect.gen(function* () {
      const fake = makeState();
      const ends: string[] = [];
      const reported = Deferred.makeUnsafe<void>();

      const AssistantObject = CloudflareAgentObject<ObjectEnv>(Assistant, {
        config: () => Assistant.config,
        onHarnessClosed: (end) => {
          ends.push(end.kind);
          Deferred.doneUnsafe(reported, Effect.void);
        },
      });

      const object = new AssistantObject(fake.state, env());
      const session = yield* Effect.promise(() => object.session);

      fake.failStorage();

      yield* Effect.exit(session.agent.entries());

      yield* Deferred.await(reported);

      expect(ends).toStrictEqual(["failed"]);
      expect(fake.aborted).toStrictEqual([]);
    }),
  );

  it.effect("lets an app-owned class override routes and socket hooks over the shared core", () =>
    Effect.gen(function* () {
      const fake = makeState();
      const seen: string[] = [];

      const socket = {
        send: () => {},
        close: () => {},
        serializeAttachment: () => {},
        deserializeAttachment: () => null,
      };

      const Base = CloudflareAgentObject<ObjectEnv>(Assistant, {
        config: () => ({ ...Assistant.config, registry: registry() }),
        api: { path: "/api/agent" },
        socketHandlers: {
          message: () => {
            seen.push("app:message");
          },
        },
      });

      class Extended extends Base {
        readonly sawCtx: boolean;

        constructor(ctx: CloudflareAgentObjectContext, bound: ObjectEnv) {
          super(ctx, bound);
          this.sawCtx = this.ctx === ctx;
        }

        // oxlint-disable-next-line effecttsgo/async-function -- the platform's fetch handler is promise-based; this override must return what the base class returns.
        override async fetch(request: Request): Promise<Response> {
          if (new URL(request.url).pathname === "/app") {
            return Response.json({ sawCtx: this.sawCtx });
          }

          return super.fetch(request);
        }
      }

      const object = new Extended(fake.state, env());

      const app = yield* Effect.promise(() => object.fetch(new Request("https://agent.test/app")));
      const appBody = yield* Effect.promise(() => app.json());

      expect(appBody).toStrictEqual({ sawCtx: true });

      const missing = yield* Effect.promise(() =>
        object.fetch(new Request("https://agent.test/nowhere")),
      );

      expect(missing.status).toBe(404);

      yield* Effect.promise(() => object.webSocketMessage(socket, "ping"));

      expect(seen).toStrictEqual(["app:message"]);
    }),
  );
});
