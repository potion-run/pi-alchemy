import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
/* oxlint-disable effecttsgo/unstable-api-usage -- the bridge exists to adapt effect/ai, whose API is unstable upstream; effect is pinned exactly, so the test moves with it. */
import {
  type FauxProviderHandle,
  type TextContent,
  type ToolResultMessage,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  type EntryRecord,
  type HarnessOptions,
  createRegistry,
  defineExtension,
  defineTool,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Arbitrary from "effect/Arbitrary";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import { AgentToolkitError, Registry } from "../src/Domain.ts";
import { MemoryHost, PiDurable } from "../src/index.ts";

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A) => boolean,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 200, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

const toolResultOf = (entries: ReadonlyArray<EntryRecord>): Option.Option<ToolResultMessage> =>
  Array.findFirst(
    Array.flatMap(entries, (entry) => entry.model ?? []),
    (message): message is ToolResultMessage => message.role === "toolResult",
  );

const textOf = (message: ToolResultMessage): Option.Option<string> =>
  Array.findFirst(message.content, (part): part is TextContent => part.type === "text").pipe(
    Option.map((part) => part.text),
  );

const modelsOf = (faux: FauxProviderHandle) => {
  const models = createModels();
  models.setProvider(faux.provider);

  return models;
};

/** Open the host's agent with the faux model configured, so a submit runs a scripted model. */
const openFauxAgent = (faux: FauxProviderHandle, registry: HarnessOptions["registry"]) =>
  Effect.gen(function* () {
    const agent = yield* PiDurable({ models: modelsOf(faux), registry });

    const conversation = yield* Effect.promise(() => agent.harness.root(BACKGROUND_CONTEXT));

    yield* Effect.promise(() =>
      conversation.configure(
        { model: { provider: "faux", modelId: "faux-1" } },
        BACKGROUND_CONTEXT,
      ),
    );

    return agent;
  });

const Lookup = Tool.make("Lookup", {
  description: "Look up a value by key",
  parameters: Schema.Struct({ key: Schema.String }),
  success: Schema.Struct({ value: Schema.String }),
});

const lookupToolkit = Toolkit.make(Lookup);

const lookupHandlers = lookupToolkit.toLayer({
  Lookup: ({ key }) => Effect.succeed({ value: `value:${key}` }),
});

const lookupBridge = Registry.fromToolkit({
  toolkit: lookupToolkit,
  layer: lookupHandlers,
});

const Reject = Tool.make("Reject", {
  description: "Reject a lookup",
  parameters: Schema.Struct({ key: Schema.String }),
  success: Schema.Struct({ value: Schema.String }),
  failure: Schema.Struct({ reason: Schema.String }),
  failureMode: "return",
});

const rejectToolkit = Toolkit.make(Reject);

const rejectBridge = Registry.fromToolkit({
  toolkit: rejectToolkit,
  layer: rejectToolkit.toLayer({
    Reject: ({ key }) => Effect.fail({ reason: `no value for ${key}` }),
  }),
});

class Prefix extends Context.Service<Prefix, { readonly value: string }>()(
  "@potion.run/pi-alchemy/test/Domain.test/Prefix",
) {}

const Greet = Tool.make("Greet", {
  description: "Greet a key with the layer's prefix",
  parameters: Schema.Struct({ key: Schema.String }),
  success: Schema.Struct({ value: Schema.String }),
  dependencies: [Prefix],
});

const greetToolkit = Toolkit.make(Greet);

const greetHandlers = greetToolkit.toLayer({
  Greet: ({ key }) => Effect.map(Prefix, (prefix) => ({ value: `${prefix.value}${key}` })),
});

const greetBridge = Registry.fromToolkit({
  toolkit: greetToolkit,
  layer: greetHandlers,
});

const PrefixLive = Layer.succeed(Prefix, { value: "hello " });

const Explode = Tool.make("Explode", {
  description: "Fail on the error channel",
  parameters: Schema.Struct({ key: Schema.String }),
  success: Schema.Struct({ value: Schema.String }),
  failure: Schema.String,
});

const explodeToolkit = Toolkit.make(Explode);

const explodeBridge = Registry.fromToolkit({
  toolkit: explodeToolkit,
  layer: explodeToolkit.toLayer({
    Explode: () => Effect.fail("the domain refused the call"),
  }),
});

const AlphaRpc = Rpc.make("Alpha", {
  payload: { value: Schema.String },
  success: Schema.String,
});

const BetaRpc = Rpc.make("Beta", {
  payload: {},
  success: Schema.String,
});

const GammaRpc = Rpc.make("Gamma", {
  payload: { value: Schema.Int },
  success: Schema.String,
});

const ExposureGroup = RpcGroup.make(AlphaRpc, BetaRpc, GammaRpc);

const exposureTags = ["Alpha", "Beta", "Gamma"] as const;

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the flat RPC client is the bridge's boundary; the property inspects the installed tools and never calls it.
const unusedClient = Effect.succeed((_tag: string, _payload: unknown) => Effect.succeed("unused"));

const LookupRpc = Rpc.make("Lookup", {
  payload: { key: Schema.String },
  success: Schema.Struct({ value: Schema.String }),
});

const LookupGroup = RpcGroup.make(LookupRpc);

const LookupPayload = Schema.Struct({ key: Schema.String });

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the flat RPC payload is untrusted; this parses it with the RPC's schema.
const keyOf = (payload: unknown): string =>
  Option.getOrElse(Schema.decodeUnknownOption(LookupPayload)(payload), () => ({ key: "" })).key;

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the flat RPC client is the boundary; `keyOf` parses the payload with the RPC's schema.
const rpcClient = Effect.succeed((tag: string, payload: unknown) =>
  Effect.succeed({ value: `${tag}:${keyOf(payload)}` }),
);

const rpcBridge = Registry.fromRpcGroup({
  apiName: "Test",
  group: LookupGroup,
  client: rpcClient,
  expose: ["Lookup"],
  describe: () => "Look up a key through the Api.",
});

const exposureMasks = Arbitrary.all(
  Array.map(exposureTags, () => Arbitrary.schema(Schema.Boolean)),
);

describe("Registry.fromRpcGroup", () => {
  property(
    "publishes exactly the exposed one-shot calls under the API's name",
    exposureMasks,
    (mask) => {
      const expose = Array.filter(exposureTags, (_tag, index) => mask[index] === true);

      const bridge = Registry.fromRpcGroup({
        apiName: "Api",
        group: ExposureGroup,
        client: unusedClient,
        expose,
      });

      const tools = bridge.registry.snapshot().tools();
      const names = Array.map(tools, (entry) => entry.tool.name);
      const descriptions = Array.map(tools, (entry) => entry.tool.description);
      const expectedNames = Array.map(expose, (tag) => `Api_${tag}`);
      const expectedDescriptions = Array.map(expose, (tag) => `Call the ${tag} call.`);

      return (
        names.length === expose.length &&
        Array.every(names, (name, index) => name === expectedNames[index]) &&
        Array.every(
          descriptions,
          (description, index) => description === expectedDescriptions[index],
        )
      );
    },
  );

  it("installs one tool per exposed one-shot RPC", () => {
    const tools = rpcBridge.registry.snapshot().tools();

    expect(Array.map(tools, (entry) => entry.tool.name)).toStrictEqual(["Test_Lookup"]);
    expect(tools[0]?.tool.description).toBe("Look up a key through the Api.");
  });

  it("rejects a tag the group does not hold", () => {
    expect(() =>
      Registry.fromRpcGroup({
        apiName: "Test",
        group: LookupGroup,
        client: rpcClient,
        expose: ["Missing"],
      }),
    ).toThrow(AgentToolkitError);
  });

  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("answers a model's tool call through the connected client", () =>
      Effect.gen(function* () {
        const faux = fauxProvider();
        faux.setResponses([
          fauxAssistantMessage([fauxToolCall("Test_Lookup", { key: "answer" }, { id: "call-1" })], {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage([fauxText("done")]),
        ]);

        const agent = yield* openFauxAgent(faux, rpcBridge.registry);

        const submission = yield* agent.submit({ type: "input", content: "look it up" });
        yield* agent.wait(submission);

        const entries = yield* agent.entries(50);
        const result = Option.getOrThrow(toolResultOf(entries));

        expect(result.isError).toBe(false);
        expect(Option.getOrThrow(textOf(result))).toBe('{"value":"Lookup:answer"}');
      }).pipe(Effect.provide(rpcBridge.layer)),
    );
  });
});

describe("Registry.fromToolkit", () => {
  it("lists one pi-durable tool per toolkit tool, with the toolkit's schema", () => {
    const tools = lookupBridge.registry.snapshot().tools();

    expect(Array.map(tools, (entry) => entry.tool.name)).toStrictEqual(["Lookup"]);
    expect(tools[0]?.tool.description).toBe("Look up a value by key");
    expect(tools[0]?.tool.parameters).toStrictEqual({
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
      additionalProperties: true,
    });
  });

  it("rejects a tool name already installed in the target registry", () => {
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: "existing",
        tools: [
          defineTool({
            name: "Lookup",
            description: "An unrelated Lookup",
            parameters: { type: "object" },
            execute: () => Promise.resolve({ output: [] }),
          }),
        ],
      }),
    );

    expect(() =>
      Registry.fromToolkit({ toolkit: lookupToolkit, layer: lookupHandlers, registry }),
    ).toThrow(AgentToolkitError);
  });

  it("rejects an extension name the target registry already uses", () => {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "toolkit", tools: [] }));

    expect(() =>
      Registry.fromToolkit({ toolkit: lookupToolkit, layer: lookupHandlers, registry }),
    ).toThrow(AgentToolkitError);
  });

  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("answers a model's tool call through the toolkit's handlers", () =>
      Effect.gen(function* () {
        const faux = fauxProvider();
        faux.setResponses([
          fauxAssistantMessage([fauxToolCall("Lookup", { key: "answer" }, { id: "call-1" })], {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage([fauxText("done")]),
        ]);

        const agent = yield* openFauxAgent(faux, lookupBridge.registry);

        const submission = yield* agent.submit({
          type: "input",
          content: "look it up",
        });

        yield* agent.wait(submission);

        const entries = yield* agent.entries(50);
        const result = Option.getOrThrow(toolResultOf(entries));

        expect(result.isError).toBe(false);
        expect(Option.getOrThrow(textOf(result))).toBe('{"value":"value:answer"}');
      }).pipe(Effect.provide(lookupBridge.layer)),
    );

    it.effect("runs a tool that declares a request-level service", () =>
      Effect.gen(function* () {
        const faux = fauxProvider();
        faux.setResponses([
          fauxAssistantMessage([fauxToolCall("Greet", { key: "answer" }, { id: "call-1" })], {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage([fauxText("done")]),
        ]);

        const agent = yield* openFauxAgent(faux, greetBridge.registry);

        const submission = yield* agent.submit({
          type: "input",
          content: "greet it",
        });

        yield* agent.wait(submission);

        const entries = yield* agent.entries(50);
        const result = Option.getOrThrow(toolResultOf(entries));

        expect(result.isError).toBe(false);
        expect(Option.getOrThrow(textOf(result))).toBe('{"value":"hello answer"}');
      }).pipe(Effect.provide(greetBridge.layer.pipe(Layer.provide(PrefixLive)))),
    );

    it.effect("reports a returned toolkit failure as an error result", () =>
      Effect.gen(function* () {
        const faux = fauxProvider();
        faux.setResponses([
          fauxAssistantMessage([fauxToolCall("Reject", { key: "nope" }, { id: "call-1" })], {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage([fauxText("done")]),
        ]);

        const agent = yield* openFauxAgent(faux, rejectBridge.registry);

        const submission = yield* agent.submit({
          type: "input",
          content: "reject it",
        });

        yield* agent.wait(submission);

        const entries = yield* agent.entries(50);
        const result = Option.getOrThrow(toolResultOf(entries));

        expect(result.isError).toBe(true);
        expect(Option.getOrThrow(textOf(result))).toBe('{"reason":"no value for nope"}');
      }).pipe(Effect.provide(rejectBridge.layer)),
    );

    it.effect("reports a toolkit failure on the error channel as an error result", () =>
      Effect.gen(function* () {
        const faux = fauxProvider();
        faux.setResponses([
          fauxAssistantMessage([fauxToolCall("Explode", { key: "nope" }, { id: "call-1" })], {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage([fauxText("done")]),
        ]);

        const agent = yield* openFauxAgent(faux, explodeBridge.registry);

        const submission = yield* agent.submit({
          type: "input",
          content: "explode it",
        });

        yield* agent.wait(submission);

        const entries = yield* agent.entries(50);
        const result = Option.getOrThrow(toolResultOf(entries));

        expect(result.isError).toBe(true);
        expect(Option.getOrThrow(textOf(result))).toContain("the domain refused the call");
      }).pipe(Effect.provide(explodeBridge.layer)),
    );

    it.effect("fails a call loudly when the toolkit's layer was not provided", () =>
      Effect.gen(function* () {
        const faux = fauxProvider();
        faux.setResponses([
          fauxAssistantMessage([fauxToolCall("Lookup", { key: "answer" }, { id: "call-1" })], {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage([fauxText("done")]),
        ]);

        const unwired = Registry.fromToolkit({
          toolkit: lookupToolkit,
          layer: lookupHandlers,
        });

        const agent = yield* openFauxAgent(faux, unwired.registry);

        const submission = yield* agent.submit({
          type: "input",
          content: "look it up",
        });

        yield* agent.wait(submission);

        const entries = yield* agent.entries(50);
        const result = Option.getOrThrow(toolResultOf(entries));

        expect(result.isError).toBe(true);
        expect(Option.getOrThrow(textOf(result))).toContain("has no handlers");
      }),
    );
  });
});
