import { createModels, type Models as PiModels, type Provider } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type {
  AgentChange,
  CompactionSettings,
  HarnessOptions,
  HarnessSettings,
} from "@earendil-works/pi-durable";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Records from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { AgentModelError } from "./Errors.ts";

/** A secret pi-ai can turn into a provider API key, with or without Effect's redaction wrapper. */
export type ModelSecret = Redacted.Redacted<string> | { readonly value: string };

/** Provider name to the secret that holds its API key. */
export interface ModelsFromSecrets<R = any> {
  /** Alchemy secrets, or any Effect that resolves to one, keyed by pi-ai provider name. */
  readonly providers: Record<string, Effect.Effect<ModelSecret, never, R>>;
}

type ApiKeyAuth = NonNullable<Provider["auth"]["apiKey"]>;

const reveal = (secret: ModelSecret): string =>
  Redacted.isRedacted(secret) ? Redacted.value(secret) : secret.value;

const sortedNames = (providers: ReadonlyMap<string, Provider>): string =>
  Arr.join(Arr.sort([...providers.keys()], Order.String), "`, `");

const unknownProvider = (name: string, providers: ReadonlyMap<string, Provider>) =>
  AgentModelError.make({
    message: `Models.fromSecrets received the provider "${name}", which pi-ai does not ship. Fix: name one of \`${sortedNames(providers)}\` in \`Models.fromSecrets({ providers })\`.`,
  });

const oauthOnlyProvider = (name: string, providers: ReadonlyMap<string, Provider>) =>
  AgentModelError.make({
    message: `Models.fromSecrets cannot give the provider "${name}" an API key. That pi-ai provider authenticates with OAuth only. Fix: remove "${name}" from \`Models.fromSecrets({ providers })\` and use one of \`${sortedNames(providers)}\`, which accept an API key.`,
  });

const withApiKey = (provider: Provider, apiKey: ApiKeyAuth, secret: string): Provider => ({
  ...provider,
  auth: {
    ...provider.auth,
    apiKey: {
      ...apiKey,
      // Keep the provider's own resolver so provider-specific env (account,
      // gateway, region) still merges around the provisioned key.
      resolve: (input) =>
        apiKey.resolve({
          ...input,
          credential: { type: "api_key", key: secret },
        }),
    },
  },
});

const apiKeyProviders = (providers: ReadonlyMap<string, Provider>): ReadonlyMap<string, Provider> =>
  new Map(Arr.filter([...providers], ([, provider]) => provider.auth.apiKey !== undefined));

/**
 * Build pi-ai models from the API keys alchemy provisioned.
 *
 * Only the named providers are registered, and each keeps its provider's own
 * auth resolver, so provider-specific environment (an account id, a gateway
 * id) still applies around the key. A name pi-ai does not ship, or a provider
 * that only accepts OAuth, fails with `AgentModelError` rather than dropping
 * the secret.
 */
/** Provider name to the `env` key alchemy binds its API key at. */
export interface ModelsFromConfig {
  /** The `env` key alchemy binds, or a secret source, e.g. `{ openai: "OPENAI_API_KEY" }`. */
  readonly providers: Record<string, ModelSecretSource>;
}

type FromSecrets = <R>(
  options: ModelsFromSecrets<R>,
) => Effect.Effect<PiModels, AgentModelError, R>;

/**
 * A model secret as the deploy resolves it: the `env` key alchemy binds, a
 * literal `Redacted`, or any Effect that resolves to one (a `Config`, a
 * resource output).
 */
export type ModelSecretSource =
  | string
  | ModelSecret
  | Effect.Effect<ModelSecret, Config.ConfigError>;

const secretEffect = (
  source: ModelSecretSource,
): Effect.Effect<ModelSecret, Config.ConfigError> => {
  if (Schema.is(Schema.String)(source)) return Config.Redacted(source);

  if (Effect.isEffect(source)) return source;

  return Effect.succeed(source);
};

/**
 * Build the same models from alchemy `Config` keys or a secret already in hand,
 * so the app never reads `env` itself:
 *
 * Alchemy binds each `Config` read in a Worker's Construction phase while the
 * stack plans and re-reads it from the instance's environment at runtime. The
 * same code inside a Durable Object constructor only reads the binding the
 * Worker already declares, so that Worker still needs the key in its `env`
 * (for example `OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY")`). A provider
 * or key pi-ai cannot use dies with `AgentModelError`, because the deploy is
 * what has to fail; a missing `Config` stays a `ConfigError` the caller's init
 * may declare.
 */
type FromConfig = (options: ModelsFromConfig) => Effect.Effect<PiModels, Config.ConfigError>;

const fromConfig: FromConfig = (options) =>
  Effect.gen(function* () {
    const secrets = yield* Effect.forEach(
      Records.toEntries(options.providers),
      ([name, source]) =>
        Effect.map(
          secretEffect(source),
          (secret): readonly [string, Effect.Effect<ModelSecret>] => [name, Effect.succeed(secret)],
        ),
      { concurrency: 1 },
    );

    return yield* fromSecrets({ providers: Records.fromEntries(secrets) }).pipe(
      Effect.catchTag("AgentModelError", Effect.die),
    );
  });

const fromSecrets: FromSecrets = <R>(options: ModelsFromSecrets<R>) =>
  Effect.gen(function* () {
    const providers = new Map(
      Arr.map(builtinProviders(), (provider): [string, Provider] => [provider.id, provider]),
    );

    const keyProviders = apiKeyProviders(providers);

    const configured = yield* Effect.forEach(
      Records.toEntries(options.providers),
      ([name, secret]) =>
        Effect.gen(function* () {
          const provider = providers.get(name);

          if (provider === undefined) {
            return yield* unknownProvider(name, providers);
          }

          const apiKey = provider.auth.apiKey;

          if (apiKey === undefined) {
            return yield* oauthOnlyProvider(name, keyProviders);
          }

          const value = yield* secret;

          return withApiKey(provider, apiKey, reveal(value));
        }),
      { concurrency: 1 },
    );

    const models = createModels();
    yield* Effect.forEach(
      configured,
      (provider) => Effect.sync(() => models.setProvider(provider)),
      { concurrency: 1 },
    );

    return models;
  });

/** A model reference the deploy expects pi-ai's catalog to resolve. */
interface ModelReference {
  readonly provider: string;
  readonly modelId: string;
}

const ModelReferenceSchema = Schema.Struct({
  provider: Schema.String,
  modelId: Schema.String,
});

const ModelIdentitySchema = Schema.Struct({
  provider: Schema.String,
  id: Schema.String,
});

const ModelFieldSchema = Schema.Union([Schema.String, ModelReferenceSchema, ModelIdentitySchema]);

type ModelField = typeof ModelFieldSchema.Type;

/**
 * The model-bearing fields of a settings tree: `model` on a tool (or an
 * extension), and the same field in a tool's own `settings`, repeated down its
 * nested tools. `HarnessSettings` does not name these tool-specific fields,
 * so the walk is structural and ignores everything else.
 */
interface ToolModelFields {
  readonly name?: string;
  readonly model?: ModelField;
  readonly settings?: ToolModelFields;
  readonly tools?: readonly ToolModelFields[];
  readonly extensions?: readonly ToolModelFields[];
}

const ToolModelFieldsSchema: Schema.Codec<ToolModelFields, ToolModelFields> = Schema.suspend(
  (): Schema.Codec<ToolModelFields, ToolModelFields> =>
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      model: Schema.optionalKey(ModelFieldSchema),
      settings: Schema.optionalKey(ToolModelFieldsSchema),
      tools: Schema.optionalKey(ToolModelFieldsSchema.pipe(Schema.Array)),
      extensions: Schema.optionalKey(ToolModelFieldsSchema.pipe(Schema.Array)),
    }),
);

const isString = Schema.is(Schema.String);

type ReaderCandidate = HarnessOptions["models"] | NonNullable<HarnessOptions["settings"]>;

type SettingsReader = Exclude<NonNullable<HarnessOptions["settings"]>, HarnessSettings>;

type ModelOverrides = NonNullable<CompactionSettings["modelOverrides"]>;

const isReader = (value: ReaderCandidate) => Schema.is(Schema.instanceOf(Function))(value);

const isModelsReader = (models: HarnessOptions["models"]): models is () => PiModels =>
  isReader(models);

const isSettingsReader = (
  settings: NonNullable<HarnessOptions["settings"]>,
): settings is SettingsReader => isReader(settings);

const resolveModels = (models: HarnessOptions["models"]): PiModels =>
  isModelsReader(models) ? models() : models;

const resolveSettings = (settings: HarnessOptions["settings"]): Option.Option<HarnessSettings> =>
  Option.flatMap(Option.fromNullishOr(settings), (value) =>
    isSettingsReader(value) ? Option.fromNullishOr(value()) : Option.some(value),
  );

const referenceFromString = (value: string): Option.Option<ModelReference> =>
  Option.flatMap(Str.indexOf("/")(value), (slash) => {
    if (slash <= 0 || slash === Str.length(value) - 1) return Option.none();

    return Option.some({
      provider: Str.slice(0, slash)(value),
      modelId: Str.slice(slash + 1)(value),
    });
  });

const referencesFromModelField = (field: ModelField): ReadonlyArray<ModelReference> => {
  if (isString(field)) {
    return Option.match(referenceFromString(field), {
      onNone: () => [],
      onSome: (reference) => [reference],
    });
  }

  const modelId = "modelId" in field ? field.modelId : field.id;

  return [{ provider: field.provider, modelId }];
};

const optionalReferences = <A>(
  value: Option.Option<A>,
  collect: (value: A) => ReadonlyArray<ModelReference>,
): ReadonlyArray<ModelReference> => Option.match(value, { onNone: () => [], onSome: collect });

const referencesFromToolFields = (fields: ToolModelFields): ReadonlyArray<ModelReference> =>
  Arr.flatten([
    optionalReferences(Option.fromNullishOr(fields.model), referencesFromModelField),
    optionalReferences(Option.fromNullishOr(fields.settings), referencesFromToolFields),
    Arr.flatMap(fields.tools ?? [], referencesFromToolFields),
    Arr.flatMap(fields.extensions ?? [], referencesFromToolFields),
  ]);

const referencesFromOverrides = (
  overrides: Option.Option<ModelOverrides>,
): ReadonlyArray<ModelReference> =>
  Option.match(overrides, {
    onNone: () => [],
    onSome: (value) =>
      Arr.flatMap(Records.keys(value), (key) =>
        Option.match(referenceFromString(key), {
          onNone: () => [],
          onSome: (reference) => [reference],
        }),
      ),
  });

const referencesFromAgent = (agent: Option.Option<AgentChange>): ReadonlyArray<ModelReference> =>
  Option.match(agent, {
    onNone: () => [],
    onSome: (value) =>
      Option.match(Option.fromNullishOr(value.model), {
        onNone: () => [],
        onSome: (model) =>
          Option.match(Schema.decodeOption(ModelReferenceSchema)(model), {
            onNone: () => [],
            onSome: (reference) => [reference],
          }),
      }),
  });

const referencesFromSettings = (
  settings: Option.Option<HarnessSettings>,
): ReadonlyArray<ModelReference> =>
  Option.match(settings, {
    onNone: () => [],
    onSome: (value) => {
      const fields = Schema.decodeOption(ToolModelFieldsSchema)(value);

      return Option.match(fields, {
        onNone: () => [],
        onSome: referencesFromToolFields,
      });
    },
  });

const referenceKey = (reference: ModelReference): string =>
  `${reference.provider}/${reference.modelId}`;

const uniqueReferences = (
  references: ReadonlyArray<ModelReference>,
): ReadonlyArray<ModelReference> =>
  Arr.dedupeWith(references, (left, right) => referenceKey(left) === referenceKey(right));

const providerModels = (provider: Provider): ReadonlyArray<{ readonly id: string }> =>
  provider.getAllModels === undefined ? provider.getModels() : provider.getAllModels();

/** The builtin pi-ai catalog as `provider:model` strings, sorted. */
export const builtinCatalog = (): ReadonlyArray<string> =>
  Arr.sort(
    Arr.map(
      builtinProviders(),
      (provider) =>
        `${provider.id}:${Arr.join(
          Arr.sort(
            Arr.map(providerModels(provider), (model) => model.id),
            Order.String,
          ),
          ",",
        )}`,
    ),
    Order.String,
  );

const knownIds = (
  provider: string,
  models: PiModels,
  builtins: ReadonlyMap<string, Provider>,
): ReadonlyArray<string> => {
  const builtin = builtins.get(provider);

  const fromBuiltin =
    builtin === undefined ? [] : Arr.map(providerModels(builtin), (model) => model.id);

  return Arr.sort(
    Arr.dedupe([...Arr.map(models.getAllModels(provider), (model) => model.id), ...fromBuiltin]),
    Order.String,
  );
};

const isKnown = (
  reference: ModelReference,
  models: PiModels,
  builtins: ReadonlyMap<string, Provider>,
): boolean => {
  if (models.getProvider(reference.provider) === undefined && !builtins.has(reference.provider)) {
    return false;
  }

  return Arr.some(knownIds(reference.provider, models, builtins), (id) => id === reference.modelId);
};

const quoteNames = (names: ReadonlyArray<string>): string => `\`${Arr.join(names, "`, `")}\``;

const lockMessage = (
  unknown: ReadonlyArray<ModelReference>,
  models: PiModels,
  builtins: ReadonlyArray<Provider>,
): string => {
  const builtinById = new Map(
    Arr.map(builtins, (provider): [string, Provider] => [provider.id, provider]),
  );

  const unknownNames = Arr.sort(Arr.map(unknown, referenceKey), Order.String);

  const providers = Arr.sort(
    Arr.dedupe(Arr.map(unknown, (reference) => reference.provider)),
    Order.String,
  );

  const known = Arr.flatMap(providers, (provider) => {
    const ids = knownIds(provider, models, builtinById);

    return ids.length === 0 ? [] : [`${provider} (${quoteNames(ids)})`];
  });

  const missingProviders = Arr.filter(
    providers,
    (provider) =>
      models.getProvider(provider) === undefined && builtinById.get(provider) === undefined,
  );

  const validProviders = Arr.sort(
    Arr.dedupe([
      ...Arr.map(models.getProviders(), (provider) => provider.id),
      ...Arr.map(builtins, (provider) => provider.id),
    ]),
    Order.String,
  );

  const knownFix =
    known.length === 0
      ? 'Replace them with an id the provider ships; `Models.getModels("<provider>")` lists the configured catalog.'
      : `Replace them with an id the provider ships: ${Arr.join(known, "; ")}.`;

  const providerFix =
    missingProviders.length === 0
      ? ""
      : ` Register ${quoteNames(missingProviders)} with \`Models.fromSecrets({ providers })\`; pi-ai ships ${quoteNames(validProviders)}.`;

  return `The deploy references model ids that pi-ai does not ship: ${quoteNames(unknownNames)}. An unknown id would fail only when the harness asks a provider at run time. Fix: ${knownFix}${providerFix}`;
};

/** What `Models.validate` checks: the model access and settings a Harness opens with. */
export interface ModelLockOptions {
  readonly models: HarnessOptions["models"];
  readonly settings?: HarnessOptions["settings"];
  /** The conversation's starting agent change; its `model` is validated too. */
  // oxlint-disable-next-line enfect/prefer-option-over-null -- an absent `agent` is the caller's optional definition field; the lock converts it once.
  readonly agent?: AgentChange | undefined;
}

/**
 * The deploy-time model lock: fail before a deploy when a settings reference
 * names a model the configured catalog does not ship.
 *
 * It reads `modelOverrides` keys and the `model` fields of tool settings, then
 * resolves each against the configured registry plus pi-ai's builtin catalog.
 * One failure lists every unknown id, so a deploy does not need a fix-and-retry
 * loop for each typo.
 */
export const validate = (options: ModelLockOptions): Effect.Effect<void, AgentModelError> =>
  Effect.gen(function* () {
    const models = resolveModels(options.models);
    const settings = resolveSettings(options.settings);
    const agent = Option.fromNullishOr(options.agent);

    const references = uniqueReferences(
      Arr.flatten([
        referencesFromAgent(agent),
        referencesFromOverrides(
          Option.flatMap(settings, (value) =>
            Option.fromNullishOr(value.compaction?.modelOverrides),
          ),
        ),
        referencesFromSettings(settings),
      ]),
    );

    const builtins = builtinProviders();

    const builtinById = new Map(
      Arr.map(builtins, (provider): [string, Provider] => [provider.id, provider]),
    );

    const unknown = Arr.filter(references, (reference) => !isKnown(reference, models, builtinById));

    if (unknown.length === 0) return;

    return yield* AgentModelError.make({ message: lockMessage(unknown, models, builtins) });
  });

/** Model access from alchemy config or secrets, plus the deploy-time model lock. */
export const Models = {
  fromConfig,
  fromSecrets,
  validate,
};
