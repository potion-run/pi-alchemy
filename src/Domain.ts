// upstream: @alchemy.run/domain packages/domain/src/Ai.ts — see docs/upstream.md; `pnpm check:upstream` tracks the pinned fingerprint.
/* oxlint-disable effecttsgo/unstable-api-usage -- effect/ai is this bridge's contract; the API is unstable upstream, and this package pins effect exactly so the adapter moves with it. */
import {
  createRegistry,
  defineExtension,
  defineTool,
  type HarnessOptions,
  type Registry as DurableRegistry,
  type RegistrySnapshot,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type * as Tool from "effect/ai/Tool";
import type * as Toolkit from "effect/ai/Toolkit";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as JsonSchema from "effect/JsonSchema";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import { AgentToolkitError } from "./Errors.ts";
import { messageOf } from "./Message.ts";

type ToolkitTools = Record<string, Tool.Any>;

/** Every service `handle` can ask for, across the toolkit's tools. */
type HandlerServicesOf<T extends ToolkitTools> = Tool.HandlerServices<T[keyof T & string]>;

/**
 * Anything shaped like domain's `Ai.toToolkit` result: the tools, and the
 * Layer that answers them.
 *
 * `T` is the toolkit's tool record and `R` what its Layer still needs — a
 * hosted Domain, its middleware. The bridge's own layer needs the same `R`, so
 * the caller provides both where the agent process is built.
 */
export interface ToolkitInput<R = never, T extends ToolkitTools = ToolkitTools> {
  /** `@alchemy.run/domain`'s `Ai.toToolkit(api, { expose }).toolkit`, or any Effect AI toolkit. */
  readonly toolkit: Toolkit.Toolkit<T>;
  /** The handlers of {@link toolkit}: domain's `Ai.toToolkit(...).layer`. */
  readonly layer: Layer.Layer<Tool.HandlersFor<T>, never, R>;
  /** Install into this registry instead of a fresh one; a tool name already present there fails. */
  readonly registry?: DurableRegistry;
  /** The extension these tools install under. Default: `"toolkit"`. */
  readonly name?: string;
}

/** pi-durable tools for a toolkit's tools, and the Layer that keeps their handlers alive. */
export interface ToolkitBridge<R = never> {
  /** Hand this to `PiDurable({ registry })`: one tool per exposed toolkit tool. */
  readonly registry: HarnessOptions["registry"];
  /**
   * Builds the toolkit's handlers once and keeps them for the layer's
   * lifetime. Provide it where the agent runs:
   * `Effect.provide(bridge.layer)`.
   */
  readonly layer: Layer.Layer<never, never, R>;
}

export { AgentToolkitError };

const isJson = Schema.is(Schema.Json);

const isString = Schema.is(Schema.String);

/** `Schema.fromJsonString` encodes JSON to text; a value typed `Schema.Json` always encodes. */
// oxlint-disable-next-line effecttsgo/schema-sync -- `Schema.Json` encodes to text as a total function: no failure and no service to compose through Effect.
const jsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

/** What a model reads for a JSON result: a string as it is, anything else as JSON. */
const textOf = (value: Schema.Json): string => (isString(value) ? value : jsonString(value));

/**
 * JSON Schema for the encoded side of an Effect schema, with its definitions
 * under `$defs` so pi-durable's validator resolves them.
 */
const jsonSchemaOf = (schema: Schema.Constraint): JsonSchema.JsonSchema => {
  const document = Schema.toJsonSchemaDocument(schema);

  return Record.keys(document.definitions).length === 0
    ? document.schema
    : { ...document.schema, $defs: document.definitions };
};

const errorResult = (message: string): ToolExecutionResult => ({
  isError: true,
  output: [{ type: "text", text: message }],
  diagnostics: [{ severity: "error", message }],
});

const toolkitError = (message: string, cause: unknown): AgentToolkitError =>
  AgentToolkitError.make({ message, cause });

/**
 * The handler result mapped onto pi-durable's channels: the encoded success or
 * failure as the model's text, and a failure of the toolkit's as an error
 * result rather than a thrown one, so the model can act on it.
 */
const resultOf = <T extends Tool.Any>(
  name: string,
  result: Option.Option<Tool.HandlerResult<T>>,
): ToolExecutionResult => {
  if (Option.isNone(result)) {
    return errorResult(
      `Tool ${name} returned no final result. Fix: make the toolkit's handler return a value instead of only preliminary results.`,
    );
  }

  const final = result.value;

  if (!isJson(final.encodedResult)) {
    return errorResult(
      `Tool ${name} returned a value that is not JSON. Fix: give the tool a success and failure schema whose encoded form is JSON, such as \`Schema.Struct\`.`,
    );
  }

  const text = textOf(final.encodedResult);

  return final.isFailure ? errorResult(text) : { output: [{ type: "text", text }] };
};

/** Run one tool through the toolkit, taking its final handler result. */
const answer = <T extends ToolkitTools>(
  handlers: Toolkit.WithHandler<T>,
  name: keyof T & string,
  params: Schema.Json,
) =>
  Effect.gen(function* () {
    const stream = yield* handlers.handle(name, params);

    return yield* Stream.runLast(Stream.filter(stream, (result) => !result.preliminary));
  });

/** How one bridge names itself in the errors and fixes both bridges share. */
interface BridgeSurface {
  /** The bridge's subject in an install error: `RPC group` or `toolkit`. */
  readonly noun: string;
  /** What an unprovided layer leaves absent: a `client` or `handlers`. */
  readonly absent: string;
  /** Whose layer the caller forgot, as the sentence's subject: `RPC bridge's` or `toolkit's`. */
  readonly owner: string;
  /** The extension-name fix, naming this bridge's call. */
  readonly nameFix: string;
  /** The duplicate-tool-name fix. */
  readonly duplicateFix: string;
  /** The unprovided-layer fix, naming this bridge's call. */
  readonly layerFix: string;
}

/** A registry resolved from the caller's optional one, and the snapshot the install checks ran against. */
interface Install {
  readonly registry: DurableRegistry;
  readonly installed: RegistrySnapshot;
}

/**
 * The installed-name checks both bridges run before adding one tool: the
 * extension name must be free, the tools must be uniquely named, and none may
 * shadow an installed tool.
 */
const beginInstall = (
  name: string,
  // oxlint-disable-next-line enfect/prefer-option-over-null -- `registry` is the bridge input's own optional field; an absent one means "install into a fresh registry", so `undefined` is the caller's contract rather than an absence this helper invents.
  registry: DurableRegistry | undefined,
  toolNames: ReadonlyArray<string>,
  surface: BridgeSurface,
): Install => {
  const resolved = registry ?? createRegistry();
  const installed = resolved.snapshot();

  if (installed.extension(name) !== undefined) {
    throw toolkitError(
      `The ${surface.noun} cannot install extension "${name}". The registry already has an extension with that name, and installing it would replace that extension. Fix: ${surface.nameFix}`,
      name,
    );
  }

  const duplicate = Array.findFirst(
    toolNames,
    (toolName, index) => toolNames.indexOf(toolName) !== index,
  );

  if (Option.isSome(duplicate)) {
    throw toolkitError(
      `The ${surface.noun} cannot install two tools named "${duplicate.value}". A pi-durable registry resolves a tool by unique name. Fix: ${surface.duplicateFix}`,
      duplicate.value,
    );
  }

  const installedNames = new Set(Array.map(installed.tools(), (entry) => entry.tool.name));
  const collision = Array.findFirst(toolNames, (toolName) => installedNames.has(toolName));

  if (Option.isSome(collision)) {
    throw toolkitError(
      `The ${surface.noun} cannot install tool "${collision.value}". A tool with that name is already installed in the registry, and installing this one would shadow it. Fix: install into a fresh registry (the default), or rename the conflicting tool.`,
      collision.value,
    );
  }

  return { registry: resolved, installed };
};

/** A bridge's layer, and the answer it publishes while it is built. */
interface ReadyLayer<R, A> {
  readonly layer: Layer.Layer<never, never, R>;
  /** The published answer: absent before the layer builds and after it closes. */
  readonly ready: () => Option.Option<A>;
}

/**
 * The bridge's layer: `build` runs once and its value answers every tool call,
 * and the finalizer clears it so a call after the layer closes fails loudly
 * instead of reaching a dead client or handler set.
 */
const readyLayer = <R, A>(build: Effect.Effect<A, never, R>): ReadyLayer<R, A> => {
  let ready = Option.none<A>();

  const layer = Layer.effectDiscard(
    Effect.gen(function* () {
      const running = yield* build;

      yield* Effect.sync(() => {
        ready = Option.some(running);
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          ready = Option.filter(ready, (current) => current !== running);
        }),
      );
    }),
  );

  return { layer, ready: () => ready };
};

/** The result for arguments pi-durable's validator should already have rejected. */
const notJsonResult = (toolName: string): ToolExecutionResult =>
  errorResult(
    `Tool ${toolName} received arguments that are not JSON. pi-durable validates arguments before calling a tool, so the call is malformed. Fix: call the tool with a JSON object.`,
  );

/** The failure for a call that arrives before the bridge's layer published its answer. */
const noLayerError = (toolName: string, surface: BridgeSurface): AgentToolkitError =>
  toolkitError(
    `Tool ${toolName} has ${surface.absent}. The ${surface.owner} layer was never provided, so nothing answers its calls. Fix: ${surface.layerFix}`,
    toolName,
  );

const rpcSurface: BridgeSurface = {
  noun: "RPC group",
  absent: "no client",
  owner: "RPC bridge's",
  nameFix:
    'pass a different name, as in `Registry.fromRpcGroup({ apiName, group, client, name: "other" })`.',
  duplicateFix: "pass a `toolName` that distinguishes the two tags.",
  layerFix:
    "provide the bridge's layer where the agent runs, as in `Effect.provide(Registry.fromRpcGroup(input).layer)`.",
};

const toolkitSurface: BridgeSurface = {
  noun: "toolkit",
  absent: "no handlers",
  owner: "toolkit's",
  nameFix:
    'pass a different name, as in `Registry.fromToolkit({ toolkit, layer, name: "other" })`.',
  duplicateFix: "give each `effect/ai` tool a unique name before `Registry.fromToolkit`.",
  layerFix:
    "provide the bridge's layer where the agent runs, as in `Effect.provide(Registry.fromToolkit(input).layer)`.",
};

/**
 * pi-durable registry entries for an Effect AI toolkit's tools: one tool per
 * exposed call, named, described, and schema'd as the toolkit defines it, whose
 * handler runs through the toolkit's own Layer.
 *
 * Deliberate exposure stays the caller's: domain's `toToolkit({ expose })`
 * already filters, and the bridge exposes exactly the tools the toolkit holds.
 */

/** A flat RPC client: `(tag, payload)` returns the call's effect or stream. */
export type RpcFlat<Rpcs extends Rpc.Any = Rpc.Any> = (
  tag: Rpc.Tag<Rpcs>,
  payload: never,
) => object;

/**
 * An RPC group plus a client for it, rather than a toolkit.
 *
 * Use this when the agent runs in its own process and the domain (or another
 * Api) is reached over the network: `Registry.fromToolkit` builds a toolkit's
 * handlers in the agent's process, so the domain's hosted service must live
 * there too. A flat client from `RpcClient.make(group, { flatten: true })`
 * works from anywhere.
 *
 * `expose` names the RPC tags to publish; nothing is exposed unless listed, so
 * a call the Api later adds never reaches an agent by accident.
 */
export interface RpcToolkitInput<R = never, Rpcs extends Rpc.Any = Rpc.Any> {
  /** The Api's name, the prefix of every tool name (`BankApi`). */
  readonly apiName: string;
  /** The Api's RPC group (`CustomerApi.group`), or any `RpcGroup`. */
  readonly group: RpcGroup.RpcGroup<Rpcs>;
  /** The connected client, usually `RpcClient.make(group, { flatten: true })` with its protocol provided. */
  readonly client: Effect.Effect<RpcFlat<Rpcs>, never, R>;
  /** The tags of the calls to publish. @default [] */
  readonly expose?: ReadonlyArray<string>;
  /** Install into this registry instead of a fresh one; a tool name already present there fails. */
  readonly registry?: DurableRegistry;
  /** The extension these tools install under. Default: `"rpc"`. */
  readonly name?: string;
  /** The model-facing description of one tag. Default: a sentence naming the call. */
  readonly describe?: (tag: string) => string;
  /** Override a tool's name. Default: `<apiName>_<tag with . as _>`. */
  readonly toolName?: (tag: string) => string;
}

const unsafeToolName = /[^A-Za-z0-9_-]/g;

const rpcToolName = (api: string, tag: string, custom?: (tag: string) => string): string => {
  const name =
    custom === undefined ? `${api}_${Array.join(Str.split(tag, "."), "_")}` : custom(tag);

  return Str.replace(unsafeToolName, "_")(name);
};

const isVoidSchema = (schema: Schema.Top): boolean => SchemaAST.isVoid(schema.ast);

type JsonCodec = Schema.Codec<unknown, unknown, never, never>;

const codecOf = (schema: Schema.Top): JsonCodec => {
  // SAFETY: the RPC payload, success, and error schemas are total codecs; the generic `Rpc` type erases their service channels.
  const codec = schema as Schema.Codec<unknown, unknown, never, never>;

  // SAFETY: `toCodecJson` preserves the schema's type and only adds the JSON codec, whose services are `never`.
  return Schema.toCodecJson(codec) as JsonCodec;
};

const payloadOf = (rpc: Rpc.AnyWithProps, args: Schema.Json): Option.Option<Schema.Json> => {
  if (isVoidSchema(rpc.payloadSchema)) return Option.none();

  // oxlint-disable-next-line effecttsgo/schema-sync -- the arguments are already JSON from pi-durable's validator; this is the Api's own codec, and a decode failure is reported as the tool's error result.
  const decoded = Schema.decodeSync(codecOf(rpc.payloadSchema))(args);

  // SAFETY: the RPC payload schema's encoded side is JSON; `args` was already JSON and the codec round-trips it.
  return Option.some(decoded as Schema.Json);
};

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the RPC result is erased by the group's schema; this is the boundary that encodes it with that schema.
const encodedOf = (schema: Schema.Top, value: unknown): Schema.Json => {
  // oxlint-disable-next-line effecttsgo/schema-sync -- the value came back from the Api's own codec; encoding a void or never result is the only fallible step, and it is caught by the caller.
  const encoded = Schema.encodeSync(codecOf(schema))(value);

  return isJson(encoded) ? encoded : null;
};

const castRpc = (rpc: Rpc.Any): Rpc.AnyWithProps =>
  // SAFETY: `RpcGroup.requests` stores `AnyWithProps`; its read type is the narrower `Any`.
  rpc as Rpc.AnyWithProps;

const rpcBridge = <R = never, Rpcs extends Rpc.Any = Rpc.Any>(
  input: RpcToolkitInput<R, Rpcs>,
): ToolkitBridge<R> => {
  const name = input.name ?? "rpc";

  const exposed = new Set(input.expose ?? []);

  const requests = Array.filter(
    Array.map(globalThis.Array.from(input.group.requests.values()), castRpc),
    (rpc) => !RpcSchema.isStreamSchema(rpc.successSchema),
  );

  const unexposed = Array.filter(
    Array.fromIterable(exposed),
    (tag) => !Array.some(requests, (rpc) => rpc._tag === tag),
  );

  if (unexposed.length > 0) {
    throw toolkitError(
      `The RPC group cannot expose ${Array.join(
        Array.map(unexposed, (tag) => `"${tag}"`),
        ", ",
      )}. Every exposed name must be a one-shot RPC of the group, and a stream RPC is not a tool. Fix: list only the tags in \`group.requests\` whose success is not a stream.`,
      Array.join(unexposed, ", "),
    );
  }

  const selected = Array.filter(requests, (rpc) => exposed.has(rpc._tag));

  const toolNames = Array.map(selected, (rpc) =>
    rpcToolName(input.apiName, rpc._tag, input.toolName),
  );

  const { registry } = beginInstall(name, input.registry, toolNames, rpcSurface);

  const tooLong = Array.findFirst(toolNames, (toolName) => toolName.length > 64);

  if (Option.isSome(tooLong)) {
    throw toolkitError(
      `The RPC group cannot install tool "${tooLong.value}". Model providers accept tool names of at most 64 characters. Fix: pass a shorter \`toolName\` or a shorter \`apiName\`.`,
      tooLong.value,
    );
  }

  const { layer, ready } = readyLayer(
    Effect.gen(function* () {
      const ambient = yield* Effect.context<R>();
      const client = yield* input.client;

      return { client, services: Context.makeUnsafe<never>(ambient.mapUnsafe) };
    }),
  );

  const tools = Array.map(selected, (rpc) => {
    const toolName = rpcToolName(input.apiName, rpc._tag, input.toolName);
    const voidPayload = isVoidSchema(rpc.payloadSchema);

    return defineTool({
      name: toolName,
      description: input.describe?.(rpc._tag) ?? `Call the ${rpc._tag} call.`,
      parameters: voidPayload
        ? { type: "object", properties: {} }
        : jsonSchemaOf(rpc.payloadSchema),
      execute: (args) => {
        const running = Option.getOrUndefined(ready());

        if (running === undefined) {
          throw noLayerError(toolName, rpcSurface);
        }

        if (!isJson(args)) {
          return Promise.resolve(notJsonResult(toolName));
        }

        let payload = Option.none<Schema.Json>();

        try {
          payload = payloadOf(rpc, args);
        } catch (cause) {
          return Promise.resolve(
            errorResult(
              `Tool ${toolName} received arguments the Api does not accept. Fix: match the call's payload schema. Cause: ${messageOf(cause)}`,
            ),
          );
        }

        const call = Effect.gen(function* () {
          // SAFETY: `rpc` was read from `group.requests`, so its tag is one `Rpcs` describes.
          const tag = rpc._tag as Rpc.Tag<Rpcs>;

          // SAFETY: `payloadOf` decoded the arguments with this RPC's own payload codec; `never` is the erased boundary's way of saying the callable validates its own tag.
          const args = Option.getOrUndefined(payload) as never;

          // SAFETY: `requests` excludes every stream RPC, so this tag's client return is an Effect whose failures are transport or the Api's error.
          const call = running.client(tag, args) as Effect.Effect<
            object,
            RpcClientError.RpcClientError
          >;

          const outcome = yield* Effect.result(call);

          if (Result.isFailure(outcome)) {
            const message = yield* Effect.try({
              try: () => textOf(encodedOf(rpc.errorSchema, outcome.failure)),
              catch: (cause) => messageOf(cause),
            }).pipe(Effect.catch((reason) => Effect.succeed(reason)));

            return errorResult(message);
          }

          return {
            output: [
              {
                type: "text" as const,
                text: textOf(encodedOf(rpc.successSchema, outcome.success)),
              },
            ],
          };
        });

        // SAFETY: the generator only succeeds with a tool result; `runPromiseExitWith` uses the layer's captured context.
        const settled = call as Effect.Effect<ToolExecutionResult>;

        return Effect.runPromiseExitWith(running.services)(settled).then((exit) =>
          Exit.isSuccess(exit)
            ? exit.value
            : errorResult(`Tool ${toolName} failed: ${messageOf(exit.cause.pipe(Cause.squash))}`),
        );
      },
    });
  });

  registry.install(defineExtension({ name, tools }));

  return { registry, layer };
};

export const Registry = {
  fromRpcGroup: rpcBridge,
  fromToolkit: <T extends ToolkitTools, R = never>(input: ToolkitInput<R, T>): ToolkitBridge<R> => {
    const name = input.name ?? "toolkit";

    const toolNames: ReadonlyArray<string> = Array.map(
      Record.values(input.toolkit.tools),
      (tool) => tool.name,
    );

    const { registry } = beginInstall(name, input.registry, toolNames, toolkitSurface);

    const { layer, ready } = readyLayer(
      Effect.gen(function* () {
        const ambient = yield* Effect.context<R>();
        const handlers = yield* Effect.provide(input.toolkit, input.layer);
        // The layer's build context is where the toolkit's services live: its layer
        // captured them for the handlers, and a tool's request-level dependency
        // (`Tool.addDependency`) must be provided here too. `handle` names them in
        // its requirements, but a generic tool record cannot relate them to `R`, so
        // the context is restated as the services `handle` asks for.
        const services = Context.makeUnsafe<HandlerServicesOf<T>>(ambient.mapUnsafe);

        return { handlers, services };
      }),
    );

    const tools = Array.map(Record.toEntries(input.toolkit.tools), ([toolName, tool]) =>
      defineTool({
        name: tool.name,
        description: tool.description ?? `Call the ${tool.name} tool.`,
        parameters: jsonSchemaOf(tool.parametersSchema),
        execute: (args) => {
          const running = Option.getOrUndefined(ready());

          if (running === undefined) {
            throw noLayerError(tool.name, toolkitSurface);
          }

          if (!isJson(args)) {
            return Promise.resolve(notJsonResult(tool.name));
          }

          return Effect.runPromiseExitWith(running.services)(
            answer(running.handlers, toolName, args),
          ).then((exit) =>
            Exit.isSuccess(exit)
              ? resultOf(tool.name, exit.value)
              : errorResult(
                  `Tool ${tool.name} failed: ${messageOf(exit.cause.pipe(Cause.squash))}`,
                ),
          );
        },
      }),
    );

    registry.install(defineExtension({ name, tools }));

    return { registry, layer };
  },
};
