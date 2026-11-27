import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  Harness,
  type AgentChange,
  type Conversation,
  type HarnessOptions,
  type Storage,
  type Wake,
} from "@earendil-works/pi-durable";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { AgentHostConflict, AgentRequestError, AgentStartError } from "./Errors.ts";

/** The identity of one `Agent.define` call, carried by the config its callers ask a host to serve. */
export interface AgentDefinitionRef {
  readonly agentName: string;
  /** Unique per definition; hosts compare this, never the config object. */
  readonly definitionId: symbol;
}

/**
 * What a platform needs to open one agent's Harness.
 *
 * A host instance serves exactly one conversation: a Durable Object, a Rivet
 * actor, or a test's layer is scoped to it. Storage is the platform's, so it
 * is not a field here; two agents in one process need two hosts.
 */
export interface AgentConfig {
  readonly models: HarnessOptions["models"];
  readonly registry: HarnessOptions["registry"];
  /** Run settings, read at each use by the Harness. */
  readonly settings?: HarnessOptions["settings"];
  /** Builds the conversation's environment (files, processes) at each use. */
  readonly env?: HarnessOptions["env"];
  /** Runs in every commit that creates or forks a conversation. */
  readonly conversationCreated?: HarnessOptions["conversationCreated"];
  /**
   * The agent change a new conversation starts with, such as its model. It is
   * a per-conversation option of `Harness.root`, `createConversation`, and
   * `fork`, never a Harness-wide option, so it stays out of
   * `agentHarnessOptions`.
   */
  readonly agent?: AgentChange;
  /** Receives failures that do not fail the calling operation. */
  readonly onReport?: HarnessOptions["onReport"];
  /** Host-owned admission, phase, and tool telemetry; its propagation context joins the caller's trace. */
  readonly telemetry?: HarnessOptions["telemetry"];
  /** Present when the caller passed an `AgentDefinition`; hosts reject a second, different definition. */
  readonly definition?: AgentDefinitionRef;
}

/** One open Harness and the conversation it drives. */
export interface RunningAgent {
  readonly harness: Harness;
  readonly conversation: Conversation;
}

/** Which kind of process carries the agent. */
export type AgentHostKind = "memory" | "cloudflare" | "rivet";

/**
 * How agents are hosted: opened in this process, or by the platform object
 * that owns the conversation.
 *
 * `PiDurable(options)` consumes this service; `MemoryHost` provides it for
 * tests and local work, and the Cloudflare/Rivet layers provide it once their
 * alarms are wired. Implementations MUST cache one Harness per host: two
 * `PiDurable` calls on the same host share one conversation and its state.
 */
export interface AgentHostService {
  readonly kind: AgentHostKind;
  /** Open the conversation's Harness, or return the one this host already opened. */
  readonly acquire: (
    config: AgentConfig,
  ) => Effect.Effect<RunningAgent, AgentStartError | AgentHostConflict>;
  /**
   * Hand the current wake to the platform before a call that can start work.
   * A host with no running agent does nothing: arming never opens one.
   */
  readonly arm: Effect.Effect<void, AgentRequestError>;
}

/** The agent platform `PiDurable` requires. */
export class AgentHost extends Context.Service<AgentHost, AgentHostService>()(
  "@potion.run/pi-alchemy/AgentHost",
) {}

const servedLabel = (definition: Option.Option<AgentDefinitionRef>): string =>
  Option.match(definition, {
    onNone: () => "anonymous options",
    onSome: (ref) => `the agent "${ref.agentName}"`,
  });

const fixFor = (asked: Option.Option<AgentDefinitionRef>): string =>
  Option.match(asked, {
    onNone: () => "keep every caller on the host's first configuration",
    onSome: (ref) =>
      `provide a second host layer for "${ref.agentName}" (\`Layer.provide(Agent.layer(${ref.agentName}), MemoryHost())\`) or use a separate Durable Object/actor`,
  });

const conflictError = (
  hosted: Option.Option<AgentDefinitionRef>,
  asked: Option.Option<AgentDefinitionRef>,
): AgentHostConflict =>
  AgentHostConflict.make({
    message: `The host already serves ${servedLabel(hosted)}. It was asked to serve ${servedLabel(asked)}. One host opens one Harness, and its registry and settings are Harness-wide. Fix: ${fixFor(asked)}.`,
    cause: new Error(`Agent definition conflict: ${servedLabel(hosted)} vs ${servedLabel(asked)}`),
  });

/**
 * Whether a host may return the Harness it already opened for `asked`.
 *
 * Only the definition symbol is compared: models, registries, and callbacks
 * have no meaningful structural identity here. Anonymous callers keep the
 * legacy first-wins behavior when no definition was ever recorded.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- both arguments are the comparison; a pipeable form would make the hosted definition the `this`, not a value.
export const definitionConflict = (
  hosted: Option.Option<AgentDefinitionRef>,
  asked: Option.Option<AgentDefinitionRef>,
): Option.Option<AgentHostConflict> => {
  if (Option.isNone(hosted) && Option.isNone(asked)) return Option.none();

  if (
    Option.isSome(hosted) &&
    Option.isSome(asked) &&
    hosted.value.definitionId === asked.value.definitionId
  ) {
    return Option.none();
  }

  return Option.some(conflictError(hosted, asked));
};

// ---------------------------------------------------------------- the host kernel

/**
 * A platform's single alarm register, and the reset it can force. Cloudflare
 * supplies both; a Rivet actor has the register and no reset.
 */
export interface AgentHostAlarm {
  set(at: number): Promise<void>;
  // oxlint-disable-next-line enfect/prefer-option-over-null -- `getAlarm()` is the platform's native contract, where `null` means unset; the kernel passes it through unchanged.
  get(): Promise<number | null>;
  delete(): Promise<void>;
  abort?(reason?: string): void;
}

/** The typed failures a platform's host reports, worded for that platform. */
export interface AgentHostErrors {
  readonly start: (what: string, cause: unknown) => AgentStartError;
  readonly alarm: (cause: unknown) => AgentRequestError;
  readonly wake: (cause: unknown) => AgentRequestError;
  readonly resume: (cause: unknown) => AgentRequestError;
  readonly missing: () => AgentStartError;
  readonly closedHost: () => AgentStartError;
  readonly closedRequest: () => AgentRequestError;
}

/**
 * The platform-specific nouns and fixes a host's typed failures use. Every
 * platform shares one message shape; only these words change.
 */
export interface HostErrorWording {
  /** The platform noun: "Cloudflare", "Rivet". */
  readonly platform: string;
  /**
   * The fix clause naming how the app opens the host and keeps its scope, used
   * verbatim for a missing or closed host: `build \`CloudflareHost(ctx)\` once
   * in the Durable Object constructor and keep its scope for the object's
   * lifetime`.
   */
  readonly open: string;
  /** What holds the storage, for `start`: "Durable Object's SQLite storage". */
  readonly storage: string;
  /** The storage fix sentence after `Fix:` (platform-specific migration/setup advice). */
  readonly storageFix: string;
  /** What writes the alarm, for `alarm`: "Durable Object's `setAlarm` or `deleteAlarm`". */
  readonly alarmWriter: string;
  /** The alarm fix sentence after `Fix:`. */
  readonly alarmFix: string;
  /** A cause description for the missing-host error, e.g. "No CloudflareHost memo for this Durable Object state". */
  readonly missingCause: string;
  /** A cause description for the closed-host errors. */
  readonly closedCause: string;
}

/**
 * The typed failures every platform reports, worded for that platform. A host
 * supplies its nouns and fixes; the failure tags and the message shape stay
 * shared, so no platform drifts from the house format.
 */
export const hostErrors = (wording: HostErrorWording): AgentHostErrors => ({
  start: (what, cause) =>
    AgentStartError.make({
      message: `The ${wording.platform} agent ${what}. The ${wording.storage} rejected it. Fix: ${wording.storageFix}`,
      cause,
    }),
  alarm: (cause) =>
    AgentRequestError.make({
      message: `The ${wording.platform} agent could not arm its alarm. The ${wording.alarmWriter} rejected. Fix: ${wording.alarmFix}`,
      cause,
    }),
  wake: (cause) =>
    AgentRequestError.make({
      message: `The ${wording.platform} agent could not read its wake state. The Harness is closed or failed. Fix: reopen the agent with a host whose scope is still open, and do not arm or resume after the Harness closes.`,
      cause,
    }),
  resume: (cause) =>
    AgentRequestError.make({
      message: `The ${wording.platform} agent could not resume its Harness. The Harness is closed or failed. Fix: reopen the agent with a host whose scope is still open, and do not call \`resume()\` after the Harness closes.`,
      cause,
    }),
  missing: () =>
    AgentStartError.make({
      message: `The ${wording.platform} alarm found no host. The host was never opened or its scope closed, so the alarm has no Harness to resume. Fix: ${wording.open}.`,
      cause: new Error(wording.missingCause),
    }),
  closedHost: () =>
    AgentStartError.make({
      message: `The ${wording.platform} host is closed. Its scope owns the Harness, so no new Harness can open after the scope closes. Fix: ${wording.open}; do not acquire after the layer's scope closes.`,
      cause: new Error(wording.closedCause),
    }),
  closedRequest: () =>
    AgentRequestError.make({
      message: `The ${wording.platform} host is closed. Its scope owns the Harness, so arming a wake after the scope closes would write an alarm for work that cannot run. Fix: ${wording.open}.`,
      cause: new Error(wording.closedCause),
    }),
});

/** The seam steps a crash test can stop at. Each is a place the process may die mid-open, mid-arm, or mid-alarm. */
export const HostFailpointLocations = [
  "acquire:after-fallback",
  "acquire:before-open",
  "acquire:after-open",
  "arm:before-write",
  "arm:after-write",
  "alarm:before-resume",
  "alarm:after-resume",
] as const;

export type HostFailpointLocation = (typeof HostFailpointLocations)[number];

/**
 * Test-only fault injection at the host seam. A handler must defect, never
 * fail: a hit simulates the process dying at that step, so no host may catch
 * it. Omit it in production.
 */
export type HostFailpointHandler = (location: HostFailpointLocation) => Effect.Effect<void>;

/**
 * What one platform supplies to host an agent on its process: how to open the
 * conversation's storage, its single alarm, and how to word a failure. The
 * memoization, wake order, and fallback alarm below are shared by every host.
 */
export interface AgentHostPlatform {
  readonly kind: AgentHostKind;
  /** Open the Harness's durable storage. */
  readonly openStorage: () => Promise<Storage>;
  readonly alarm: AgentHostAlarm;
  readonly errors: AgentHostErrors;
  /** A crash test's injection point; omit it in production. */
  readonly failpoint?: HostFailpointHandler;
}

/**
 * A host owns one memoized Harness and the scope that closes it. The weak map
 * keys on the platform's instance state, so the host layer and the alarm
 * handler share one Harness and one register.
 */
export interface HostMemo {
  readonly lifetime: Scope.Closeable;
  readonly gate: Semaphore.Semaphore;
  readonly running: Ref.Ref<Option.Option<RunningAgent>>;
  /** The definition the open Harness serves, compared on every later acquire. */
  readonly hostedDefinition: Ref.Ref<Option.Option<AgentDefinitionRef>>;
  /** A failed `onWake` has no caller to fail; the next alarm reports it. */
  readonly wakeFailure: { value: Option.Option<AgentRequestError> };
  /** Every alarm write for this instance runs through this one queue. */
  readonly alarmWrites: { tail: Promise<void> };
  /** Live layer builds that share this memo. The last close releases it. */
  refs: number;
  closed: boolean;
}

const hosts = new WeakMap<object, HostMemo>();

// oxlint-disable-next-line effecttsgo/global-date -- an alarm is wall-clock epoch milliseconds, the clock the platform fires on; Effect's `Clock` can be test-controlled and would arm an alarm the object never reaches.
const alarmClock = () => Date.now();

/**
 * The host memo for one platform instance, created on first use. Two layer
 * builds over the same key share one Harness; a fresh key is a fresh host.
 * Every call retains the memo, so pair it with `releaseHostMemo` on the same
 * scope; the last release closes the Harness.
 */
export const hostMemo = <Key extends object>(key: Key): HostMemo => {
  const existing = hosts.get(key);

  if (existing !== undefined) {
    existing.refs += 1;

    return existing;
  }

  const memo: HostMemo = {
    lifetime: Scope.makeUnsafe(),
    gate: Semaphore.makeUnsafe(1),
    running: Ref.makeUnsafe(Option.none<RunningAgent>()),
    hostedDefinition: Ref.makeUnsafe(Option.none<AgentDefinitionRef>()),
    wakeFailure: { value: Option.none() },
    alarmWrites: { tail: Promise.resolve() },
    refs: 1,
    closed: false,
  };

  hosts.set(key, memo);

  return memo;
};

/**
 * Release one layer build's claim on a memo. A second build over the same key
 * shares the memo, so the Harness closes only when the last build's scope
 * closes; the map then forgets the memo, and a later build opens a fresh one.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the key and its memo are the whole input; a pipeable form would make the memo the `this` and invite releasing a memo that belongs to another key.
export const releaseHostMemo = <Key extends object>(
  key: Key,
  memo: HostMemo,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (memo.refs > 1) {
      memo.refs -= 1;

      return;
    }

    memo.refs = 0;
    memo.closed = true;

    if (hosts.get(key) === memo) hosts.delete(key);

    yield* Scope.close(memo.lifetime, Exit.void);
  });

/**
 * Append one alarm write to the memo's queue. A later call must not be able to
 * resolve before an earlier one: the platform's register is last-write-wins,
 * and a slow `setAlarm` resolving late would restore an outdated wake.
 */
const enqueueAlarm = (memo: HostMemo, write: () => Promise<void>): Promise<void> => {
  const next = memo.alarmWrites.tail.then(
    () => write(),
    () => write(),
  );

  memo.alarmWrites.tail = next.catch(() => undefined);

  return next;
};

const failpoint = (platform: AgentHostPlatform, location: HostFailpointLocation) =>
  platform.failpoint === undefined ? Effect.void : platform.failpoint(location);

const alarmTime = (wake: Wake, now: number) => {
  const heartbeat = wake.active ? now + 60_000 : undefined;

  if (heartbeat === undefined) return wake.at;

  if (wake.at === undefined) return heartbeat;

  return Math.min(heartbeat, wake.at);
};

const writeAlarm = (alarm: AgentHostAlarm, wake: Wake, now: number): Promise<void> => {
  const at = alarmTime(wake, now);

  if (at === undefined) return alarm.delete();

  return alarm.set(at);
};

const writeFallback = (alarm: AgentHostAlarm, now: number): Promise<void> => {
  const fallback = now + 60_000;

  return alarm.get().then((current) => {
    if (current !== null && current <= fallback) return undefined;

    return alarm.set(fallback);
  });
};

const onWake = (memo: HostMemo, platform: AgentHostPlatform, wake: Wake) => {
  // `onWake` is synchronous by Harness contract: the object must be able to
  // start its alarm write before any later commit runs. A rejection is kept for
  // the next alarm, which reports it with a typed failure; a platform that can
  // reset itself does, so a new instance arms from committed state.
  const at = alarmClock();

  void enqueueAlarm(memo, () => writeAlarm(platform.alarm, wake, at)).catch((cause) => {
    memo.wakeFailure.value = Option.some(platform.errors.alarm(cause));

    try {
      platform.alarm.abort?.("Alarm write failed");
    } catch {
      // Platform abort is best-effort; the recorded typed failure stays observable.
    }
  });
};

/**
 * The Harness options a config asks for, plus the host's wake callback. A host
 * with extra options (Memory's clock and timers) starts from this and adds.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the config and optional wake are the whole input; a pipeable form would make one of them the `this`.
export const agentHarnessOptions = (
  config: AgentConfig,
  wake?: (value: Wake) => void,
): HarnessOptions => {
  const base =
    wake === undefined
      ? { models: config.models, registry: config.registry }
      : { models: config.models, registry: config.registry, onWake: wake };

  const withSettings =
    config.settings === undefined ? base : { ...base, settings: config.settings };

  const withEnv = config.env === undefined ? withSettings : { ...withSettings, env: config.env };

  const withCreated =
    config.conversationCreated === undefined
      ? withEnv
      : { ...withEnv, conversationCreated: config.conversationCreated };

  const withReport =
    config.onReport === undefined ? withCreated : { ...withCreated, onReport: config.onReport };

  return config.telemetry === undefined
    ? withReport
    : { ...withReport, telemetry: config.telemetry };
};

/**
 * Open storage and the root conversation on the platform instance. A fallback
 * alarm is armed first so an instance whose open or recovery throws is started
 * again.
 */
const openAgent = (memo: HostMemo, platform: AgentHostPlatform, config: AgentConfig) =>
  Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => enqueueAlarm(memo, () => writeFallback(platform.alarm, alarmClock())),
      catch: (cause) => platform.errors.start("could not arm a fallback wakeup", cause),
    });

    yield* failpoint(platform, "acquire:after-fallback");

    const storage = yield* Effect.tryPromise({
      try: platform.openStorage,
      catch: (cause) => platform.errors.start("could not open its storage", cause),
    });

    yield* failpoint(platform, "acquire:before-open");

    const harness = yield* Effect.tryPromise({
      try: () =>
        Harness.open(
          storage,
          agentHarnessOptions(config, (wake) => onWake(memo, platform, wake)),
          BACKGROUND_CONTEXT,
        ),
      catch: (cause) => platform.errors.start("could not open its Harness", cause),
    });

    const opened = Effect.gen(function* () {
      const conversation = yield* Effect.tryPromise({
        try: () =>
          harness.root(
            BACKGROUND_CONTEXT,
            config.agent === undefined ? undefined : { agent: config.agent },
          ),
        catch: (cause) => platform.errors.start("could not create its root conversation", cause),
      });

      yield* failpoint(platform, "acquire:after-open");

      return { harness, conversation };
    });

    // The release is not registered by `acquireMemoized` until `openAgent`
    // returns. A failed `root` (or a throwing `conversationCreated` hook) must
    // not leave the Harness open with no owner.
    return yield* opened.pipe(
      Effect.onError(() =>
        // oxlint-disable-next-line enfect/effect-promise-vs-trypromise -- close is a finalizer on a failed acquire; its rejection cannot be acted on and must not mask the acquire failure.
        Effect.promise(() => harness.close(BACKGROUND_CONTEXT)).pipe(Effect.ignoreCause),
      ),
    );
  });

/**
 * The one way a host opens its agent: take the gate, return the memoized
 * Harness, or open one under the memo's lifetime. Every host shares this, so
 * a capability added here reaches all of them.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the memo, config, open effect, and closed-host factory are the whole input; a pipeable form would make the open effect the `this`.
export const acquireMemoized = (
  memo: HostMemo,
  config: AgentConfig,
  open: Effect.Effect<RunningAgent, AgentStartError, Scope.Scope>,
  closedHost: () => AgentStartError,
): Effect.Effect<RunningAgent, AgentStartError | AgentHostConflict> =>
  memo.gate.withPermits(1)(
    Effect.gen(function* () {
      if (memo.closed) {
        return yield* closedHost();
      }

      const existing = yield* Ref.get(memo.running);

      if (Option.isSome(existing)) {
        const hosted = yield* Ref.get(memo.hostedDefinition);
        const conflict = definitionConflict(hosted, Option.fromNullishOr(config.definition));

        return Option.isSome(conflict) ? yield* conflict.value : existing.value;
      }

      const started = yield* Effect.acquireRelease(open, (agent) =>
        // oxlint-disable-next-line enfect/effect-promise-vs-trypromise -- a failed close is a defect: no caller can act on it, and the finalizer must stay infallible.
        Effect.promise(() => agent.harness.close(BACKGROUND_CONTEXT)),
      ).pipe(Scope.provide(memo.lifetime));

      // The scope may have closed while the Harness was opening: `Scope.provide`
      // then ran the release immediately, so this Harness is already closed.
      if (memo.closed) return yield* closedHost();

      yield* Ref.set(memo.hostedDefinition, Option.fromNullishOr(config.definition));
      yield* Ref.set(memo.running, Option.some(started));

      return started;
    }),
  );

const acquire = (memo: HostMemo, platform: AgentHostPlatform, config: AgentConfig) =>
  acquireMemoized(memo, config, openAgent(memo, platform, config), platform.errors.closedHost);

const armRunning = (
  memo: HostMemo,
  platform: AgentHostPlatform,
): Effect.Effect<void, AgentRequestError> =>
  Effect.gen(function* () {
    if (memo.closed) return yield* platform.errors.closedRequest();

    const running = yield* Ref.get(memo.running);

    if (Option.isNone(running)) return;

    const wake = yield* Effect.try({
      try: () => ({ ...running.value.harness.wake(), active: true }),
      catch: platform.errors.wake,
    });

    const at = alarmClock();

    yield* failpoint(platform, "arm:before-write");

    yield* Effect.tryPromise({
      try: () => enqueueAlarm(memo, () => writeAlarm(platform.alarm, wake, at)),
      catch: platform.errors.alarm,
    });

    yield* failpoint(platform, "arm:after-write");
  });

/**
 * The `AgentHost` layer for one platform instance, memoized by `key` (the
 * Durable Object state or actor state). Every host module supplies its own
 * `platform`; the memoization, wake order, and fallback alarm are shared, so a
 * capability added to one host is added to all of them.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the instance key and its platform are the resource this layer closes over; a pipeable form would invent a self.
export const agentHostLayer = <Key extends object>(
  key: Key,
  platform: AgentHostPlatform,
): Layer.Layer<AgentHost, AgentStartError> =>
  // oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- `AgentHost` is a platform seam: each host supplies the platform it closes over, so there is no state-free static layer to give it; this is that layer's `make`.
  Layer.effect(
    AgentHost,
    Effect.gen(function* () {
      const memo = hostMemo(key);

      yield* Effect.addFinalizer(() => releaseHostMemo(key, memo));

      // The layer is built before any `acquire`: an instance that never handles
      // a call still gets restarted when this fallback fires. `openAgent`
      // repeats the check before open.
      yield* Effect.tryPromise({
        try: () => enqueueAlarm(memo, () => writeFallback(platform.alarm, alarmClock())),
        catch: (cause) => platform.errors.start("could not arm a fallback wakeup", cause),
      });

      return AgentHost.of({
        kind: platform.kind,
        acquire: (config) => acquire(memo, platform, config),
        arm: armRunning(memo, platform),
      });
    }),
  );

/**
 * What an instance's `alarm()` delegates to: re-arm from the memoized host's
 * current wake, then resume work a lost instance left behind.
 *
 * The `platform` is the caller's, not the host's: an alarm runs in its own
 * event context, and the writes must use that context.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the instance key, its platform, and the config are the whole input; a pipeable form would pick one arbitrarily.
export const agentAlarm = <Key extends object>(
  key: Key,
  platform: AgentHostPlatform,
  config: AgentConfig,
): Effect.Effect<void, AgentStartError | AgentHostConflict | AgentRequestError> =>
  Effect.gen(function* () {
    const memo = hosts.get(key);

    if (memo === undefined) {
      return yield* platform.errors.missing();
    }

    if (memo.closed) {
      return yield* platform.errors.closedHost();
    }

    const pending = memo.wakeFailure.value;

    if (Option.isSome(pending)) {
      memo.wakeFailure.value = Option.none();

      // A platform with no reset (Rivet) cannot rely on the object restarting:
      // keep a recovery wakeup armed so the failed write is retried instead of
      // stranding the work it was meant to wake.
      yield* Effect.tryPromise({
        try: () => enqueueAlarm(memo, () => writeFallback(platform.alarm, alarmClock())),
        catch: platform.errors.alarm,
      }).pipe(Effect.ignoreCause);

      return yield* pending.value;
    }

    const started = yield* acquire(memo, platform, config);

    yield* failpoint(platform, "alarm:before-resume");

    const wake = yield* Effect.try({
      try: () => started.harness.wake(),
      catch: platform.errors.wake,
    });

    // Arm the recovery heartbeat before `resume()` can start work: the spec
    // requires a host call that can make an idle Session active to hand the
    // next wakeup to the platform first, because `onWake` runs after the commit
    // and is not awaited. An early alarm is harmless; a missing one strands the
    // work its eviction cut off.
    yield* Effect.tryPromise({
      try: () =>
        enqueueAlarm(memo, () =>
          writeAlarm(platform.alarm, { ...wake, active: true }, alarmClock()),
        ),
      catch: platform.errors.alarm,
    });

    yield* Effect.try({
      try: () => started.harness.resume(),
      catch: platform.errors.resume,
    });

    // `resume()` can leave the pre-resume heartbeat armed with nothing to do:
    // `onWake` reports only a changed wake, and an idle resume changes nothing.
    // Settle the schedule to the wake after the call, deleting it when work is
    // done.
    yield* Effect.tryPromise({
      try: () =>
        enqueueAlarm(memo, () => writeAlarm(platform.alarm, started.harness.wake(), alarmClock())),
      catch: platform.errors.alarm,
    });

    yield* failpoint(platform, "alarm:after-resume");
  });
