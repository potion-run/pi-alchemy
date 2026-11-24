import type { Models as PiModels } from "@earendil-works/pi-ai/models";
import type { HarnessOptions, HarnessSettings } from "@earendil-works/pi-durable";
import { Action, Stack } from "alchemy";
import * as Output from "alchemy/Output";
import { sha256Object } from "alchemy/Util";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Records from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { AgentWorkerError } from "./Errors.ts";
import { builtinCatalog, Models, type ModelSecret } from "./Models.ts";

export { AgentWorkerError };

/** Alchemy's default Cloudflare compatibility date at pin `2.0.0-beta.87` (`DEFAULT_COMPATIBILITY_DATE`), which the preset pins. */
export const AGENT_WORKER_COMPATIBILITY_DATE = "2026-08-31";

/** The `env` key the Durable Object namespace is reachable at when `binding` is omitted. */
export const AGENT_WORKER_BINDING = "AGENT";

/**
 * The `env` key the deploy-time model lock's result is bound at. The Worker's
 * props carry the lock's `Output`, which orders the validation Action before
 * the Worker applies; the deployed value records the verdict.
 */
export const AGENT_WORKER_MODEL_LOCK_BINDING = "AGENT_MODEL_LOCK";

/**
 * The Durable Object namespace binding, exactly the value
 * `Cloudflare.DurableObject(binding, { className })` produces for an async
 * Worker's `env` (see `packages/cloudflare/src/Workers/DurableObject.ts`).
 * Typed and built structurally so this module imports no Cloudflare provider.
 */
export interface AgentDurableObjectBinding<DurableObject = unknown> {
  readonly kind: "Cloudflare.DurableObject";
  readonly name: string;
  readonly className: string;
  /** SQLite is what `CloudflareHost`'s `openDurableObjectSqliteStorage` needs. */
  readonly storage: "sqlite";
  /**
   * @internal phantom: the Durable Object class the namespace is typed with.
   * Never written at runtime; `Cloudflare.InferEnv` reads this key to type the
   * binding.
   */
  // oxlint-disable-next-line anti-slop/no-shape-in-symbol-names -- alchemy's `DurableObjectLike` reads `T["Shape"]`; renaming the key would erase the namespace type from `Cloudflare.InferEnv`.
  readonly Shape?: DurableObject;
}

/** What the model lock's Action returns; it rides the Worker's `env` as the dependency edge. */
export interface AgentModelLockResult {
  readonly locked: true;
}

const modelLockResult: AgentModelLockResult = { locked: true };

/** A secret in a form alchemy binds as `secret_text`, with or without the deploy-time `Config` wrapper. */
export type AgentSecret = ModelSecret | Config.Config<ModelSecret>;

/** One value the preset writes into a Worker's `env`. */
export type AgentWorkerEnvValue<DurableObject = unknown> =
  | AgentDurableObjectBinding<DurableObject>
  | Redacted.Redacted<string>
  | Config.Config<Redacted.Redacted<string>>
  | Output.Output<AgentModelLockResult, never>;

/** The Cloudflare compatibility settings the preset declares. */
export interface AgentWorkerCompatibility {
  readonly date: string;
  readonly flags?: string[];
}

/**
 * One Durable Object class a multi-class Worker exports, and the `env` key its
 * namespace is bound at. This is the pair `Cloudflare.DurableObject(binding,
 * { className })` takes, kept structural so this module imports no provider.
 */
export interface AgentWorkerClass {
  /** The exported Durable Object class name, e.g. `"AgentObject"`. */
  readonly className: string;
  /** The `env` key the class is bound at, e.g. `"AGENT"`. */
  readonly binding: string;
}

/** What `agentWorkerProps` accepts: platform wiring, with no deploy and no Effect. */
export interface AgentWorkerPropsOptions<DurableObject = unknown> {
  /**
   * @internal phantom: the Durable Object class the binding's namespace is
   * typed with. Never written at runtime; `CloudflareAgentWorker` threads it
   * through the generic so `Cloudflare.InferEnv` yields
   * `DurableObjectNamespace<DurableObject>`.
   */
  // oxlint-disable-next-line anti-slop/no-shape-in-symbol-names -- the phantom key is alchemy's `DurableObjectLike` contract; renaming it would drop the namespace type from `Cloudflare.InferEnv`.
  readonly Shape?: DurableObject;
  /**
   * The Worker's entry module (usually `import.meta.url`). It exports the
   * Durable Object class the app owns and, if the Worker answers requests, its
   * `fetch` handler.
   */
  readonly main: string;
  /**
   * The exported Durable Object class name, e.g. `"AgentObject"`. This is the
   * single-class form; pass `classes` instead to deploy several agents from
   * one Worker, never both.
   */
  readonly className?: string;
  /** The `env` key the class is bound at. @default "AGENT" */
  readonly binding?: string;
  /**
   * One entry per Durable Object class the Worker exports, for a Worker that
   * hosts several agents. The preset emits one namespace binding per entry and
   * one `new_sqlite_classes` migration naming them all, the shape alchemy's
   * Worker provider derives from the bindings.
   */
  readonly classes?: ReadonlyArray<AgentWorkerClass>;
  /** @default AGENT_WORKER_COMPATIBILITY_DATE */
  readonly compatibilityDate?: string;
  /** Extra Cloudflare compatibility flags, on top of alchemy's defaults. */
  readonly compatibilityFlags?: string[];
  /** Provider secrets bound as Worker secrets, keyed by the `env` name. */
  readonly secrets?: Readonly<Record<string, AgentSecret>>;
}

/** What `AgentWorker` accepts: the props options plus the deploy-time model lock and the resource call. */
export interface AgentWorkerOptions<
  A = void,
  E = never,
  R = never,
  DurableObject = unknown,
> extends AgentWorkerPropsOptions<DurableObject> {
  /**
   * The model access the deployed agent will use, validated at deploy time by
   * `Models.validate` unless `validateModels: false`.
   */
  readonly models?: HarnessOptions["models"];
  /** The run settings whose model references the lock checks. */
  readonly settings?: HarnessOptions["settings"];
  /** Run `Models.validate` as an alchemy Action before the Worker applies. @default true */
  readonly validateModels?: boolean;
  /**
   * Declares the Worker with alchemy's `Workers` resource, e.g.
   * `(props) => Cloudflare.Worker("Agent", props)`. The preset owns the props,
   * so the one provider-specific call stays with the app that installed the
   * provider.
   */
  readonly declare: (props: AgentWorkerDeployProps<DurableObject>) => Effect.Effect<A, E, R>;
}

/** The alchemy `Worker` props the preset builds and hands to the app's `declare` call. */
export interface AgentWorkerProps<DurableObject = unknown> {
  readonly main: string;
  readonly env: Readonly<Record<string, AgentWorkerEnvValue<DurableObject>>>;
  readonly compatibility: AgentWorkerCompatibility;
}

/** The `Worker` props `AgentWorker` hands to the app's `declare` call. */
export type AgentWorkerDeployProps<DurableObject = unknown> = AgentWorkerProps<DurableObject>;

interface AgentModelLockInput {
  readonly fingerprint: string;
  readonly catalog: string;
}

const classNamePattern = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const bindingPattern = /^[A-Za-z][A-Za-z0-9_]*$/;

type SettingsReader = Exclude<NonNullable<HarnessOptions["settings"]>, HarnessSettings>;

type ReaderCandidate = HarnessOptions["models"] | HarnessSettings | SettingsReader;

const isReader = (value: ReaderCandidate) => Schema.is(Schema.instanceOf(Function))(value);

const isModelsReader = (models: HarnessOptions["models"]): models is () => PiModels =>
  isReader(models);

const resolveModels = (models: HarnessOptions["models"]): PiModels =>
  isModelsReader(models) ? models() : models;

const isSettingsReader = (
  settings: NonNullable<HarnessOptions["settings"]>,
): settings is SettingsReader => isReader(settings);

const resolveSettings = (settings: HarnessOptions["settings"]): Option.Option<HarnessSettings> =>
  Option.flatMap(Option.fromNullishOr(settings), (value) =>
    isSettingsReader(value) ? Option.fromNullishOr(value()) : Option.some(value),
  );

/** One SQLite migration, the shape both Wrangler and alchemy's provider use. */
export interface AgentWorkerMigration {
  readonly tag: string;
  readonly new_sqlite_classes: ReadonlyArray<string>;
}

/** The migration tag the preset pins; one Worker has one class migration. */
export const AGENT_WORKER_MIGRATION_TAG = "v1";

const assemblyError = (message: string): AgentWorkerError => AgentWorkerError.make({ message });

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

const quoted = (values: ReadonlyArray<string>): string =>
  Arr.join(
    Arr.map(values, (value) => `"${value}"`),
    ", ",
  );

const duplicates = (values: ReadonlyArray<string>): ReadonlyArray<string> =>
  Arr.filter(Arr.dedupe(values), (value) => Arr.countBy(values, (other) => other === value) > 1);

/**
 * The classes a Worker hosts, normalized: the single-class form as a one-entry
 * list, so every builder below walks one shape.
 */
export const agentWorkerClasses = <DurableObject = unknown>(
  options: AgentWorkerPropsOptions<DurableObject>,
): ReadonlyArray<AgentWorkerClass> =>
  options.classes === undefined
    ? [{ className: options.className ?? "", binding: options.binding ?? AGENT_WORKER_BINDING }]
    : options.classes;

/** The one migration every class in the Worker joins; the preset never emits one per class. */
export const agentWorkerMigration = <DurableObject = unknown>(
  options: AgentWorkerPropsOptions<DurableObject>,
): AgentWorkerMigration => ({
  tag: AGENT_WORKER_MIGRATION_TAG,
  new_sqlite_classes: Arr.map(agentWorkerClasses(options), (workerClass) => workerClass.className),
});

const toSecret = (secret: ModelSecret): Redacted.Redacted<string> =>
  Redacted.isRedacted(secret) ? secret : Redacted.make(secret.value);

const toEnvSecret = (secret: AgentSecret): AgentWorkerEnvValue<never> =>
  Config.isConfig(secret) ? Config.map(secret, toSecret) : toSecret(secret);

const secretBindings = <DurableObject = unknown>(
  secrets: Readonly<Record<string, AgentSecret>> = {},
): Record<string, AgentWorkerEnvValue<DurableObject>> => Records.map(secrets, toEnvSecret);

const compatibilityOf = (options: AgentWorkerPropsOptions): AgentWorkerCompatibility => {
  const date = options.compatibilityDate ?? AGENT_WORKER_COMPATIBILITY_DATE;
  const flags = options.compatibilityFlags;

  return flags === undefined || flags.length === 0 ? { date } : { date, flags };
};

const sortedStrings = (values: ReadonlyArray<string>): string[] => Arr.sort(values, Order.String);

const modelLockFingerprint = (
  models: PiModels,
  settings: Option.Option<HarnessSettings>,
): Effect.Effect<string> =>
  sha256Object({
    providers: sortedStrings(Arr.map(models.getProviders(), (provider) => provider.id)),
    models: sortedStrings(
      Arr.map(models.getAllModels(), (model) => `${model.provider}/${model.id}`),
    ),
    settings: Option.getOrUndefined(settings),
  });

/** The builtin pi-ai catalog, hashed so a dependency bump re-runs the deploy-time lock. */
export const catalogFingerprint = (
  catalog: ReadonlyArray<string> = builtinCatalog(),
): Effect.Effect<string> => sha256Object({ catalog });

const validateClasses = (options: AgentWorkerPropsOptions): Effect.Effect<void, AgentWorkerError> =>
  Effect.gen(function* () {
    if (
      options.classes !== undefined &&
      (options.className !== undefined || options.binding !== undefined)
    ) {
      return yield* assemblyError(
        "AgentWorker was given both a single Durable Object class and a `classes` list. The preset would declare the single class twice or bind one namespace to two names, and Cloudflare takes one binding per class. Fix: pass either `className` (with an optional `binding`) or `classes`, not both, in `AgentWorker(...)`.",
      );
    }

    if (options.classes === undefined && options.className === undefined) {
      return yield* assemblyError(
        'AgentWorker has no Durable Object class to deploy. Alchemy bundles the Worker from `main`, and the Worker must export at least one Durable Object class for the host to reach. Fix: pass `className: "AgentObject"` or `classes: [{ className: "AgentObject", binding: "AGENT" }]` in `AgentWorker(...)`.',
      );
    }

    if (options.classes !== undefined && options.classes.length === 0) {
      return yield* assemblyError(
        "AgentWorker cannot deploy an empty `classes` list. A Worker with no Durable Object class would expose no agent and Cloudflare rejects a migration that names no class. Fix: list at least one `{ className, binding }` in `classes`.",
      );
    }

    const classes = agentWorkerClasses(options);

    const invalidClassNames = Arr.filter(
      classes,
      (workerClass) => !classNamePattern.test(workerClass.className),
    );

    if (invalidClassNames.length > 0) {
      const names = quoted(Arr.map(invalidClassNames, (workerClass) => workerClass.className));

      return yield* assemblyError(
        `AgentWorker cannot export the Durable Object ${plural(invalidClassNames.length, "class", "classes")} ${names}. Class names must be JavaScript identifiers, because the deploy exports each class under that name. Fix: give every entry a \`className\` such as \`"AgentObject"\` in \`AgentWorker(...)\`.`,
      );
    }

    const invalidBindings = Arr.filter(
      classes,
      (workerClass) => !bindingPattern.test(workerClass.binding),
    );

    if (invalidBindings.length > 0) {
      const names = quoted(Arr.map(invalidBindings, (workerClass) => workerClass.binding));

      return yield* assemblyError(
        `AgentWorker cannot bind the Durable Object ${plural(invalidBindings.length, "class", "classes")} as ${names}. Binding names must match \`[A-Za-z][A-Za-z0-9_]*\`, because Cloudflare exposes them as \`env\` keys. Fix: give every entry a \`binding\` such as \`"AGENT"\` in \`AgentWorker(...)\`.`,
      );
    }

    const reservedClasses = Arr.filter(
      classes,
      (workerClass) => workerClass.binding === AGENT_WORKER_MODEL_LOCK_BINDING,
    );

    if (reservedClasses.length > 0) {
      return yield* assemblyError(
        `AgentWorker cannot bind ${quoted(Arr.map(reservedClasses, (workerClass) => workerClass.className))} as \`${AGENT_WORKER_MODEL_LOCK_BINDING}\`. The preset binds the model lock's result at \`env.${AGENT_WORKER_MODEL_LOCK_BINDING}\`, so the deploy would replace the namespace with the lock's verdict. Fix: choose another binding than \`${AGENT_WORKER_MODEL_LOCK_BINDING}\` in \`AgentWorker(...)\`.`,
      );
    }

    const repeatedClassNames = duplicates(Arr.map(classes, (workerClass) => workerClass.className));

    if (repeatedClassNames.length > 0) {
      return yield* assemblyError(
        `AgentWorker cannot export the Durable Object ${plural(repeatedClassNames.length, "class", "classes")} ${quoted(repeatedClassNames)} more than once. One migration names each class once, and two entries for the same class would ask Cloudflare to declare it twice. Fix: remove the duplicate entries from \`classes\`.`,
      );
    }

    const repeatedBindings = duplicates(Arr.map(classes, (workerClass) => workerClass.binding));

    if (repeatedBindings.length > 0) {
      return yield* assemblyError(
        `AgentWorker cannot bind ${quoted(repeatedBindings)} to more than one Durable Object class. Cloudflare exposes one namespace per \`env\` key, so the second class would silently replace the first. Fix: give every entry in \`classes\` its own \`binding\`.`,
      );
    }
  });

const validateNames = (options: AgentWorkerPropsOptions): Effect.Effect<void, AgentWorkerError> =>
  Effect.gen(function* () {
    if (Str.trim(options.main).length === 0) {
      return yield* assemblyError(
        "AgentWorker has no entry module to deploy. Alchemy bundles the Worker from `main`, and the Durable Object class the app owns is exported from it. Fix: pass `main: import.meta.url` (or the path to the module that exports the class) in `AgentWorker(...)`.",
      );
    }

    yield* validateClasses(options);

    const bindings = Arr.map(agentWorkerClasses(options), (workerClass) => workerClass.binding);

    const invalidSecrets = Arr.filter(
      Records.keys(options.secrets ?? {}),
      (key) => !bindingPattern.test(key),
    );

    const reservedSecrets = Arr.filter(Records.keys(options.secrets ?? {}), (key) =>
      Arr.contains([...bindings, AGENT_WORKER_MODEL_LOCK_BINDING], key),
    );

    if (invalidSecrets.length > 0) {
      return yield* assemblyError(
        `AgentWorker cannot bind the secrets ${quoted(invalidSecrets)}. Secret names must match \`[A-Za-z][A-Za-z0-9_]*\`, because Cloudflare exposes them as \`env\` keys. Fix: rename the keys in \`AgentWorker({ secrets })\` so they are identifiers such as \`OPENAI_API_KEY\`.`,
      );
    }

    if (reservedSecrets.length > 0) {
      return yield* assemblyError(
        `AgentWorker cannot bind the secrets ${quoted(reservedSecrets)}. The preset owns ${quoted([...bindings, AGENT_WORKER_MODEL_LOCK_BINDING])} for the Durable Object namespaces and the model lock, so a secret with a matching name would silently replace that binding. Fix: rename the secret in \`AgentWorker({ secrets })\`, for example \`OPENAI_API_KEY\`.`,
      );
    }
  });

const missingModels = (): AgentWorkerError =>
  assemblyError(
    "AgentWorker has the deploy-time model lock on but no models to check. `Models.validate` needs the model registry the deployed agent will use. Fix: pass `models` (the same value given to `PiDurable({ models })`) or set `validateModels: false` in `AgentWorker(...)`.",
  );

/**
 * Build the alchemy `Worker` props for one agent Worker: the Durable Object
 * namespace binding the app's class is hosted under, the compatibility date,
 * and the secrets the caller passes.
 *
 * Pure: no Effect, no deploy, no provider import. `AgentWorker` validates the
 * options first; this builder trusts them, including that `binding` is not
 * `AGENT_WORKER_MODEL_LOCK_BINDING`, the name the deploy reserves for the
 * model lock's result.
 */
export const agentWorkerProps = <DurableObject = unknown>(
  options: AgentWorkerPropsOptions<DurableObject>,
): AgentWorkerProps<DurableObject> => {
  const durableObjectBindings = Records.fromEntries(
    Arr.map(
      agentWorkerClasses(options),
      (workerClass) =>
        [
          workerClass.binding,
          {
            kind: "Cloudflare.DurableObject",
            name: workerClass.binding,
            className: workerClass.className,
            storage: "sqlite",
          },
        ] as const,
    ),
  );

  return {
    main: options.main,
    env: {
      ...durableObjectBindings,
      ...secretBindings<DurableObject>(options.secrets),
    },
    compatibility: compatibilityOf(options),
  };
};

const modelLockAction = (models: HarnessOptions["models"], settings: HarnessOptions["settings"]) =>
  Action("AgentWorker.ModelLock", (_input: AgentModelLockInput) =>
    Models.validate({ models, settings }).pipe(Effect.as(modelLockResult)),
  );

const lockModels = (
  name: string,
  models: HarnessOptions["models"],
  settings: HarnessOptions["settings"],
) =>
  Effect.gen(function* () {
    const registry = resolveModels(models);
    const fingerprint = yield* modelLockFingerprint(registry, resolveSettings(settings));
    const catalog = yield* catalogFingerprint();
    const lock = modelLockAction(registry, settings);

    const action = yield* lock(`${name}ModelLock`, { fingerprint, catalog });

    // A whole-resource Output cannot be bound to a Worker's env: alchemy
    // rejects it because it resolves to the Action's raw attributes. Mapping
    // it keeps the Action as the dependency while binding its value.
    return Output.map(action, (value) => value);
  });

/**
 * Deploy one pi-durable agent Worker through alchemy.
 *
 * The app owns its Durable Object class and its `main` module (it composes
 * `CloudflareHost` and `CloudflareAlarm`); the preset owns everything alchemy
 * declares around it — the namespace binding, the compatibility date, the
 * secrets — and, by default, runs `Models.validate` as an Action that the
 * Worker's props depend on, so a deploy that references a model pi-ai does not
 * ship fails before the Worker applies.
 *
 * `declare` is the app's one provider-specific line, because
 * `@alchemy.run/cloudflare` is the app's install, not this package's
 * (the same optional-peer split as `/E2B` and `/Daytona`):
 *
 * ```typescript
 * const Agent = yield* AgentWorker("Agent", {
 *   main: import.meta.url,
 *   className: "AgentObject",
 *   models,
 *   secrets: { OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY") },
 *   declare: (props) => Cloudflare.Worker("Agent", props),
 * });
 * ```
 *
 * @requires alchemy/Stack
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- `AgentWorker` takes the resource's logical id and options together from a stack's `Effect.gen`; a curried or pipeable form would invent a calling convention alchemy's resources do not use.
export const AgentWorker = <A, E = never, R = never, DurableObject = unknown>(
  name: string,
  options: AgentWorkerOptions<A, E, R, DurableObject>,
): Effect.Effect<A, AgentWorkerError | E, R | Stack> =>
  Effect.gen(function* () {
    yield* validateNames(options);

    const props = agentWorkerProps(options);

    if (options.validateModels === false) {
      return yield* options.declare(props);
    }

    const models = options.models;

    if (models === undefined) {
      return yield* missingModels();
    }

    const locked = yield* lockModels(name, models, options.settings);

    return yield* options.declare({
      ...props,
      env: { ...props.env, [AGENT_WORKER_MODEL_LOCK_BINDING]: locked },
    });
  });
