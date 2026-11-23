import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Schema from "effect/Schema";
import { agentHttp } from "../src/Http.ts";
import { MemoryHost, PiDurable } from "../src/index.ts";
import type { AgentHandle } from "../src/PiDurable.ts";

const models = createModels();

type Handler = (request: Request) => Promise<Response>;

const Accepted = Schema.Struct({
  id: Schema.Finite,
  conversationId: Schema.Finite,
});

const Entry = Schema.Struct({
  id: Schema.Finite,
  conversationId: Schema.Finite,
  kind: Schema.String,
  data: Schema.optionalKey(Schema.MutableJson),
});

const Settled = Schema.Struct({
  conversationId: Schema.Finite,
  submission: Schema.Struct({
    type: Schema.String,
    status: Schema.String,
  }),
});

const Failure = Schema.Struct({
  error: Schema.String,
  message: Schema.String,
});

const Wake = Schema.Struct({
  active: Schema.Boolean,
  at: Schema.optionalKey(Schema.Finite),
});

const read = <S extends Schema.Constraint>(response: Response, schema: S) =>
  Effect.gen(function* () {
    const body = yield* Effect.promise(() => response.json());

    return yield* Schema.decodeUnknownEffect(schema)(body);
  });

const openHttp = (agent: AgentHandle) =>
  Effect.acquireRelease(
    Effect.sync(() => HttpRouter.toWebHandler(agentHttp(agent), { disableLogger: true })),
    ({ dispose }) => Effect.promise(() => dispose()),
  );

const call = (handler: Handler, path: string, init?: RequestInit) =>
  Effect.promise(() => handler(new Request(`http://agent.test${path}`, init)));

const post = (handler: Handler, path: string, body: Schema.Json) =>
  Effect.gen(function* () {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(body);

    return yield* call(handler, path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: encoded,
    });
  });

const get = (handler: Handler, path: string) => call(handler, path);

describe("agentHttp", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("accepts a passive entry and reads it back from the transcript", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler } = yield* openHttp(agent);

        const accepted = yield* post(handler, "/submit", {
          type: "write",
          entry: { kind: "app.note", data: { text: "hello" } },
        });

        expect(accepted.status).toBe(202);

        const acceptedBody = yield* read(accepted, Accepted);
        expect(acceptedBody.conversationId).toBe(agent.conversationId);

        const listed = yield* get(handler, "/entries");
        expect(listed.status).toBe(200);

        const entries = yield* read(listed, Schema.Array(Entry));
        expect(entries[0]?.kind).toBe("app.note");
        expect(entries[0]?.data).toStrictEqual({ text: "hello" });
      }).pipe(Effect.scoped),
    );

    it.effect("waits for a submission over HTTP", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler } = yield* openHttp(agent);

        const response = yield* post(handler, "/submit-and-wait", {
          type: "write",
          entry: { kind: "app.note", data: { text: "settled" } },
        });

        expect(response.status).toBe(200);

        const body = yield* read(response, Settled);
        expect(body.conversationId).toBe(agent.conversationId);
        expect(body.submission.type).toBe("write");
        expect(body.submission.status).toBe("done");
      }).pipe(Effect.scoped),
    );

    it.effect("limits the transcript with the query", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler } = yield* openHttp(agent);

        yield* post(handler, "/submit", {
          type: "write",
          entry: { kind: "app.note", data: { text: "first" } },
        });
        yield* post(handler, "/submit", {
          type: "write",
          entry: { kind: "app.note", data: { text: "second" } },
        });

        const listed = yield* get(handler, "/entries?limit=1");
        expect(listed.status).toBe(200);

        const entries = yield* read(listed, Schema.Array(Entry));
        expect(entries).toHaveLength(1);
        expect(entries[0]?.data).toStrictEqual({ text: "second" });
      }).pipe(Effect.scoped),
    );

    it.effect("rejects a transcript limit above the cap", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler } = yield* openHttp(agent);

        const response = yield* get(handler, "/entries?limit=1001");
        expect(response.status).toBe(400);

        const body = yield* read(response, Failure);
        expect(body.error).toBe("InvalidRequest");
        expect(body.message).toContain("limit");
      }).pipe(Effect.scoped),
    );

    it.effect("reports a schema failure as a 400 with the issue", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler } = yield* openHttp(agent);

        const response = yield* post(handler, "/submit", { type: "write" });

        expect(response.status).toBe(400);

        const body = yield* read(response, Failure);
        expect(body.error).toBe("InvalidRequest");
        expect(body.message).toContain("entry");
      }).pipe(Effect.scoped),
    );

    it.effect("maps a call on a closed Harness to a 503 that names the fix", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        yield* agent.close;
        const { handler } = yield* openHttp(agent);

        const response = yield* get(handler, "/entries");
        expect(response.status).toBe(503);

        const body = yield* read(response, Failure);
        expect(body.error).toBe("AgentRequestError");
        expect(body.message).toContain("Fix:");
      }).pipe(Effect.scoped),
    );

    it.effect("maps wake and resume on a closed Harness to a 503", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        yield* agent.close;
        const { handler } = yield* openHttp(agent);

        const wake = yield* get(handler, "/wake");
        expect(wake.status).toBe(503);

        const wakeBody = yield* read(wake, Failure);
        expect(wakeBody.error).toBe("AgentRequestError");
        expect(wakeBody.message).toContain("Fix:");

        const resumed = yield* post(handler, "/resume", {});
        expect(resumed.status).toBe(503);

        const resumedBody = yield* read(resumed, Failure);
        expect(resumedBody.error).toBe("AgentRequestError");
        expect(resumedBody.message).toContain("Fix:");
      }).pipe(Effect.scoped),
    );

    it.effect("reports wake state and resumes without a body", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler } = yield* openHttp(agent);

        const wake = yield* get(handler, "/wake");
        expect(wake.status).toBe(200);

        const wakeBody = yield* read(wake, Wake);
        expect(wakeBody.active).toBe(false);
        expect(wakeBody.at).toBeUndefined();

        const resumed = yield* post(handler, "/resume", {});
        expect(resumed.status).toBe(204);
      }).pipe(Effect.scoped),
    );
  });
});
