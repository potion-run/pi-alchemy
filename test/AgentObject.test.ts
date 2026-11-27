/* oxlint-disable effecttsgo/new-promise, effecttsgo/global-timers -- the failed-Harness watcher settles on a real microtask/macrotask; TestClock cannot drive the handler-throw path. */
import type { Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  MemoryStorage,
  type CommitResult,
  type Seq,
  type Storage,
  type StorageWrite,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as S from "effect/String";
import * as Agent from "../src/Agent.ts";
import { AgentApi, AgentApiError } from "../src/AgentApi.ts";
import type { AgentHostPlatform } from "../src/AgentHost.ts";
import type { AgentLiveSocket, AgentLiveSockets } from "../src/AgentLive.ts";
import { agentObject, type AgentObjectCore, type AgentObjectRuntime } from "../src/AgentObject.ts";
import { agentEnvironment, agentSession } from "../src/AgentSession.ts";
import { AgentLiveError, AgentRequestError, AgentStartError } from "../src/Errors.ts";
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

const makeSockets = (initial: ReadonlyArray<FakeSocket> = []) => {
  const held: Array<FakeSocket> = [...initial];
  const accepted: Array<ReadonlyArray<string>> = [];
  let allCalls = 0;

  const sockets: AgentLiveSockets = {
    accept: (tags) => {
      accepted.push(tags);
      const socket = makeSocket();
      held.push(socket);

      return Effect.succeed([HttpServerResponse.empty({ status: 200 }), socket] as const);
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
  // Build the host in the object's scope: `Effect.provide` would close the
  // Harness when `open` returns, before any call can reach it.
  const open = (config: Parameters<AgentObjectRuntime["open"]>[0]) =>
    Effect.gen(function* () {
      const context = yield* Layer.build(MemoryHost());
      const agent = yield* PiDurable(config).pipe(Effect.provideContext(context));

      return {
        agent,
        alarm: Effect.void,
        close: agent.close,
        environment: agentEnvironment(agent, config),
      };
    });

  return sockets === undefined ? { open } : { open, sockets };
};

const liveRequest = () =>
  new Request("https://agent.test/live", { headers: { Upgrade: "websocket" } });

/** The core returns `HttpServerResponse`; read it as the web response a platform edge returns. */
const fetchWeb = (core: AgentObjectCore, request: Request) =>
  Effect.map(core.fetch(request), HttpServerResponse.toWeb);

/** A memory storage that refuses its next commit once, which fails the Session as a broken disk does. */
class RefusingStorage extends MemoryStorage {
  #refusal: Option.Option<Error> = Option.none();

  refuse(error: Error): void {
    this.#refusal = Option.some(error);
  }

  override commit(
    batches: ReadonlyArray<ReadonlyArray<StorageWrite>>,
    receive: (index: number, seq: Seq) => void,
    context: Context,
  ): Promise<CommitResult> {
    const failure = Option.getOrUndefined(this.#refusal);

    if (failure === undefined) return super.commit(batches, receive, context);

    this.#refusal = Option.none();

    return Promise.resolve({ stored: 0, refused: failure });
  }
}

const testPlatform = (storage: Storage): AgentHostPlatform => ({
  kind: "memory",
  openStorage: () => Promise.resolve(storage),
  alarm: {
    set: () => Promise.resolve(),
    get: () => Promise.resolve(null),
    delete: () => Promise.resolve(),
  },
  errors: {
    start: (what, cause) =>
      AgentStartError.make({
        message: `The agent ${what}. The test storage rejected it. Fix: let the test storage accept the commit.`,
        cause,
      }),
    alarm: (cause) =>
      AgentRequestError.make({
        message:
          "The agent could not arm its alarm. The test alarm rejected the write. Fix: stub `set` to resolve.",
        cause,
      }),
    wake: (cause) =>
      AgentRequestError.make({
        message:
          "The agent could not read its wake state. The test storage rejected the read. Fix: keep the test storage open.",
        cause,
      }),
    resume: (cause) =>
      AgentRequestError.make({
        message:
          "The agent could not resume its Harness. The test storage rejected the read. Fix: keep the test storage open.",
        cause,
      }),
    missing: () =>
      AgentStartError.make({
        message:
          "The agent's alarm found no host. The test built no layer. Fix: open the object once with `agentSession`.",
        cause: new Error("No host memo for this test state"),
      }),
    closedHost: () =>
      AgentStartError.make({
        message:
          "The agent's host is closed. The test closed its scope. Fix: open the object once per test.",
        cause: new Error("The host memo is closed"),
      }),
    closedRequest: () =>
      AgentRequestError.make({
        message:
          "The agent's host is closed. The test closed its scope. Fix: open the object once per test.",
        cause: new Error("The host memo is closed"),
      }),
  },
});

/** A real Harness over a storage the test can break, so a failed Session is the platform's own failure. */
const breakingRuntime = (storage: RefusingStorage, aborted?: Array<string>): AgentObjectRuntime => {
  const open = (config: Parameters<AgentObjectRuntime["open"]>[0]) =>
    agentSession({}, testPlatform(storage), config);

  return aborted === undefined
    ? { open }
    : {
        open,
        abort: (reason = "") => {
          aborted.push(reason);
        },
      };
};

/** Routes the typed client's requests into the object's own fetch, so the object's route is what runs. */
const objectClient = (
  fetch: (request: Request) => Effect.Effect<HttpServerResponse.HttpServerResponse>,
): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const response = yield* fetch(web);

      return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
    }),
  );

describe("agentObject", () => {
  it.effect("serves the app's fetch and answers 404 without one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const core = yield* agentObject(
          Assistant.config,
          { fetch: () => Effect.succeed(HttpServerResponse.jsonUnsafe({ ok: true })) },
          runtime(),
        );

        const response = yield* fetchWeb(core, new Request("https://agent.test/health"));

        const body = yield* Effect.promise(() => response.json());

        expect(response.status).toBe(200);
        expect(body).toStrictEqual({ ok: true });

        const bare = yield* agentObject(Assistant.config, {}, runtime());
        const missing = yield* bare.fetch(new Request("https://agent.test/"));

        expect(missing.status).toBe(404);
      }),
    ),
  );

  it.effect("runs the app's fetch with HttpServerRequest and a request scope", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const core = yield* agentObject(
          Assistant.config,
          {
            fetch: () =>
              Effect.gen(function* () {
                const request = yield* HttpServerRequest.HttpServerRequest;
                const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie);

                return HttpServerResponse.jsonUnsafe({ url: web.url });
              }),
          },
          runtime(),
        );

        const response = yield* fetchWeb(core, new Request("https://agent.test/where"));

        const body = yield* Effect.promise(() => response.json());

        expect(response.status).toBe(200);
        expect(body).toStrictEqual({ url: "https://agent.test/where" });
      }),
    ),
  );

  it.effect("answers a failing app handler with the failure boundary's 500", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const core = yield* agentObject(
          Assistant.config,
          { fetch: () => Effect.die(new Error("boom")) },
          runtime(),
        );

        const response = yield* fetchWeb(core, new Request("https://agent.test/boom"));

        expect(response.status).toBe(500);
      }),
    ),
  );

  it.effect("keeps a streamed body's scope open until the body is consumed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const events: Array<string> = [];

        const core = yield* agentObject(
          Assistant.config,
          {
            fetch: () =>
              Effect.gen(function* () {
                yield* Effect.addFinalizer(() => Effect.sync(() => events.push("scope-closed")));

                return HttpServerResponse.stream(
                  Effect.sync(() => {
                    events.push("produced");

                    return new TextEncoder().encode("streamed");
                  }).pipe(Stream.fromEffect),
                );
              }),
          },
          runtime(),
        );

        const response = yield* fetchWeb(core, new Request("https://agent.test/stream"));

        expect(events).toStrictEqual([]);

        const body = yield* Effect.promise(() => response.text());

        expect(body).toBe("streamed");
        expect(events).toStrictEqual(["produced", "scope-closed"]);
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

        const response = yield* fetchWeb(core, liveRequest());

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

  it.effect("closes a restored socket whose attachment cannot be adopted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const stale = makeSocket();
        const fake = makeSockets([stale]);

        yield* agentObject(Assistant.config, { live: { path: "/live" } }, runtime(fake.sockets));

        expect(stale.closed).toStrictEqual([1012]);
      }),
    ),
  );

  it.effect("closes a restored socket whose attachment says a request was in flight", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const stale = makeSocket();

        stale.serializeAttachment({
          __piAlchemyAgentLive: {
            version: 1,
            clientId: 7,
            pending: true,
            serialization: "application/json",
          },
        });

        const fake = makeSockets([stale]);

        yield* agentObject(Assistant.config, { live: { path: "/live" } }, runtime(fake.sockets));

        expect(stale.closed).toStrictEqual([1012]);
      }),
    ),
  );

  it.effect("runs each app socket hook once per event", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = makeSockets();
        const socket = makeSocket();
        const seen: Array<string> = [];

        const core = yield* agentObject(
          Assistant.config,
          {
            live: { path: "/live" },
            socketHandlers: {
              message: (_socket, _message) => {
                seen.push("message");
              },
              close: (_socket, code) => {
                seen.push(`close:${code}`);
              },
              error: () => {
                seen.push("error");
              },
            },
          },
          runtime(fake.sockets),
        );

        yield* fetchWeb(core, liveRequest());
        yield* core.webSocketMessage(socket, "ping");
        yield* core.webSocketClose(socket, 1000, "bye");
        yield* core.webSocketError(socket, new Error("boom"));

        expect(seen).toStrictEqual(["message", "close:1000", "error"]);
      }),
    ),
  );

  it.effect("refuses a live upgrade the app denies, before a socket is accepted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = makeSockets();
        const checked: Array<Option.Option<string>> = [];

        const core = yield* agentObject(
          Assistant.config,
          {
            live: {
              path: "/live",
              authorizeUpgrade: (request) => {
                const token = Option.fromNullishOr(request.headers.get("x-live-token"));

                checked.push(token);

                if (Option.contains(token, "ok")) return Effect.void;

                return Effect.fail(
                  AgentApiError.make({
                    reason: Option.contains(token, "forbidden") ? "Forbidden" : "Unauthorized",
                    message:
                      "The live socket needs a token. Fix: send `x-live-token` with the live upgrade.",
                  }),
                );
              },
            },
          },
          runtime(fake.sockets),
        );

        const anonymous = yield* fetchWeb(core, liveRequest());

        const anonymousBody = yield* Effect.promise(() => anonymous.text());

        expect(anonymous.status).toBe(401);
        expect(anonymousBody).toBe("Unauthorized");

        const forbidden = yield* fetchWeb(
          core,
          new Request("https://agent.test/live", {
            headers: { Upgrade: "websocket", "x-live-token": "forbidden" },
          }),
        );

        const forbiddenBody = yield* Effect.promise(() => forbidden.text());

        expect(forbidden.status).toBe(403);
        expect(forbiddenBody).toBe("Forbidden");
        expect(fake.held).toHaveLength(0);

        const allowed = yield* fetchWeb(
          core,
          new Request("https://agent.test/live", {
            headers: { Upgrade: "websocket", "x-live-token": "ok" },
          }),
        );

        expect(allowed.status).toBe(200);
        expect(fake.held).toHaveLength(1);
        expect(checked).toStrictEqual([Option.none(), Option.some("forbidden"), Option.some("ok")]);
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

  it.effect("builds `provide` inside the object's scope, before the session opens", () =>
    Effect.gen(function* () {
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

      yield* Effect.scoped(
        Effect.gen(function* () {
          const base = runtime();

          const core = yield* agentObject(
            Assistant.config,
            { provide: bridge },
            {
              ...base,
              open: (config) =>
                Effect.tap(base.open(config), () =>
                  Effect.sync(() => {
                    events.push("open");
                  }),
                ),
            },
          );

          expect(core.session.agent.conversationId).toBeGreaterThan(0);
          expect(events).toStrictEqual(["provide", "open"]);
        }),
      );

      expect(events).toStrictEqual(["provide", "open", "release"]);
    }),
  );

  it.effect("routes an app's socket lifecycle beside the live transport", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = makeSockets();
        const seen: Array<string> = [];

        const core = yield* agentObject(
          Assistant.config,
          {
            live: { path: "/live" },
            socketHandlers: {
              message: (_socket, message) => {
                seen.push(`message:${Predicate.isString(message) ? message : "binary"}`);
              },
              close: (_socket, code, reason) =>
                Effect.sync(() => {
                  seen.push(`close:${code}:${reason}`);
                }),
              error: () => {
                seen.push("error");
              },
            },
          },
          runtime(fake.sockets),
        );

        yield* fetchWeb(core, liveRequest());

        const socket = fake.held[0];

        if (socket === undefined) throw new Error("the live route accepted no socket");

        yield* core.webSocketMessage(socket, "[]");
        yield* core.webSocketError(socket, new Error("boom"));
        yield* core.webSocketClose(socket, 1000, "bye");

        expect(seen).toStrictEqual(["message:[]", "error", "close:1000:bye"]);
        // The transport closed the failed socket once; the app's later close hit an unowned socket.
        expect(socket.closed).toStrictEqual([1012]);
      }),
    ),
  );

  it.effect("serves an app's presence sockets on an object with no live transport", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen: Array<string> = [];

        const core = yield* agentObject(
          Assistant.config,
          {
            socketHandlers: {
              message: (_socket, message) => {
                seen.push(`message:${Predicate.isString(message) ? message : "binary"}`);
              },
              close: (_socket, code, reason) =>
                Effect.sync(() => {
                  seen.push(`close:${code}:${reason}`);
                }),
              error: () => {
                seen.push("error");
              },
            },
          },
          runtime(),
        );

        const socket = makeSocket();

        yield* core.webSocketMessage(socket, "presence");
        yield* core.webSocketClose(socket, 1000, "left");
        yield* core.webSocketError(socket, new Error("dropped"));

        expect(seen).toStrictEqual(["message:presence", "close:1000:left", "error"]);
        expect(socket.closed).toStrictEqual([]);
      }),
    ),
  );

  it.effect("builds `agentSession`'s provide inside the session's scope", () =>
    Effect.gen(function* () {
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

      yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* agentSession(
            {},
            testPlatform(new MemoryStorage()),
            Assistant.config,
            { provide: bridge },
          );

          yield* session.agent.submit({
            type: "write",
            entry: { kind: "app.note", data: { text: "provided" } },
          });

          const entries = yield* session.agent.entries();

          expect(entries[0]?.kind).toBe("app.note");
          expect(events).toStrictEqual(["provide"]);
        }),
      );

      expect(events).toStrictEqual(["provide", "release"]);
    }),
  );

  it.effect("serves `AgentApi` at the api path before the app's fetch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const core = yield* agentObject(
          Assistant.config,
          {
            api: { path: "/api/agent" },
            fetch: (request) =>
              Effect.succeed(
                HttpServerResponse.jsonUnsafe({ path: new URL(request.url).pathname }),
              ),
          },
          runtime(),
        );

        const client = yield* AgentApi.clientHttp("http://test/api/agent").pipe(
          Effect.provideService(HttpClient.HttpClient, objectClient(core.fetch)),
        );

        const listed = yield* client.conversation(core.session.agent.conversationId).entries();

        expect(listed.items).toStrictEqual([]);

        const app = yield* fetchWeb(core, new Request("https://agent.test/health"));
        const body = yield* Effect.promise(() => app.json());

        expect(body).toStrictEqual({ path: "/health" });
      }),
    ),
  );

  it.effect("logs a failed Harness when the host cannot reset it", () =>
    Effect.gen(function* () {
      const storage = new RefusingStorage();
      const logs: Array<string> = [];
      const reported = Deferred.makeUnsafe<void>();

      const logger = Logger.make((options) => {
        const message = String(options.message);

        logs.push(message);

        if (S.includes("cannot reset its instance")(message)) {
          Deferred.doneUnsafe(reported, Effect.void);
        }
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const core = yield* agentObject(Assistant.config, {}, breakingRuntime(storage));

          storage.refuse(new Error("disk gone"));

          yield* Effect.exit(
            core.session.agent.submit({
              type: "write",
              entry: { kind: "app.note", data: { text: "lost" } },
            }),
          );

          yield* Deferred.await(reported);
        }),
      ).pipe(Effect.provide(Logger.layer([logger])));

      expect(Arr.some(logs, (message) => S.includes("cannot reset its instance")(message))).toBe(
        true,
      );
    }),
  );

  it.effect("replaces the default failed-Harness reset with `onHarnessClosed`", () =>
    Effect.gen(function* () {
      const storage = new RefusingStorage();
      const ends: Array<string> = [];
      const aborted: Array<string> = [];
      const reported = Deferred.makeUnsafe<void>();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const core = yield* agentObject(
            Assistant.config,
            {
              onHarnessClosed: (end) => {
                ends.push(end.kind);
                Deferred.doneUnsafe(reported, Effect.void);
              },
            },
            breakingRuntime(storage, aborted),
          );

          storage.refuse(new Error("disk gone"));

          yield* Effect.exit(
            core.session.agent.submit({
              type: "write",
              entry: { kind: "app.note", data: { text: "lost" } },
            }),
          );

          yield* Deferred.await(reported);
        }),
      );

      expect(ends).toStrictEqual(["failed"]);
      expect(aborted).toStrictEqual([]);
    }),
  );

  it.effect("falls back to the default reset when `onHarnessClosed` throws", () =>
    Effect.gen(function* () {
      const storage = new RefusingStorage();
      const aborted: Array<string> = [];

      yield* Effect.scoped(
        Effect.gen(function* () {
          const core = yield* agentObject(
            Assistant.config,
            {
              onHarnessClosed: () => {
                throw new Error("handler failed");
              },
            },
            breakingRuntime(storage, aborted),
          );

          storage.refuse(new Error("disk gone"));

          yield* Effect.exit(
            core.session.agent.submit({
              type: "write",
              entry: { kind: "app.note", data: { text: "lost" } },
            }),
          );

          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
        }),
      );

      expect(aborted).toStrictEqual(["Harness failed"]);
    }),
  );
});
