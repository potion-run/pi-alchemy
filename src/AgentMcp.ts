// upstream: @alchemy.run/domain packages/domain/src/Ai.ts — see docs/upstream.md; `pnpm check:upstream` tracks the pinned fingerprint.
/* oxlint-disable effecttsgo/unstable-api-usage -- effect/ai, effect/cli, and effect/rpc are this module's contract: MCP tools are generated from the agent's published RPC group. effect is pinned exactly, so the adapter moves with it. */
/* oxlint-disable anti-slop/no-unknown-parameters -- this module erases each call's payload and success type only after the MCP or RPC codec decoded it at the boundary; the erased shapes are what one generated tool handler has to accept. */
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as Headers from "effect/http/Headers";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record_ from "effect/Record";
import * as Result from "effect/Result";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import type * as Scope from "effect/Scope";
import * as Str from "effect/String";
import {
  AgentApiDescriptions,
  AgentApiError,
  agentCallOf,
  agentHeadersOf,
  selectedAgentCalls,
  type AgentClient,
  type AgentApiTag,
  type AgentOneShotTag,
  type AgentRpcs,
} from "./AgentApi.ts";
import { messageOf } from "./Message.ts";

/**
 * The agent's one-shot calls as MCP tools, over any protocol:
 * `agentMcp(AgentApi.clientInProcess(agent))` in process,
 * `agentMcp(AgentApi.clientHttp(url))` for a deployed Api. Live reads stay on
 * `AgentApi`'s own clients, because one MCP tool result cannot hold a stream
 * open.
 */

export interface AgentMcpOptions {
  /** The calls to give tools, by name. Nothing is exposed unless it is listed. */
  readonly expose: ReadonlyArray<AgentApiTag>;
  /** Headers each call carries, read once per call. */
  readonly headers?: Headers.Input | Effect.Effect<Headers.Input, never, never>;
  /** The prefix of each tool name. Default: `Agent`, as in `Agent_Submit`. */
  readonly name?: string;
}

export interface AgentMcpToolkit<R = never> {
  /** One tool per exposed one-shot call. */
  readonly toolkit: Toolkit.Toolkit<Record<string, Tool.Any>>;
  /** The handlers of `toolkit`, each calling the agent through its published Api. */
  readonly layer: Layer.Layer<Tool.HandlersFor<Record<string, Tool.Any>>, never, R>;
}

/** The one-shot tags: every call whose success is not a stream. */
export type { AgentOneShotTag } from "./AgentApi.ts";

/** The tool's name: `Agent_Submit`, `Agent_Entries_list`, safe for a model provider. */
const agentToolName = (prefix: string, tag: string): string =>
  Str.replace(/[^A-Za-z0-9_-]/g, "_")(`${prefix}_${tag}`);

/** Whether a schema encodes to a JSON object, as an MCP tool's output must. */
const isObjectSchema = (schema: Schema.Top): boolean => {
  const document = Schema.toJsonSchemaDocument(schema);
  const ref = document.schema.$ref;

  const key = Predicate.isString(ref)
    ? Option.getOrElse(Arr.last(Str.split(ref, "/")), () => "")
    : "";

  const root = key === "" ? document.schema : (document.definitions[key] ?? document.schema);

  return root.type === "object";
};

const isDeclaration = (schema: Schema.Top): boolean => SchemaAST.isVoid(schema.ast);

const parametersOf = (rpc: Rpc.AnyWithProps): Schema.Top =>
  isDeclaration(rpc.payloadSchema) ? Tool.EmptyParams : Schema.toCodecJson(rpc.payloadSchema);

const WRITES = new Set(["Submit", "CreateConversation", "ForkConversation"]);

const toolOf = (prefix: string, rpc: Rpc.AnyWithProps) => {
  const success = rpc.successSchema;
  const wrapped = !isObjectSchema(success);

  return {
    rpc,
    wrapped,
    tool: Tool.make(agentToolName(prefix, rpc._tag), {
      // SAFETY: `selectedAgentCalls` returned an RPC from `AgentApi.group.requests`, so its tag is a member of `AgentApiTag` and has a description.
      description: AgentApiDescriptions[rpc._tag as AgentApiTag],
      parameters: parametersOf(rpc),
      success: Schema.toCodecJson(wrapped ? Schema.Struct({ value: success }) : success),
      failure: Schema.toCodecJson(AgentApiError),
      // A rejection is a result the model can act on, not a failed generation.
      failureMode: "return",
    })
      .annotate(Tool.Readonly, !WRITES.has(rpc._tag))
      .annotate(Tool.Destructive, Predicate.isTagged(rpc, "Submit"))
      .annotate(Tool.Idempotent, !Predicate.isTagged(rpc, "Submit")),
  };
};

const transportError = (tag: string, error: unknown): AgentApiError =>
  AgentApiError.make({
    reason: "AgentMcpTransport",
    message: `The agent MCP tool for \`${tag}\` did not reach the Api. Cause: ${messageOf(error)}. Fix: check the agent host is open and, for a URL, that the endpoint answers.`,
  });

const encodedFailure = (tag: string, error: unknown): AgentApiError =>
  Schema.is(AgentApiError)(error) ? error : transportError(tag, error);

/**
 * The tool definitions and their handlers, for an agent handle or an
 * `AgentApi` URL. The handlers are built in one scoped layer, so the client
 * shares the layer's lifetime.
 */
const agentMcpToolkit = <R = never, Rpcs extends Rpc.Any = AgentRpcs>(
  source: Effect.Effect<AgentClient<Rpcs>, never, R | Scope.Scope>,
  options: AgentMcpOptions,
): AgentMcpToolkit<R> => {
  const selected = selectedAgentCalls(
    "MCP server",
    "An MCP tool returns once, so a stream tag cannot become a tool",
    options.expose,
  );

  const prefix = options.name ?? "Agent";
  const tools = Arr.map(selected, (rpc) => toolOf(prefix, rpc));

  const built: unknown = Toolkit.make(...Arr.map(tools, ({ tool }) => tool));
  // SAFETY: `Toolkit.make` keeps the exact tool record; the common type erases each tool's schema so one handler map can answer any of them.
  const toolkit = built as Toolkit.Toolkit<Record<string, Tool.Any>>;

  const layer = toolkit.toLayer(
    Effect.gen(function* () {
      const client = yield* source;

      const handlers = Arr.map(
        tools,
        ({
          tool,
          rpc,
          wrapped,
        }): readonly [string, (payload: unknown) => Effect.Effect<unknown, AgentApiError>] => [
          tool.name,
          (payload: unknown) =>
            Effect.gen(function* () {
              const headers = yield* agentHeadersOf(options.headers);

              // SAFETY: `selectedAgentCalls` admitted only one-shot RPCs, so its tag is one of `AgentOneShotTag`.
              const call = agentCallOf<Rpcs>(client, rpc._tag as AgentOneShotTag, payload, headers);

              const outcome = yield* Effect.result(call);

              if (Result.isFailure(outcome))
                return yield* encodedFailure(rpc._tag, outcome.failure);

              return wrapped ? { value: outcome.success } : outcome.success;
            }),
        ],
      );

      return Record_.fromEntries(handlers);
    }),
  );

  // SAFETY: `toolkit` and `layer` are built together above from the same tool record, which is exactly the shape this interface names.
  return { toolkit, layer } as AgentMcpToolkit<R>;
};

/**
 * MCP registrations for the agent's one-shot calls. Provide the transport
 * (`McpServer.layerHttp`) to serve them:
 *
 * A stream tag in `expose` throws `AgentApiConfigError` at construction and
 * names the one-shot calls. An `AgentApiError` comes back as an MCP tool error
 * with its encoded `{ reason, message }`, never as a thrown defect.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the connect effect names the Api the MCP server serves; a pipeable form would make it the `this`, not a value.
export const agentMcp = <R = never, Rpcs extends Rpc.Any = AgentRpcs>(
  source: Effect.Effect<AgentClient<Rpcs>, never, R | Scope.Scope>,
  options: AgentMcpOptions,
): Layer.Layer<never, never, McpServer.McpServer | Exclude<R, Scope.Scope>> => {
  const { toolkit, layer } = agentMcpToolkit<R, Rpcs>(source, options);

  // SAFETY: every handler is captured from this closure and needs no services; `McpServer.toolkit` only leaves the server in the requirements.
  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- `toolkit` is built from a mapped handler record whose services are `any`; the layer itself requires nothing.
  return McpServer.toolkit(toolkit).pipe(Layer.provide(layer));
};
