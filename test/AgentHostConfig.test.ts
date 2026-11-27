// oxlint-disable effecttsgo/unstable-api-usage -- `effect/Arbitrary` is the generative engine the pinned Effect release ships; it has no stable alternative, and this suite uses only generators, `checkEffect`, and `formatCheckFailure`.
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, type HarnessOptions } from "@earendil-works/pi-durable";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as S from "effect/String";
import { define, isAgentDefinition } from "../src/Agent.ts";
import {
  agentHarnessOptions,
  definitionConflict,
  hostErrors,
  type AgentConfig,
  type AgentDefinitionRef,
} from "../src/AgentHost.ts";
import { toAgentConfig, type PiDurableOptions } from "../src/PiDurable.ts";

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

const models = createModels();

const registry = createRegistry();

const settings: NonNullable<PiDurableOptions["settings"]> = {};

const env: NonNullable<PiDurableOptions["env"]> = () => undefined;

const conversationCreated: NonNullable<PiDurableOptions["conversationCreated"]> = () => undefined;

const agent = { model: { provider: "faux", modelId: "faux-1" } };

const onReport: NonNullable<PiDurableOptions["onReport"]> = () => undefined;

const telemetry: NonNullable<PiDurableOptions["telemetry"]> = {
  startSpan: () => Promise.reject(new Error("The property test never starts a span")),
};

const definition: AgentDefinitionRef = {
  agentName: "ConfigAgent",
  definitionId: Symbol("config"),
};

const wake = () => undefined;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** Which optional caller fields a generated case supplies. */
const PresenceSchema = Schema.Struct({
  definition: Schema.Boolean,
  registry: Schema.Boolean,
  settings: Schema.Boolean,
  env: Schema.Boolean,
  conversationCreated: Schema.Boolean,
  agent: Schema.Boolean,
  onReport: Schema.Boolean,
  telemetry: Schema.Boolean,
});

type Presence = typeof PresenceSchema.Type;

const presence = Arbitrary.schema(PresenceSchema);

type ConfigOptions = Mutable<Partial<PiDurableOptions>> & {
  readonly models: PiDurableOptions["models"];
  definition?: AgentDefinitionRef;
};

const optionsOf = (flags: Presence): ConfigOptions => {
  const options: ConfigOptions = { models };

  if (flags.definition) options.definition = definition;

  if (flags.registry) options.registry = registry;

  if (flags.settings) options.settings = settings;

  if (flags.env) options.env = env;

  if (flags.conversationCreated) options.conversationCreated = conversationCreated;

  if (flags.agent) options.agent = agent;

  if (flags.onReport) options.onReport = onReport;

  if (flags.telemetry) options.telemetry = telemetry;

  return options;
};

const has = (value: AgentConfig | HarnessOptions, key: string): boolean =>
  Object.getOwnPropertyDescriptor(value, key) !== undefined;

describe("toAgentConfig", () => {
  property("normalizes exactly the options it is given", presence, (flags) => {
    const config = toAgentConfig(optionsOf(flags));

    return (
      config.models === models &&
      (flags.registry ? config.registry === registry : config.registry !== undefined) &&
      (flags.definition
        ? has(config, "definition") && config.definition === definition
        : !has(config, "definition")) &&
      (flags.settings
        ? has(config, "settings") && config.settings === settings
        : !has(config, "settings")) &&
      (flags.env ? has(config, "env") && config.env === env : !has(config, "env")) &&
      (flags.conversationCreated
        ? has(config, "conversationCreated") && config.conversationCreated === conversationCreated
        : !has(config, "conversationCreated")) &&
      (flags.agent ? has(config, "agent") && config.agent === agent : !has(config, "agent")) &&
      (flags.onReport
        ? has(config, "onReport") && config.onReport === onReport
        : !has(config, "onReport")) &&
      (flags.telemetry
        ? has(config, "telemetry") && config.telemetry === telemetry
        : !has(config, "telemetry"))
    );
  });

  property(
    "returns a definition's own normalized config",
    Arbitrary.schema(Schema.String),
    (name) => {
      const named = define(name, { models });
      const config = toAgentConfig(named);

      return (
        isAgentDefinition(named) &&
        named.agentName === name &&
        named.config.definition?.agentName === name &&
        named.config.definition?.definitionId === named.definitionId &&
        config === named.config
      );
    },
  );
});

/** Which optional config and wake fields a generated Harness projection carries. */
const HarnessPresenceSchema = Schema.Struct({
  settings: Schema.Boolean,
  env: Schema.Boolean,
  conversationCreated: Schema.Boolean,
  agent: Schema.Boolean,
  onReport: Schema.Boolean,
  telemetry: Schema.Boolean,
  definition: Schema.Boolean,
  wake: Schema.Boolean,
});

type HarnessPresence = typeof HarnessPresenceSchema.Type;

const harnessPresence = Arbitrary.schema(HarnessPresenceSchema);

type ConfigDraft = Mutable<Partial<AgentConfig>> & {
  readonly models: AgentConfig["models"];
  readonly registry: AgentConfig["registry"];
};

const harnessConfigOf = (flags: HarnessPresence): AgentConfig => {
  const config: ConfigDraft = { models, registry };

  if (flags.settings) config.settings = settings;

  if (flags.env) config.env = env;

  if (flags.conversationCreated) config.conversationCreated = conversationCreated;

  if (flags.agent) config.agent = agent;

  if (flags.onReport) config.onReport = onReport;

  if (flags.telemetry) config.telemetry = telemetry;

  if (flags.definition) config.definition = definition;

  return config;
};

describe("agentHarnessOptions", () => {
  property(
    "projects Harness-wide config and drops per-conversation identity",
    harnessPresence,
    (flags) => {
      const config = harnessConfigOf(flags);
      const options = agentHarnessOptions(config, flags.wake ? wake : undefined);

      return (
        options.models === models &&
        options.registry === registry &&
        (flags.settings
          ? has(options, "settings") && options.settings === settings
          : !has(options, "settings")) &&
        (flags.env ? has(options, "env") && options.env === env : !has(options, "env")) &&
        (flags.conversationCreated
          ? has(options, "conversationCreated") &&
            options.conversationCreated === conversationCreated
          : !has(options, "conversationCreated")) &&
        (flags.onReport
          ? has(options, "onReport") && options.onReport === onReport
          : !has(options, "onReport")) &&
        (flags.telemetry
          ? has(options, "telemetry") && options.telemetry === telemetry
          : !has(options, "telemetry")) &&
        (flags.wake
          ? has(options, "onWake") && options.onWake === wake
          : !has(options, "onWake")) &&
        !has(options, "agent") &&
        !has(options, "definition")
      );
    },
  );
});

const wordingCase = Arbitrary.schema(
  Schema.Struct({
    platform: Schema.Literals(["Cloudflare", "Rivet", "Memory"]),
    open: Schema.Literals(["open the host once", "keep the scope alive"]),
    storage: Schema.Literals(["SQLite storage", "actor storage"]),
    storageFix: Schema.Literals(["run the migration", "redeploy the worker"]),
    alarmWriter: Schema.Literals(["setAlarm", "the actor alarm"]),
    alarmFix: Schema.Literals(["enable alarms", "retry the alarm write"]),
    missingCause: Schema.Literals(["no host memo", "no open host"]),
    closedCause: Schema.Literals(["closed scope", "reset activation"]),
  }),
);

describe("hostErrors", () => {
  property("words every failure for the platform it is given", wordingCase, (wording) => {
    const errors = hostErrors(wording);
    const cause = new Error("the platform rejected the write");
    const starts = [errors.start("could not open", cause), errors.missing(), errors.closedHost()];

    const requests = [
      errors.alarm(cause),
      errors.wake(cause),
      errors.resume(cause),
      errors.closedRequest(),
    ];

    const messages = Arr.map([...starts, ...requests], (error) => error.message);

    return (
      Arr.every(messages, (message) => S.includes(wording.platform)(message)) &&
      Arr.every(messages, (message) => S.includes("Fix:")(message)) &&
      Arr.every(starts, (error) => Predicate.isTagged(error, "AgentStartError")) &&
      Arr.every(requests, (error) => Predicate.isTagged(error, "AgentRequestError")) &&
      S.includes(wording.storageFix)(errors.start("could not open", cause).message) &&
      S.includes(wording.alarmFix)(errors.alarm(cause).message) &&
      S.includes(wording.open)(errors.missing().message) &&
      S.includes(wording.open)(errors.closedHost().message) &&
      S.includes(wording.open)(errors.closedRequest().message)
    );
  });
});

const alphaId = Symbol("alpha");

const betaId = Symbol("beta");

const refs = {
  alpha: { agentName: "Alpha", definitionId: alphaId },
  beta: { agentName: "Beta", definitionId: betaId },
  alphaAlias: { agentName: "Alpha Renamed", definitionId: alphaId },
} satisfies Record<string, AgentDefinitionRef>;

const ReferenceChoiceSchema = Schema.Literals(["none", "alpha", "beta", "alphaAlias"]);

type ReferenceChoice = typeof ReferenceChoiceSchema.Type;

const referenceChoice = Arbitrary.schema(ReferenceChoiceSchema);

const referenceOf = (choice: ReferenceChoice): Option.Option<AgentDefinitionRef> =>
  choice === "none" ? Option.none() : Option.some(refs[choice]);

const labelOf = (choice: ReferenceChoice): string =>
  choice === "none" ? "anonymous options" : refs[choice].agentName;

describe("definitionConflict", () => {
  property(
    "conflicts exactly when the definition identities differ",
    Arbitrary.all({ hosted: referenceChoice, asked: referenceChoice }),
    ({ hosted, asked }) => {
      const hostedRef = referenceOf(hosted);
      const askedRef = referenceOf(asked);

      const sameIdentity =
        Option.isNone(hostedRef) && Option.isNone(askedRef)
          ? true
          : Option.isSome(hostedRef) &&
            Option.isSome(askedRef) &&
            hostedRef.value.definitionId === askedRef.value.definitionId;

      const conflict = definitionConflict(hostedRef, askedRef);

      if (sameIdentity) return Option.isNone(conflict);

      if (Option.isNone(conflict)) return false;

      return (
        Predicate.isTagged(conflict.value, "AgentHostConflict") &&
        S.includes(labelOf(hosted))(conflict.value.message) &&
        S.includes(labelOf(asked))(conflict.value.message) &&
        S.includes("Fix:")(conflict.value.message)
      );
    },
  );
});
