/* oxlint-disable effecttsgo/unstable-api-usage -- effect/ai is this bridge's contract; the API is unstable upstream, and this package pins effect exactly so the adapter moves with it. */
import {
  createRegistry,
  defineExtension,
  defineTool,
  type HarnessOptions,
  type Registry as DurableRegistry,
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
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AgentToolkitError } from "./Errors.ts";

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

const isError = Schema.is(Schema.instanceOf(Error));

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

/** The message of a thrown value, without throwing itself. */
const messageOf = (cause: unknown): string => {
  if (isError(cause)) return cause.message;

  if (isString(cause)) return cause;

  if (isJson(cause)) return jsonString(cause);

  return Cause.pretty(Cause.fail(cause));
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

/** The handlers and the services their layer was built with, kept for the lifetime of the bridge's layer. */
interface Ready<T extends ToolkitTools> {
  readonly handlers: Toolkit.WithHandler<T>;
  readonly services: Context.Context<HandlerServicesOf<T>>;
}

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

/**
 * pi-durable registry entries for an Effect AI toolkit's tools: one tool per
 * exposed call, named, described, and schema'd as the toolkit defines it, whose
 * handler runs through the toolkit's own Layer.
 *
 * Deliberate exposure stays the caller's: domain's `toToolkit({ expose })`
 * already filters, and the bridge exposes exactly the tools the toolkit holds.
 *
 * ```typescript
 * import * as DomainAi from "@alchemy.run/domain/Ai";
 *
 * const { registry, layer } = Registry.fromToolkit(
 *   DomainAi.toToolkit(CustomerApi, { expose: ["TransferMoney"] }),
 * );
 *
 * Effect.gen(function* () {
 *   const agent = yield* PiDurable({ models, registry });
 *   return yield* agent.entries();
 * }).pipe(Effect.provide(layer), Effect.provide(MemoryHost()));
 * ```
 */
export const Registry = {
  fromToolkit: <T extends ToolkitTools, R = never>(input: ToolkitInput<R, T>): ToolkitBridge<R> => {
    const name = input.name ?? "toolkit";
    const registry = input.registry ?? createRegistry();
    const installed = registry.snapshot();

    if (installed.extension(name) !== undefined) {
      throw toolkitError(
        `The toolkit cannot install extension "${name}". The registry already has an extension with that name, and installing it would replace that extension. Fix: pass a different name, as in \`Registry.fromToolkit({ toolkit, layer, name: "other" })\`.`,
        name,
      );
    }

    const toolNames: ReadonlyArray<string> = Array.map(
      Record.values(input.toolkit.tools),
      (tool) => tool.name,
    );

    const duplicate = Array.findFirst(
      toolNames,
      (toolName, index) => toolNames.indexOf(toolName) !== index,
    );

    if (Option.isSome(duplicate)) {
      throw toolkitError(
        `The toolkit cannot install two tools named "${duplicate.value}". A pi-durable registry resolves a tool by unique name. Fix: give each \`effect/ai\` tool a unique name before \`Registry.fromToolkit\`.`,
        duplicate.value,
      );
    }

    const installedNames = new Set(Array.map(installed.tools(), (entry) => entry.tool.name));

    const collision = Array.findFirst(toolNames, (toolName) => installedNames.has(toolName));

    if (Option.isSome(collision)) {
      throw toolkitError(
        `The toolkit cannot install tool "${collision.value}". A tool with that name is already installed in the registry, and installing this one would shadow it. Fix: install into a fresh registry (the default), or rename the conflicting tool.`,
        collision.value,
      );
    }

    let ready = Option.none<Ready<T>>();

    const tools = Array.map(Record.toEntries(input.toolkit.tools), ([toolName, tool]) =>
      defineTool({
        name: tool.name,
        description: tool.description ?? `Call the ${tool.name} tool.`,
        parameters: jsonSchemaOf(tool.parametersSchema),
        execute: (args) => {
          const running = Option.getOrUndefined(ready);

          if (running === undefined) {
            throw toolkitError(
              `Tool ${tool.name} has no handlers. The toolkit's layer was never provided, so nothing answers its calls. Fix: provide the bridge's layer where the agent runs, as in \`Effect.provide(Registry.fromToolkit(input).layer)\`.`,
              tool.name,
            );
          }

          if (!isJson(args)) {
            return Promise.resolve(
              errorResult(
                `Tool ${tool.name} received arguments that are not JSON. pi-durable validates arguments before calling a tool, so the call is malformed. Fix: call the tool with a JSON object.`,
              ),
            );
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

    const layer = Layer.effectDiscard(
      Effect.gen(function* () {
        const ambient = yield* Effect.context<R>();
        const handlers = yield* Effect.provide(input.toolkit, input.layer);
        // The layer's build context is where the toolkit's services live: its layer
        // captured them for the handlers, and a tool's request-level dependency
        // (`Tool.addDependency`) must be provided here too. `handle` names them in
        // its requirements, but a generic tool record cannot relate them to `R`, so
        // the context is restated as the services `handle` asks for.
        const services = Context.makeUnsafe<HandlerServicesOf<T>>(ambient.mapUnsafe);
        const running = { handlers, services };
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

    return { registry, layer };
  },
};
