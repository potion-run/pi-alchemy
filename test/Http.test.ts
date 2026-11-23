// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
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

/** One passive write the HTTP surface must admit and echo back unchanged. */
const writeDraft = Arbitrary.schema(
  Schema.Struct({
    kind: Schema.Literals(["app.note", "app.event", "app.other"]),
    data: Schema.optionalKey(Schema.MutableJson),
  }),
);

type Json = Schema.Json;

const writeBody = (draft: { readonly kind: string; readonly data?: Json }): Json =>
  draft.data === undefined
    ? { type: "write", entry: { kind: draft.kind } }
    : { type: "write", entry: { kind: draft.kind, data: draft.data } };

const positiveLimit = Arbitrary.schema(
  Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
);

const nonPositiveLimit = Arbitrary.schema(
  Schema.Int.pipe(Schema.check(Schema.isLessThanOrEqualTo(0))),
);

/** Query text that survives `encodeURIComponent`, including the shapes a limit parser must reject. */
const queryText = Arbitrary.array(
  Arbitrary.schema(
    Schema.Literals(["0", "1", "9", "a", "z", "-", "_", ".", " ", "%", "&", "/", ":", "é"]),
  ),
  { maxLength: 5 },
).pipe(Arbitrary.map((parts) => Arr.join(parts, "")));

describe("agentHttp input contract", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("answers every JSON body with an admission or a typed refusal", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler } = yield* openHttp(agent);

        const result = yield* Arbitrary.checkEffect(
          Arbitrary.schema(Schema.Json),
          (body) =>
            Effect.gen(function* () {
              const response = yield* post(handler, "/submit", body);

              if (response.status === 202) return true;

              if (response.status !== 400) return false;

              const failure = yield* read(response, Failure);

              return failure.error === "InvalidRequest";
            }),
          { runs: 40, seed: "http submit admits or refuses" },
        );

        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    it.effect("echoes every well-formed passive write through the transcript", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler } = yield* openHttp(agent);

        const result = yield* Arbitrary.checkEffect(
          writeDraft,
          (draft) =>
            Effect.gen(function* () {
              const response = yield* post(handler, "/submit", writeBody(draft));

              if (response.status !== 202) return false;

              const listed = yield* get(handler, "/entries?limit=1");

              if (listed.status !== 200) return false;

              const [first] = yield* read(listed, Schema.Array(Entry));

              return (
                first !== undefined &&
                first.kind === draft.kind &&
                Equal.equals(first.data, draft.data)
              );
            }),
          { runs: 40, seed: "http write roundtrip" },
        );

        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    it.effect("reads every positive limit", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler } = yield* openHttp(agent);

        const result = yield* Arbitrary.checkEffect(
          positiveLimit,
          (limit) =>
            Effect.map(get(handler, `/entries?limit=${limit}`), (one) => one.status === 200),
          { runs: 100, seed: "http positive limit" },
        );

        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    it.effect("refuses every non-positive limit with a typed refusal", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler } = yield* openHttp(agent);

        const result = yield* Arbitrary.checkEffect(
          nonPositiveLimit,
          (limit) =>
            Effect.gen(function* () {
              const response = yield* get(handler, `/entries?limit=${limit}`);

              if (response.status !== 400) return false;

              const failure = yield* read(response, Failure);

              return failure.error === "InvalidRequest";
            }),
          { runs: 100, seed: "http non-positive limit" },
        );

        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    it.effect("answers every query with a transcript or a typed refusal", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const { handler } = yield* openHttp(agent);

        const result = yield* Arbitrary.checkEffect(
          queryText,
          (raw) =>
            Effect.gen(function* () {
              const response = yield* get(handler, `/entries?limit=${encodeURIComponent(raw)}`);

              if (response.status === 200) return true;

              if (response.status !== 400) return false;

              const failure = yield* read(response, Failure);

              return failure.error === "InvalidRequest";
            }),
          { runs: 100, seed: "http query totality" },
        );

        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
      }).pipe(Effect.scoped),
    );
  });
});
