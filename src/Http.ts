import type {
  EntryRecord,
  SettledSubmissionRecord,
  SubmissionDraft,
  Wake,
} from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { AgentRequestError, AgentStartError } from "./Errors.ts";
import type { AgentHandle } from "./PiDurable.ts";

const TextContent = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
  textSignature: Schema.optionalKey(Schema.String),
});

const ImageContent = Schema.Struct({
  type: Schema.Literal("image"),
  data: Schema.String,
  mimeType: Schema.String,
});

const UserInput = Schema.Union([
  Schema.String,
  Schema.Union([TextContent, ImageContent]).pipe(Schema.Array, Schema.mutable),
]);

const InputEntry = Schema.Struct({
  kind: Schema.String,
  data: Schema.optionalKey(Schema.MutableJson),
});

// The HTTP draft is the portable subset of `SubmissionDraft`: entry model
// messages and context edits belong to the in-process Harness, and ids such as
// `notify.taskId` are not meaningful to a caller that does not own the task.
const SubmissionDraftBody = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("input"),
    content: UserInput,
    whenBusy: Schema.optionalKey(Schema.Literals(["steer", "followUp", "reject"])),
    whenIdle: Schema.optionalKey(Schema.Literal("reject")),
    onAbort: Schema.optionalKey(Schema.Literals(["withdraw", "keep"])),
    entry: Schema.optionalKey(InputEntry),
  }),
  Schema.Struct({
    type: Schema.Literal("write"),
    entry: Schema.Struct({
      kind: Schema.String,
      data: Schema.optionalKey(Schema.MutableJson),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("continue"),
  }),
]) satisfies Schema.Schema<SubmissionDraft>;

const EntriesQuery = Schema.Struct({
  limit: Schema.optionalKey(
    Schema.NumberFromString.pipe(
      Schema.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1000)),
    ),
  ),
});

interface ErrorBody {
  readonly error: string;
  readonly message: string;
}

interface AcceptedBody {
  readonly id: number;
  readonly conversationId: number;
}

interface SettledBody {
  readonly conversationId: number;
  readonly submission: SettledSubmissionRecord;
}

type ResponseBody = ErrorBody | AcceptedBody | SettledBody | ReadonlyArray<EntryRecord> | Wake;

/** The failures a request against an open handle can report; the rest are construction-time. */
type RequestFailure = AgentRequestError | AgentStartError;

const json = (body: ResponseBody, status: number): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(body, { status });

const invalidRequest = (message: string): HttpServerResponse.HttpServerResponse =>
  json({ error: "InvalidRequest", message }, 400);

const agentUnavailable = (error: RequestFailure): HttpServerResponse.HttpServerResponse =>
  json({ error: error._tag, message: error.message }, 503);

const respond = <A, R>(
  decode: Effect.Effect<A, Schema.SchemaError | HttpServerError.HttpServerError, R>,
  run: (input: A) => Effect.Effect<HttpServerResponse.HttpServerResponse, RequestFailure, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  Effect.gen(function* () {
    const input = yield* decode;

    return yield* run(input);
  }).pipe(
    Effect.catchTags({
      SchemaError: (error) => Effect.succeed(error.message).pipe(Effect.map(invalidRequest)),
      HttpServerError: (error) => Effect.succeed(error.message).pipe(Effect.map(invalidRequest)),
      AgentRequestError: (error) => Effect.succeed(error).pipe(Effect.map(agentUnavailable)),
      AgentStartError: (error) => Effect.succeed(error).pipe(Effect.map(agentUnavailable)),
    }),
  );

// Routes close over the handle, so `agentHttp` builds the route layer per handle
// rather than sharing mutable route state.
const routes = (agent: AgentHandle) => [
  HttpRouter.route(
    "POST",
    "/submit",
    respond(HttpServerRequest.schemaBodyJson(SubmissionDraftBody), (draft) =>
      Effect.map(agent.submit(draft), (submission) =>
        json({ id: submission.id, conversationId: agent.conversationId }, 202),
      ),
    ),
  ),
  HttpRouter.route(
    "POST",
    "/submit-and-wait",
    respond(HttpServerRequest.schemaBodyJson(SubmissionDraftBody), (draft) =>
      Effect.gen(function* () {
        const submission = yield* agent.submit(draft);
        const settled = yield* agent.wait(submission);

        return json({ conversationId: agent.conversationId, submission: settled }, 200);
      }),
    ),
  ),
  HttpRouter.route(
    "GET",
    "/entries",
    respond(HttpRouter.schemaParams(EntriesQuery), (query) =>
      Effect.map(agent.entries(query.limit ?? 50), (entries) => json(entries, 200)),
    ),
  ),
  HttpRouter.route(
    "POST",
    "/resume",
    respond(Effect.void, () => Effect.map(agent.resume, () => HttpServerResponse.empty())),
  ),
  HttpRouter.route(
    "GET",
    "/wake",
    respond(Effect.void, () => Effect.map(agent.wake, (wake) => json(wake, 200))),
  ),
];

/**
 * The HTTP surface of one agent handle.
 *
 * Routes: `POST /submit`, `POST /submit-and-wait`, `GET /entries`, `POST
 * /resume`, and `GET /wake`. Bodies are schema-validated, and Harness failures
 * stay typed: invalid input is `400`, an unavailable agent is `503`. The layer
 * registers routes only; it owns no state beyond the handle it was built from.
 *
 * ```typescript
 * const { handler, dispose } = HttpRouter.toWebHandler(agentHttp(agent));
 * ```
 *
 * @layer
 * @requires effect/http/HttpRouter
 */
export const agentHttp = (agent: AgentHandle): Layer.Layer<never, never, HttpRouter.HttpRouter> =>
  HttpRouter.addAll(routes(agent));
