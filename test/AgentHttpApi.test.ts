/* oxlint-disable effecttsgo/unstable-api-usage -- this suite declares an effect/rpc middleware and names the group types it guards; effect is pinned exactly. */
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as Schema from "effect/Schema";
import { AgentApi, AgentOneShotTags, type AgentApiTag } from "../src/AgentApi.ts";
import {
  agentHttpApi,
  AgentHttpApiTags,
  type AgentHttpApiOptions,
  type AgentHttpApiSurface,
} from "../src/AgentHttpApi.ts";
import { AgentApiConfigError } from "../src/Errors.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable, type AgentHandle } from "../src/PiDurable.ts";

const models = createModels();

/** A request with no credentials. */
class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()(
  "Unauthorized",
  { message: Schema.String },
) {}

/** Authentication before every call. */
class Session extends RpcMiddleware.Service<Session>()("test/HttpSession", {
  error: Unauthorized,
}) {}

const GuardedApi = AgentApi.make("GuardedHttpApi", { middleware: [Session] });

const Accepted = Schema.Struct({
  conversationId: Schema.Int,
  submissionId: Schema.Int,
});

const Page = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      kind: Schema.String,
      data: Schema.optionalKey(Schema.MutableJson),
    }),
  ),
});

const Failure = Schema.Struct({
  error: Schema.String,
  message: Schema.String,
});

const open = <R = never>(
  agent: AgentHandle,
  options: Omit<AgentHttpApiOptions<R>, "agent">,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the helper opens whichever Api class the suite passed; the facade reads only its group.
  api: unknown = AgentApi,
) => {
  const surface = agentHttpApi(api, { agent, ...options });

  return { surface, dispose: surface.dispose };
};

const call = (
  surface: AgentHttpApiSurface,
  path: string,
  body: Schema.Json,
  headers?: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(body);

    return yield* Effect.promise(() =>
      surface.handler(
        new Request(`http://agent.test${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: encoded,
        }),
      ),
    );
  });

const read = <S extends Schema.Constraint>(response: Response, schema: S) =>
  Effect.gen(function* () {
    const body = yield* Effect.promise(() => response.json());

    return yield* Schema.decodeUnknownEffect(schema)(body);
  });

describe("agentHttpApi", () => {
  it("publishes exactly the one-shot AgentApi calls", () => {
    expect([...AgentHttpApiTags].sort()).toStrictEqual([...AgentOneShotTags].sort());
  });

  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("submits a write and reads entries over plain HTTP", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { surface, dispose } = open(agent, { expose: ["Submit", "Entries.list"] });

        yield* Effect.addFinalizer(() => Effect.promise(dispose).pipe(Effect.ignore));

        const accepted = yield* call(surface, "/api/agent/submit", {
          conversationId: agent.conversationId,
          commandId: "rest-write-1",
          draft: {
            type: "write",
            entry: { kind: "app.note", data: { text: "hello over REST" } },
          },
        });

        expect(accepted.status).toBe(202);

        const acceptedBody = yield* read(accepted, Accepted);

        expect(acceptedBody.conversationId).toBe(agent.conversationId);

        const listed = yield* call(surface, "/api/agent/entries/list", {
          conversationId: agent.conversationId,
        });

        expect(listed.status).toBe(200);

        const page = yield* read(listed, Page);

        expect(page.items[0]?.kind).toBe("app.note");
        expect(page.items[0]?.data).toStrictEqual({ text: "hello over REST" });
      }).pipe(Effect.scoped),
    );

    it.effect("maps an unknown conversation to 400 and keeps the AgentApiError message", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { surface, dispose } = open(agent, { expose: ["Entries.list"] });

        yield* Effect.addFinalizer(() => Effect.promise(dispose).pipe(Effect.ignore));

        const response = yield* call(surface, "/api/agent/entries/list", {
          conversationId: 999_999,
        });

        expect(response.status).toBe(400);

        const body = yield* read(response, Failure);

        expect(body.error).toBe("AgentRequestError");
        expect(body.message).toContain("Fix:");
      }).pipe(Effect.scoped),
    );

    it.effect("runs the middleware before the handler and maps its refusal to 401", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });

        const { surface, dispose } = open(
          agent,
          {
            expose: ["Submit", "Entries.list"],
            provide: Layer.succeed(Session, (effect, { rpc, headers }) =>
              Predicate.isTagged(rpc, "Submit") && headers["x-actor"] !== "alice"
                ? Effect.fail(
                    Unauthorized.make({
                      message:
                        "The caller sent no actor header. Fix: send `x-actor: alice` on the request.",
                    }),
                  )
                : effect,
            ),
          },
          GuardedApi,
        );

        yield* Effect.addFinalizer(() => Effect.promise(dispose).pipe(Effect.ignore));

        const refused = yield* call(surface, "/api/agent/submit", {
          conversationId: agent.conversationId,
          draft: { type: "write", entry: { kind: "app.note", data: { text: "refused" } } },
        });

        expect(refused.status).toBe(401);

        const body = yield* read(refused, Failure);

        expect(body.message).toContain("Fix:");

        const listed = yield* call(surface, "/api/agent/entries/list", {
          conversationId: agent.conversationId,
        });

        expect(listed.status).toBe(200);

        const page = yield* read(listed, Page);

        expect(page.items).toHaveLength(0);
      }).pipe(Effect.scoped),
    );

    it.effect("documents only the exposed one-shot calls", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { surface, dispose } = open(agent, { expose: ["Submit", "Entries.list"] });

        yield* Effect.addFinalizer(() => Effect.promise(dispose).pipe(Effect.ignore));

        const paths = Rec.keys(surface.document.paths);

        expect(paths).toContain("/api/agent/entries/list");
        expect(paths).toContain("/api/agent/submit");
        expect(paths).toHaveLength(2);
        expect(Arr.join(paths, " ")).not.toContain("watch");
      }).pipe(Effect.scoped),
    );

    it.effect("rejects an unknown expose tag and a stream tag at construction", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });

        // SAFETY: the test deliberately passes a tag the type system rejects, to pin the construction-time check.
        const unknownTag = "NotACall" as AgentApiTag;

        expect(() => open(agent, { expose: [unknownTag] })).toThrow(AgentApiConfigError);

        expect(() => open(agent, { expose: [unknownTag] })).toThrow("Submit");

        expect(() => open(agent, { expose: ["Conversation.watch"] })).toThrow(/live read/);

        expect(() => open(agent, { expose: ["Conversation.watch"] })).toThrow("Entries.list");
      }).pipe(Effect.scoped),
    );
  });
});
