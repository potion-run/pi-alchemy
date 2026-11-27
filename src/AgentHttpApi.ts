// upstream: @alchemy.run/domain packages/domain/src/Http.ts — see docs/upstream.md; `pnpm check:upstream` tracks the pinned fingerprint.
/* oxlint-disable effecttsgo/unstable-api-usage -- effect/http-api is this module's contract: the OpenAPI document is generated from the published one-shot RPCs. effect is pinned exactly, so the adapter moves with it. */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as OpenApi from "effect/http-api/OpenApi";
import type * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import type * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as S from "effect/String";
import {
  type AgentApiGroup,
  type AgentApiOptions,
  AgentApiStreamTags,
  type AgentApiTag,
  AgentApiUnavailableReason,
  type AgentClientFailure,
  isAgentOneShotTag,
} from "./AgentApi.ts";
import { AgentApiConfigError } from "./Errors.ts";
import type { AgentHandle } from "./PiDurable.ts";

/** The published group this facade reads; re-exported so the subpath keeps the name it had. */
export type { AgentApiGroup };

// ---------------------------------------------------------------- one-shot

/**
 * The tags `agentHttpApi` can publish: every `AgentApi` call that answers once.
 * A stream has no single JSON body, so it is not a REST endpoint. The tuple
 * stays literal because `pathsOf` and `successStatusOf` are exhaustive over it
 * and `AgentHttpApiTag` is derived from it; `test/AgentHttpApi.test.ts` pins it
 * to the shared one-shot set.
 */
export const AgentHttpApiTags = [
  "Submit",
  "CreateConversation",
  "ForkConversation",
  "Submission.status",
  "Submission.wait",
  "Agent.get",
  "Conversation.configure",
  "Entries.list",
  "Conversations.list",
] as const;

export type AgentHttpApiTag = (typeof AgentHttpApiTags)[number];

/** The path of each one-shot call, relative to the facade's base path. */
const pathsOf: Record<AgentHttpApiTag, `/${string}`> = {
  Submit: "/submit",
  CreateConversation: "/conversations/create",
  ForkConversation: "/conversations/fork",
  "Submission.status": "/submissions/status",
  "Submission.wait": "/submissions/wait",
  "Agent.get": "/agent/get",
  "Conversation.configure": "/conversations/configure",
  "Entries.list": "/entries/list",
  "Conversations.list": "/conversations/list",
};

/** The success status of each one-shot call. */
const successStatusOf: Record<AgentHttpApiTag, number> = {
  Submit: 202,
  CreateConversation: 201,
  ForkConversation: 201,
  "Submission.status": 200,
  "Submission.wait": 200,
  "Agent.get": 200,
  "Conversation.configure": 200,
  "Entries.list": 200,
  "Conversations.list": 200,
};

/**
 * Narrow a validated tag to the tuple `pathsOf` and `successStatusOf` are
 * exhaustive over. `AgentOneShotTags` decides what a one-shot call is; this
 * only maps a tag the facade publishes.
 */
const isPublishedTag = (tag: string): tag is AgentHttpApiTag =>
  Arr.some(AgentHttpApiTags, (published) => published === tag);

/** The shared live reads, so a new one is refused without restating the set here. */
const streamTags: ReadonlySet<string> = new Set(AgentApiStreamTags);

/** The body of a failed call. `error` is the `AgentApiError` reason. */
interface ErrorBody extends Schema.JsonObject {
  readonly error: string;
  readonly message: string;
}

/** The flat in-process client called with a runtime tag and an already-decoded payload. */
type FlatCall = (
  tag: string,
  // oxlint-disable-next-line enfect/prefer-option-over-null -- the flat RPC client's own payload parameter is `undefined` for a no-body call; `Option` would not match its signature.
  payload: Schema.Json | undefined,
  options: { readonly headers: Headers.Headers },
) => Effect.Effect<Schema.Json, AgentClientFailure>;

type RouteFailure = AgentClientFailure | Schema.SchemaError | HttpServerError.HttpServerError;

const json = (body: Schema.Json, status: number): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(body, { status });

/**
 * Map an `AgentApiError` reason to its HTTP status. The mapping is deliberately
 * small and documented in the module comment: a deployment can route on these
 * statuses without parsing the body.
 */
const statusOf = (reason: string): number => {
  const normalized = S.toLowerCase(reason);

  if (S.includes("unauthorized")(normalized)) return 401;

  if (S.includes("notfound")(normalized) || S.includes("mismatch")(normalized)) return 404;

  if (S.includes("conflict")(normalized)) return 409;

  if (reason === "AgentApiDefect") return 500;

  if (
    reason === "AgentStartError" ||
    reason === "SubmissionWaitClosed" ||
    reason === AgentApiUnavailableReason
  )
    return 503;

  // An AgentRequestError names something this host cannot serve, such as an
  // unknown conversation; the request is refused rather than the server faulting.
  return 400;
};

/** A middleware's typed refusal, read off the error it failed with. */
interface Refusal {
  readonly tag: string;
  readonly message: string;
}

/**
 * Read a `Schema.TaggedError` the middleware or a served Api reported. The
 * facade's own errors are `AgentApiError`; anything else typed is encoded as
 * `{ error: _tag, message }` with the status its tag names.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the failure comes from the RPC client's erased error channel; `refusalOf` is the parse that turns it into `Refusal`.
const refusalOf = (error: unknown): Option.Option<Refusal> => {
  if (!Predicate.isObject(error) || !Predicate.hasProperty(error, "_tag")) return Option.none();

  if (!Schema.is(Schema.String)(error._tag)) return Option.none();

  const reported =
    Predicate.hasProperty(error, "message") && Schema.is(Schema.String)(error.message)
      ? error.message
      : "";

  const message =
    reported === ""
      ? "The call was refused. Fix: check the request's credentials and payload."
      : reported;

  return Option.some({ tag: error._tag, message });
};

const respondFailure = (
  error: RouteFailure,
): Effect.Effect<HttpServerResponse.HttpServerResponse> => Effect.sync(() => errorResponse(error));

const errorResponse = (error: RouteFailure): HttpServerResponse.HttpServerResponse => {
  if (Predicate.isTagged(error, "AgentApiError")) {
    const body: ErrorBody = { error: error.reason, message: error.message };

    return json(body, statusOf(error.reason));
  }

  if (Predicate.isTagged(error, "SchemaError")) {
    return json({ error: "InvalidRequest", message: error.message } satisfies ErrorBody, 400);
  }

  const refusal = refusalOf(error);

  if (Option.isSome(refusal)) {
    return json(
      { error: refusal.value.tag, message: refusal.value.message },
      statusOf(refusal.value.tag),
    );
  }

  return json({ error: "UnknownFailure", message: String(error) } satisfies ErrorBody, 500);
};

const configError = (message: string): AgentApiConfigError =>
  AgentApiConfigError.make({ message, cause: new Error(message) });

const oneShotNames = (group: AgentApiGroup): ReadonlyArray<string> =>
  Arr.filter(Arr.fromIterable(group.requests.keys()), isAgentOneShotTag);

const validOneShotList = (group: AgentApiGroup): string =>
  Arr.join(
    Arr.map(oneShotNames(group), (name) => `"${name}"`),
    ", ",
  );

const publishedOf = (
  group: AgentApiGroup,
  expose: ReadonlyArray<string>,
): ReadonlyArray<AgentHttpApiTag> => {
  const known = new Set(group.requests.keys());
  const oneShot = new Set<string>(oneShotNames(group));

  const valid = validOneShotList(group);

  for (const tag of expose) {
    if (streamTags.has(tag)) {
      throw configError(
        `The agent HTTP facade cannot publish "${tag}". It is a live read, and \`agentHttpApi\` publishes one-shot calls only; a stream has no single JSON body. Fix: use \`AgentApi.client\` for live reads, or expose one of ${valid}.`,
      );
    }

    if (!known.has(tag) || !oneShot.has(tag)) {
      throw configError(
        `The agent HTTP facade cannot expose "${tag}". It is not a one-shot call in the supplied group. Fix: expose one of ${valid}.`,
      );
    }
  }

  return Arr.dedupe(Arr.filter(expose, isPublishedTag));
};

/** A dynamically assembled group builder: the endpoint identifiers are runtime values. */
interface MutableApiGroup {
  readonly requests: ReadonlyMap<string, Rpc.AnyWithProps>;
  add: (...endpoints: ReadonlyArray<object>) => MutableApiGroup;
}

/** The mutable option bag the in-process client reads; its fields are added one at a time. */
interface MutableAgentApiOptions {
  provide?: Layer.Layer<never, never, never>;
  tracing?: Exclude<AgentApiOptions["tracing"], undefined>;
}

const asMutableGroup = <A>(group: A): A & MutableApiGroup =>
  // SAFETY: `HttpApiGroup.make` returns a group whose `add` and `requests` are exactly this surface; only its erased endpoint union differs.
  group as A & MutableApiGroup;

const asFlatCall = <A>(client: A): A & FlatCall =>
  // SAFETY: the flat `AgentRpcClient` and `FlatCall` are the same call function; only the literal tag union is widened to a runtime string.
  client as A & FlatCall;

const asDecoder = <A>(schema: A): A & Schema.ConstraintDecoder<Schema.Json, never> =>
  // SAFETY: every AgentApi payload schema is a plain JSON codec with no decoding services; `AnyWithProps` only widens the static type.
  schema as A & Schema.ConstraintDecoder<Schema.Json, never>;

const asEncoder = <A>(schema: A): A & Schema.ConstraintEncoder<unknown, never> =>
  // SAFETY: every AgentApi success schema is a plain JSON codec with no encoding services; `AnyWithProps` only widens the static type.
  schema as A & Schema.ConstraintEncoder<unknown, never>;

// ------------------------------------------------------------------ module

export interface AgentHttpApiOptions<R = never> {
  /** The open agent whose conversation the facade serves. */
  readonly agent: AgentHandle;
  /** The one-shot calls to publish. Nothing is published unless it is named. */
  readonly expose: ReadonlyArray<AgentApiTag>;
  /** The base path every endpoint hangs from. Default: `/api/agent`. */
  readonly path?: string;
  /** Forwarded to the in-process `AgentApi` server: the middleware and context every call needs. */
  readonly provide?: Layer.Layer<R, never, never>;
  /** Forwarded to the in-process `AgentApi` server. */
  readonly tracing?: AgentApiOptions["tracing"];
}

/** What a Worker or an Effect server needs: the web handler, its OpenAPI document, and its shutdown. */
export interface AgentHttpApiSurface {
  readonly handler: (request: Request) => Promise<Response>;
  readonly document: OpenApi.OpenAPISpec;
  readonly dispose: () => Promise<void>;
}

const jsonErrorSchema = {
  type: "object",
  properties: {
    error: { type: "string" },
    message: { type: "string" },
  },
  required: ["error", "message"],
};

const errorResponses: ReadonlyArray<readonly [number, string]> = [
  [400, "The request names something this host cannot serve."],
  [401, "The caller was refused by the Api's middleware."],
  [404, "A named conversation or submission was not found."],
  [409, "A commandId was reused for another command."],
  [500, "The agent handler failed unexpectedly."],
  [503, "The agent Harness is not available."],
];

/**
 * Publish an `AgentApi` or `AgentApi.subset` as a plain JSON HTTP API, with an
 * OpenAPI document, for a client that should not implement RPC framing.
 *
 * | Call                     | Method and path                 | Success |
 * | ------------------------ | ------------------------------- | ------- |
 * | `Submit`                 | `POST /submit`                  | `202`   |
 * | `CreateConversation`     | `POST /conversations/create`    | `201`   |
 * | `ForkConversation`       | `POST /conversations/fork`      | `201`   |
 * | `Submission.status`      | `POST /submissions/status`      | `200`   |
 * | `Submission.wait`        | `POST /submissions/wait`        | `200`   |
 * | `Agent.get`              | `POST /agent/get`               | `200`   |
 * | `Conversation.configure` | `POST /conversations/configure` | `200`   |
 * | `Entries.list`           | `POST /entries/list`            | `200`   |
 * | `Conversations.list`     | `POST /conversations/list`      | `200`   |
 *
 * The request body is the RPC payload, the success body is the RPC success
 * schema's encoded JSON, and a failure is `{ error, message }` where `error` is
 * the `AgentApiError`'s `reason`. The status is `401` for a reason naming
 * `Unauthorized`, `404` for `NotFound` or `Mismatch`, `409` for `Conflict`,
 * `500` for `AgentApiDefect`, `503` for `AgentStartError`,
 * `SubmissionWaitClosed`, or `AgentApiUnavailable`, and `400` for every other
 * typed failure (including an unknown conversation, whose reason is
 * `AgentRequestError`).
 *
 * Every call goes through the agent's own in-process RPC handlers, so the
 * Api's middleware sees the HTTP request's headers before a handler runs, and
 * its refusal is the same typed failure with the same status. A live read
 * (`Conversation.watch`, `Activity.watch`, `Conversations.watch`) is rejected at
 * construction: this facade is for one-shot calls.
 *
 * The handler is self-contained; `dispose` closes its router and runtime.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the Api and its options are the whole input; a pipeable form would pick one of the two arbitrarily.
export const agentHttpApi = <R = never>(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the facade takes an Api class of any group; it reads only the group and the in-process client, both parsed above.
  publishedApi: unknown,
  options: AgentHttpApiOptions<R>,
): AgentHttpApiSurface => {
  // SAFETY: the caller passes the Api class this facade publishes; the facade reads only its group and its in-process client.
  const chosen = publishedApi as {
    readonly group: AgentApiGroup;
    readonly clientInProcess: (
      agent: AgentHandle,
      options?: AgentApiOptions,
    ) => Effect.Effect<FlatCall, never, Scope.Scope>;
  };

  const group = chosen.group;
  const agent = options.agent;
  const published = publishedOf(group, options.expose);
  const base = S.replace(/\/$/, "")(options.path ?? "/api/agent");

  const declared = Arr.map(published, (tag) => {
    // SAFETY: every published tag was checked against `group.requests`, so the map holds an RPC for it.
    const rpc = group.requests.get(tag) as Rpc.AnyWithProps;

    // SAFETY: every `pathsOf` value starts with `/` and `base` is a path prefix, which is exactly `PathInput`'s shape.
    const path = `${base}${pathsOf[tag]}` as HttpRouter.PathInput;

    return { tag, path, rpc };
  });

  const mutableOptions: MutableAgentApiOptions = {};

  if (options.provide !== undefined) {
    // SAFETY: the layer's services are read from the caller's context; the erased type only names the requirement the in-process client satisfies.
    const provided = options.provide as Layer.Layer<never, never, never>;

    mutableOptions.provide = provided;
  }

  if (options.tracing !== undefined) mutableOptions.tracing = options.tracing;

  const routeFor = (tag: AgentHttpApiTag, path: HttpRouter.PathInput, rpc: Rpc.AnyWithProps) =>
    HttpRouter.route(
      "POST",
      path,
      Effect.scoped(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;

          // oxlint-disable-next-line anti-slop-effect/no-manual-tag-comparison -- this compares a SchemaAST representation tag (`Void`), not an Effect tagged value.
          const hasPayload = rpc.payloadSchema.ast._tag !== "Void";

          const payload = hasPayload
            ? yield* asDecoder(rpc.payloadSchema).pipe(HttpServerRequest.schemaBodyJson)
            : undefined;

          const client = yield* chosen.clientInProcess(agent, mutableOptions);

          const call = asFlatCall(client);

          const value = yield* call(tag, payload, { headers: request.headers });

          const encoded = yield* Schema.encodeEffect(asEncoder(rpc.successSchema))(value);

          // SAFETY: the success schema encodes to JSON, which is exactly what `jsonUnsafe` writes.
          return json(encoded as Schema.Json, successStatusOf[tag]);
        }),
      ).pipe(Effect.catch(respondFailure)),
    );

  const routes = Arr.map(declared, ({ tag, path, rpc }) => routeFor(tag, path, rpc));

  const web = HttpRouter.toWebHandler(HttpRouter.addAll(routes), { disableLogger: true });

  // The OpenAPI document needs endpoint declarations, not routes; build the
  // same list once more as `HttpApi` values so `OpenApi.fromApi` owns the
  // request and success schemas.
  const endpoints = Arr.map(declared, ({ tag, path, rpc }) => {
    // oxlint-disable-next-line anti-slop-effect/no-manual-tag-comparison -- this compares a SchemaAST representation tag (`Void`), not an Effect tagged value.
    const hasPayload = rpc.payloadSchema.ast._tag !== "Void";

    return hasPayload
      ? HttpApiEndpoint.post(tag, path, {
          payload: rpc.payloadSchema,
          success: rpc.successSchema,
        })
      : HttpApiEndpoint.post(tag, path, { success: rpc.successSchema });
  });

  const httpGroup = asMutableGroup(HttpApiGroup.make("AgentHttpApi")).add(...endpoints);

  // SAFETY: `httpGroup` was built by `HttpApiGroup.make` and `.add`; the erased endpoint union is a type-level detail.
  const api = HttpApi.make("AgentHttpApi").add(httpGroup as never);

  const document = OpenApi.fromApi(api);

  // The handler returns its own error responses, so the endpoint declarations
  // carry only success; the document still advertises every status the mapper
  // can produce, which is what a non-Effect client reads.
  for (const path of Rec.values(document.paths)) {
    const operation = path.post;

    if (operation === undefined) continue;

    for (const [status, description] of errorResponses) {
      operation.responses[status] = {
        description,
        content: { "application/json": { schema: jsonErrorSchema } },
      };
    }
  }

  return {
    handler: web.handler,
    document,
    dispose: () => Promise.resolve(web.dispose()).then(() => undefined),
  };
};
