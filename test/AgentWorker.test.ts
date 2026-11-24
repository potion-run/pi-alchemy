/// <reference types="@cloudflare/workers-types" />

// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { describe, expect, it } from "@effect/vitest";
import { type ActionLike, Stack } from "alchemy";
import * as Output from "alchemy/Output";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Records from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as S from "effect/String";
import { expectTypeOf } from "vitest";
import {
  AGENT_WORKER_COMPATIBILITY_DATE,
  AGENT_WORKER_MODEL_LOCK_BINDING,
  AgentWorker,
  agentWorkerMigration,
  agentWorkerProps,
  catalogFingerprint,
  type AgentWorkerDeployProps,
} from "../src/AgentWorker.ts";
import {
  CloudflareAgentWorker,
  cloudflareWorkerTestConfig,
  type CloudflareAgentEnv,
} from "../src/CloudflareAgentWorker.ts";
import {
  AgentModelError,
  AgentRequestError,
  AgentStartError,
  AgentToolkitError,
  AgentWorkerError,
  SandboxEnvError,
  type AgentError,
} from "../src/index.ts";

const unknownModelId = "openai/definitely-not-a-model";

const modelsWithOpenAI = () => {
  const models = createModels();

  models.setProvider(openaiProvider());

  return models;
};

const knownOpenAIModelId = () => {
  const models = modelsWithOpenAI();
  const first = models.getModels("openai")[0];

  if (first === undefined) {
    throw new Error("the openai provider ships no chat models; the model lock test needs one");
  }

  return first.id;
};

/** A stack service with nowhere to write: the preset only needs to register its Action on it. */
const fakeStack = () => {
  const actions: Record<string, ActionLike> = {};

  return {
    stack: { name: "test", stage: "dev", resources: {}, bindings: {}, actions },
    actions,
  };
};

const declared = (props: AgentWorkerDeployProps) => Effect.succeed(props);

/** What the preset registers on the stack, typed for the deploy's run. */
interface RegisteredModelLock {
  readonly Type: string;
  readonly Input: { readonly fingerprint: string; readonly catalog: string };
  readonly Run: (input: {
    readonly fingerprint: string;
    readonly catalog: string;
  }) => Effect.Effect<{ readonly locked: true }, AgentModelError>;
}

const modelLockOf = (actions: Record<string, ActionLike>): RegisteredModelLock => {
  const registered = actions.AgentModelLock;

  if (registered === undefined) {
    throw new Error("AgentWorker should register the deploy-time model lock");
  }

  // SAFETY: `AgentWorker` registers exactly one Action under "AgentModelLock", and its runner rejects with `AgentModelError`; the test reads the same `Input` and `Run` the deploy resolves.
  const run = registered.Run as RegisteredModelLock["Run"];

  return { Type: registered.Type, Input: registered.Input, Run: run };
};

describe("agentWorkerProps", () => {
  it("builds the namespace binding and the compatibility date", () => {
    const props = agentWorkerProps({
      main: "./src/worker.ts",
      className: "AgentObject",
      binding: "AGENT",
      compatibilityDate: "2026-11-01",
      compatibilityFlags: ["enable_request_signal"],
    });

    expect(props.main).toBe("./src/worker.ts");
    expect(props.env.AGENT).toStrictEqual({
      kind: "Cloudflare.DurableObject",
      name: "AGENT",
      className: "AgentObject",
      storage: "sqlite",
    });
    expect(props.compatibility).toStrictEqual({
      date: "2026-11-01",
      flags: ["enable_request_signal"],
    });
    expect(Arr.sort(Records.keys(props), Order.String)).toStrictEqual([
      "compatibility",
      "env",
      "main",
    ]);
  });

  it("defaults the binding to AGENT and the compatibility date to alchemy's default", () => {
    const props = agentWorkerProps({ main: "./src/worker.ts", className: "AgentObject" });

    expect(props.env.AGENT).toBeDefined();
    expect(props.compatibility).toStrictEqual({ date: AGENT_WORKER_COMPATIBILITY_DATE });
  });

  it("binds a plain ModelSecret as a redacted Worker secret, never as json or plain text", () => {
    const props = agentWorkerProps({
      main: "./src/worker.ts",
      className: "AgentObject",
      secrets: { OPENAI_API_KEY: { value: "sk-test" } },
    });

    const secret = props.env.OPENAI_API_KEY;

    if (secret === undefined || !Redacted.isRedacted(secret)) {
      throw new Error("a literal ModelSecret must be bound as a Redacted value");
    }

    expect(Redacted.value(secret)).toBe("sk-test");
  });

  it("keeps a deploy-time Config secret wrapped so alchemy resolves it at deploy", () => {
    const props = agentWorkerProps({
      main: "./src/worker.ts",
      className: "AgentObject",
      secrets: { OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY") },
    });

    expect(Config.isConfig(props.env.OPENAI_API_KEY)).toBe(true);
  });

  it("binds one namespace per class and folds them into one migration", () => {
    const options = {
      main: "./src/worker.ts",
      classes: [
        { className: "Session", binding: "SESSIONS" },
        { className: "Note", binding: "NOTES" },
      ],
    } as const;

    const props = agentWorkerProps(options);

    expect(props.env.SESSIONS).toStrictEqual({
      kind: "Cloudflare.DurableObject",
      name: "SESSIONS",
      className: "Session",
      storage: "sqlite",
    });
    expect(props.env.NOTES).toStrictEqual({
      kind: "Cloudflare.DurableObject",
      name: "NOTES",
      className: "Note",
      storage: "sqlite",
    });
    expect(agentWorkerMigration(options)).toStrictEqual({
      tag: "v1",
      new_sqlite_classes: ["Session", "Note"],
    });
  });
});

describe("AgentWorker", () => {
  it.effect("registers the model-lock Action and makes the Worker depend on its result", () => {
    const { stack, actions } = fakeStack();
    const known = knownOpenAIModelId();

    return Effect.gen(function* () {
      const props = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        className: "AgentObject",
        models: modelsWithOpenAI(),
        settings: { compaction: { modelOverrides: { [`openai/${known}`]: {} } } },
        declare: declared,
      });

      const lock = modelLockOf(actions);
      const catalog = yield* catalogFingerprint();

      expect(lock.Type).toBe("AgentWorker.ModelLock");
      expect(lock.Input.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(lock.Input.catalog).toBe(catalog);
      const lockBinding = props.env[AGENT_WORKER_MODEL_LOCK_BINDING];

      expect(Output.isOutput(lockBinding)).toBe(true);
      // A whole-resource Output cannot bind to env; the mapped Output can.
      expect(Output.isResourceExpr(lockBinding)).toBe(false);
      expect(Arr.sort(Records.keys(props), Order.String)).toStrictEqual([
        "compatibility",
        "env",
        "main",
      ]);
      yield* lock.Run(lock.Input);
    }).pipe(Effect.provideService(Stack, stack));
  });

  it.effect(
    "fails the deploy's model lock when a settings reference names a model pi-ai does not ship",
    () => {
      const { stack, actions } = fakeStack();

      return Effect.gen(function* () {
        yield* AgentWorker("Agent", {
          main: "./src/worker.ts",
          className: "AgentObject",
          models: modelsWithOpenAI(),
          settings: { compaction: { modelOverrides: { [unknownModelId]: {} } } },
          declare: declared,
        });

        const lock = modelLockOf(actions);
        const failure = yield* lock.Run(lock.Input).pipe(Effect.flip);

        expect(failure._tag).toBe("AgentModelError");
        expect(failure.message).toContain(unknownModelId);
        expect(failure.message).toContain("Fix:");
      }).pipe(Effect.provideService(Stack, stack));
    },
  );

  it.effect("changes the builtin catalog digest when the catalog changes", () =>
    Effect.gen(function* () {
      const one = yield* catalogFingerprint(["openai:one"]);
      const two = yield* catalogFingerprint(["openai:two"]);
      const builtin = yield* catalogFingerprint();

      expect(one).not.toBe(two);
      expect(builtin).toMatch(/^[0-9a-f]{64}$/);
    }),
  );

  it.effect("skips the Action entirely when validateModels is false", () => {
    const { stack, actions } = fakeStack();

    return Effect.gen(function* () {
      const props = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        className: "AgentObject",
        validateModels: false,
        declare: declared,
      });

      expect(Records.keys(actions)).toStrictEqual([]);
      expect(props.env[AGENT_WORKER_MODEL_LOCK_BINDING]).toBeUndefined();
      expect(props.env.AGENT).toBeDefined();
    }).pipe(Effect.provideService(Stack, stack));
  });

  it.effect("refuses a class name a Worker cannot export", () => {
    const { stack, actions } = fakeStack();

    return Effect.gen(function* () {
      const failure = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        className: "not a class name",
        validateModels: false,
        declare: declared,
      }).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentWorkerError");
      expect(failure.message).toContain("not a class name");
      expect(Records.keys(actions)).toStrictEqual([]);
    }).pipe(Effect.provideService(Stack, stack));
  });

  it.effect("refuses the model lock when no models were given", () => {
    const { stack } = fakeStack();

    return Effect.gen(function* () {
      const failure = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        className: "AgentObject",
        declare: declared,
      }).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentWorkerError");
      expect(failure.message).toContain("validateModels: false");
    }).pipe(Effect.provideService(Stack, stack));
  });

  it.effect("refuses a secret that would silently replace the namespace binding", () => {
    const { stack } = fakeStack();

    return Effect.gen(function* () {
      const failure = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        className: "AgentObject",
        secrets: { AGENT: { value: "not-a-namespace" } },
        validateModels: false,
        declare: declared,
      }).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentWorkerError");
      expect(failure.message).toContain("AGENT");
    }).pipe(Effect.provideService(Stack, stack));
  });

  it.effect("refuses a binding that would replace the model lock binding", () => {
    const { stack, actions } = fakeStack();

    return Effect.gen(function* () {
      const failure = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        className: "AgentObject",
        binding: AGENT_WORKER_MODEL_LOCK_BINDING,
        models: modelsWithOpenAI(),
        declare: declared,
      }).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentWorkerError");
      expect(failure.message).toContain(AGENT_WORKER_MODEL_LOCK_BINDING);
      expect(failure.message).toContain("Fix:");
      expect(Records.keys(actions)).toStrictEqual([]);
    }).pipe(Effect.provideService(Stack, stack));
  });

  it.effect("deploys several classes from one Worker and locks models once", () => {
    const { stack, actions } = fakeStack();

    return Effect.gen(function* () {
      const props = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        classes: [
          { className: "Session", binding: "SESSIONS" },
          { className: "Note", binding: "NOTES" },
        ],
        models: modelsWithOpenAI(),
        declare: declared,
      });

      expect(Records.keys(props.env).sort()).toStrictEqual([
        AGENT_WORKER_MODEL_LOCK_BINDING,
        "NOTES",
        "SESSIONS",
      ]);
      expect(Output.isOutput(props.env[AGENT_WORKER_MODEL_LOCK_BINDING])).toBe(true);
      expect(Records.keys(actions)).toStrictEqual(["AgentModelLock"]);
    }).pipe(Effect.provideService(Stack, stack));
  });

  it.effect("refuses a mix of the single-class form and a classes list", () => {
    const { stack } = fakeStack();

    return Effect.gen(function* () {
      const failure = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        className: "AgentObject",
        classes: [{ className: "Other", binding: "OTHER" }],
        validateModels: false,
        declare: declared,
      }).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentWorkerError");
      expect(failure.message).toContain("not both");
      expect(failure.message).toContain("Fix:");
    }).pipe(Effect.provideService(Stack, stack));
  });

  it.effect("refuses an empty classes list", () => {
    const { stack } = fakeStack();

    return Effect.gen(function* () {
      const failure = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        classes: [],
        validateModels: false,
        declare: declared,
      }).pipe(Effect.flip);

      expect(failure._tag).toBe("AgentWorkerError");
      expect(failure.message).toContain("empty");
      expect(failure.message).toContain("Fix:");
    }).pipe(Effect.provideService(Stack, stack));
  });

  it.effect("refuses duplicate class names and duplicate bindings", () => {
    const { stack } = fakeStack();

    return Effect.gen(function* () {
      const duplicateClass = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        classes: [
          { className: "Session", binding: "SESSIONS" },
          { className: "Session", binding: "NOTES" },
        ],
        validateModels: false,
        declare: declared,
      }).pipe(Effect.flip);

      const duplicateBinding = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        classes: [
          { className: "Session", binding: "AGENT" },
          { className: "Note", binding: "AGENT" },
        ],
        validateModels: false,
        declare: declared,
      }).pipe(Effect.flip);

      expect(duplicateClass.message).toContain("Session");
      expect(duplicateClass.message).toContain("more than once");
      expect(duplicateBinding.message).toContain("AGENT");
      expect(duplicateBinding.message).toContain("more than one");
    }).pipe(Effect.provideService(Stack, stack));
  });

  it.effect("refuses an invalid class name, binding, or reserved binding in a list", () => {
    const { stack } = fakeStack();

    return Effect.gen(function* () {
      const invalidClass = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        classes: [{ className: "not a class", binding: "AGENT" }],
        validateModels: false,
        declare: declared,
      }).pipe(Effect.flip);

      const invalidBinding = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        classes: [{ className: "Session", binding: "1AGENT" }],
        validateModels: false,
        declare: declared,
      }).pipe(Effect.flip);

      const reserved = yield* AgentWorker("Agent", {
        main: "./src/worker.ts",
        classes: [{ className: "Session", binding: AGENT_WORKER_MODEL_LOCK_BINDING }],
        validateModels: false,
        declare: declared,
      }).pipe(Effect.flip);

      expect(invalidClass.message).toContain("not a class");
      expect(invalidBinding.message).toContain("1AGENT");
      expect(reserved.message).toContain(AGENT_WORKER_MODEL_LOCK_BINDING);
    }).pipe(Effect.provideService(Stack, stack));
  });
});

describe("CloudflareAgentWorker", () => {
  it("derives the Workerd test config from the deployed declaration", () => {
    const config = cloudflareWorkerTestConfig({
      name: "pi-alchemy-cloudflare-chat-test",
      main: "./src/worker.ts",
      className: "Session",
      binding: "SESSIONS",
      compatibilityDate: "2026-09-23",
      compatibilityFlags: ["nodejs_compat"],
    });

    expect(config).toStrictEqual({
      name: "pi-alchemy-cloudflare-chat-test",
      main: "./src/worker.ts",
      compatibility_date: "2026-09-23",
      compatibility_flags: ["nodejs_compat"],
      migrations: [{ tag: "v1", new_sqlite_classes: ["Session"] }],
      durable_objects: { bindings: [{ name: "SESSIONS", class_name: "Session" }] },
    });
  });

  it("defaults the test config to the preset's binding and compatibility date", () => {
    const config = cloudflareWorkerTestConfig({
      name: "pi-alchemy-agent-worker-test",
      main: "./src/worker.ts",
      className: "AgentObject",
    });

    expect(config.compatibility_date).toBe(AGENT_WORKER_COMPATIBILITY_DATE);
    expect(config.compatibility_flags).toStrictEqual([]);
    expect(config.durable_objects.bindings[0]?.name).toBe("AGENT");
  });

  it("derives every multi-class binding and one migration for the test config", () => {
    const config = cloudflareWorkerTestConfig({
      name: "pi-alchemy-agent-worker-test",
      main: "./src/worker.ts",
      classes: [
        { className: "Session", binding: "SESSIONS" },
        { className: "Note", binding: "NOTES" },
      ],
    });

    expect(config.migrations).toStrictEqual([
      { tag: "v1", new_sqlite_classes: ["Session", "Note"] },
    ]);
    expect(config.durable_objects.bindings).toStrictEqual([
      { name: "SESSIONS", class_name: "Session" },
      { name: "NOTES", class_name: "Note" },
    ]);
  });

  it("keeps the Durable Object class phantom off the runtime binding", () => {
    const props = agentWorkerProps({
      main: "./src/worker.ts",
      className: "Session",
      binding: "SESSIONS",
    });

    expect(props.env.SESSIONS).toStrictEqual({
      kind: "Cloudflare.DurableObject",
      name: "SESSIONS",
      className: "Session",
      storage: "sqlite",
    });
  });

  it("types the namespace and the secret from the declared options", () => {
    type Session = Rpc.DurableObjectBranded & {
      ping(): string;
    };

    const Chat = CloudflareAgentWorker<Session>()("Chat", {
      main: "./src/worker.ts",
      className: "Session",
      binding: "SESSIONS",
      secrets: { OPENAI_API_KEY: { value: "sk-test" } },
      validateModels: false,
    });

    type ChatEnv = CloudflareAgentEnv<typeof Chat>;

    expectTypeOf<ChatEnv["SESSIONS"]>().toEqualTypeOf<DurableObjectNamespace<Session>>();
    expectTypeOf<ChatEnv["OPENAI_API_KEY"]>().toEqualTypeOf<string>();
  });

  it("types every namespace in a multi-class env through InferEnv", () => {
    type Session = Rpc.DurableObjectBranded & {
      ping(): string;
    };

    type Note = Rpc.DurableObjectBranded & {
      note(text: string): string;
    };

    const Chat = CloudflareAgentWorker<{ SESSIONS: Session; NOTES: Note }>()("Chat", {
      main: "./src/worker.ts",
      classes: [
        { className: "Session", binding: "SESSIONS" },
        { className: "Note", binding: "NOTES" },
      ],
      secrets: { OPENAI_API_KEY: { value: "sk-test" } },
      validateModels: false,
    });

    type ChatEnv = CloudflareAgentEnv<typeof Chat>;

    expectTypeOf<ChatEnv["SESSIONS"]>().toEqualTypeOf<DurableObjectNamespace<Session>>();
    expectTypeOf<ChatEnv["NOTES"]>().toEqualTypeOf<DurableObjectNamespace<Note>>();
    expectTypeOf<ChatEnv["OPENAI_API_KEY"]>().toEqualTypeOf<string>();
  });
});

const classFirst = Arbitrary.schema(Schema.Literals(["A", "z", "_", "$"]));

const classRest = Arbitrary.schema(Schema.Literals(["A", "z", "0", "9", "_", "$"]));

const bindingFirst = Arbitrary.schema(Schema.Literals(["A", "Z", "z"]));

const bindingRest = Arbitrary.schema(Schema.Literals(["A", "z", "0", "9", "_"]));

/** A string that starts with a legal identifier character, so the pattern's first-class rule holds by construction. */
const identifier = (first: Arbitrary.Arbitrary<string>, rest: Arbitrary.Arbitrary<string>) =>
  first.pipe(
    Arbitrary.flatMap((head) =>
      Arbitrary.array(rest, { maxLength: 4 }).pipe(
        Arbitrary.map((tail) => `${head}${Arr.join(tail, "")}`),
      ),
    ),
  );

const className = identifier(classFirst, classRest);

const binding = identifier(bindingFirst, bindingRest);

/** A secret name that can neither be the namespace binding nor a reserved binding. */
const secretName = Arbitrary.array(Arbitrary.schema(Schema.Literals(["A", "z", "0", "9", "_"])), {
  maxLength: 4,
}).pipe(Arbitrary.map((tail) => `S${Arr.join(tail, "")}`));

const blankMain = Arbitrary.array(Arbitrary.schema(Schema.Literals(["", " ", "\t", "\n", "\r"])), {
  minLength: 1,
  maxLength: 4,
}).pipe(Arbitrary.map((parts) => Arr.join(parts, "")));

describe("AgentWorker name validation", () => {
  it.effect("accepts every class name that is a JavaScript identifier", () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(
        className,
        (name) =>
          Effect.gen(function* () {
            const { stack } = fakeStack();

            const exit = yield* AgentWorker("Agent", {
              main: "./src/worker.ts",
              className: name,
              validateModels: false,
              declare: declared,
            }).pipe(Effect.provideService(Stack, stack), Effect.exit);

            return Exit.isSuccess(exit);
          }),
        { runs: 50, seed: "worker class name" },
      );

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

  it.effect("names the class name it refuses", () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(
        className,
        (name) =>
          Effect.gen(function* () {
            const { stack } = fakeStack();
            const invalid = `1${name}`;

            const failure = yield* AgentWorker("Agent", {
              main: "./src/worker.ts",
              className: invalid,
              validateModels: false,
              declare: declared,
            }).pipe(Effect.provideService(Stack, stack), Effect.flip);

            return (
              Predicate.isTagged(failure, "AgentWorkerError") &&
              S.includes(invalid)(failure.message)
            );
          }),
        { runs: 50, seed: "worker refused class name" },
      );

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

  it.effect("files the namespace under the binding it was given", () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(
        binding,
        (name) =>
          Effect.gen(function* () {
            const { stack } = fakeStack();

            const props = yield* AgentWorker("Agent", {
              main: "./src/worker.ts",
              className: "AgentObject",
              binding: name,
              validateModels: false,
              declare: declared,
            }).pipe(Effect.provideService(Stack, stack));

            return props.env[name] !== undefined && Records.keys(props.env).length === 1;
          }),
        { runs: 50, seed: "worker binding name" },
      );

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

  it.effect("binds every generated secret under its own name", () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(
        Arbitrary.array(secretName, { maxLength: 3 }).pipe(Arbitrary.map(Arr.dedupe)),
        (names) =>
          Effect.gen(function* () {
            const { stack } = fakeStack();

            const secrets = Records.fromEntries(
              Arr.map(names, (name) => [name, { value: `v-${name}` }]),
            );

            const props = yield* AgentWorker("Agent", {
              main: "./src/worker.ts",
              className: "AgentObject",
              secrets,
              validateModels: false,
              declare: declared,
            }).pipe(Effect.provideService(Stack, stack));

            const bound = Arr.every(names, (name) => {
              const value = props.env[name];

              return (
                value !== undefined &&
                Redacted.isRedacted(value) &&
                Redacted.value(value) === `v-${name}`
              );
            });

            return bound && Records.keys(props.env).length === names.length + 1;
          }),
        { runs: 50, seed: "worker secret names" },
      );

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

  it.effect("refuses a secret that would take the namespace's name", () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(
        binding,
        (name) =>
          Effect.gen(function* () {
            const { stack } = fakeStack();

            const failure = yield* AgentWorker("Agent", {
              main: "./src/worker.ts",
              className: "AgentObject",
              binding: name,
              secrets: { [name]: { value: "not-a-namespace" } },
              validateModels: false,
              declare: declared,
            }).pipe(Effect.provideService(Stack, stack), Effect.flip);

            return (
              Predicate.isTagged(failure, "AgentWorkerError") && S.includes(name)(failure.message)
            );
          }),
        { runs: 50, seed: "worker reserved secret" },
      );

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

  it.effect("refuses an entry module that is only whitespace", () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(
        blankMain,
        (main) =>
          Effect.gen(function* () {
            const { stack } = fakeStack();

            const failure = yield* AgentWorker("Agent", {
              main,
              className: "AgentObject",
              validateModels: false,
              declare: declared,
            }).pipe(Effect.provideService(Stack, stack), Effect.flip);

            return Predicate.isTagged(failure, "AgentWorkerError");
          }),
        { runs: 50, seed: "worker blank main" },
      );

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );
});

describe("root barrel", () => {
  it("exports every AgentError member", () => {
    const errors: ReadonlyArray<AgentError> = [
      AgentStartError.make({ message: "start", cause: "start" }),
      AgentRequestError.make({ message: "request", cause: "request" }),
      SandboxEnvError.make({ message: "sandbox", cause: "sandbox" }),
      AgentModelError.make({ message: "model" }),
      AgentToolkitError.make({ message: "toolkit", cause: "toolkit" }),
      AgentWorkerError.make({ message: "worker" }),
    ];

    expect(Arr.map(errors, (error) => error._tag)).toStrictEqual([
      "AgentStartError",
      "AgentRequestError",
      "SandboxEnvError",
      "AgentModelError",
      "AgentToolkitError",
      "AgentWorkerError",
    ]);
  });
});
