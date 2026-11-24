import * as Cloudflare from "@alchemy.run/cloudflare";
import type { HarnessOptions } from "@earendil-works/pi-durable";
import type * as Config from "effect/Config";
import type * as Redacted from "effect/Redacted";
import {
  AGENT_WORKER_BINDING,
  AgentWorker,
  agentWorkerProps,
  type AgentDurableObjectBinding,
  type AgentSecret,
  type AgentWorkerProps,
  type AgentWorkerPropsOptions,
} from "./AgentWorker.ts";

/**
 * The `env` value a provider secret is bound as: a literal secret, or an
 * effect `Config` alchemy resolves at deploy time. Both are `string` in the
 * Worker, because Cloudflare binds secrets as `secret_text`.
 */
export type CloudflareAgentWorkerSecret =
  | Redacted.Redacted<string>
  | Config.Config<Redacted.Redacted<string>>;

/**
 * The bindings a `CloudflareAgentWorker` deployment exposes in `env`, before
 * the provider normalizes them: the Durable Object namespace under the
 * caller's binding name and the provider secrets under their own keys.
 *
 * The binding carries the Durable Object class in the provider's `Shape`
 * key, which makes `Cloudflare.InferEnv` yield
 * `DurableObjectNamespace<DurableObject>` instead of an untyped namespace.
 */
export type CloudflareAgentWorkerBindings<
  DurableObject = unknown,
  Binding extends string = typeof AGENT_WORKER_BINDING,
  SecretKey extends string = never,
> = {
  readonly [K in Binding]: AgentDurableObjectBinding<DurableObject>;
} & {
  readonly [K in SecretKey]: CloudflareAgentWorkerSecret;
};

/**
 * The `env` a `CloudflareAgentWorker` declaration exposes, read with alchemy's
 * own inference: `CloudflareAgentEnv<typeof Chat>` is what the Worker and its
 * Durable Object receive.
 */
export type CloudflareAgentEnv<W> = Cloudflare.InferEnv<W>;

/** The `Cloudflare.Website.Vite` props the preset leaves to the app. */
export type CloudflareAgentWorkerSite = Omit<
  Cloudflare.Website.ViteProps,
  "main" | "env" | "compatibility"
>;

/**
 * What `CloudflareAgentWorker` accepts: the provider-agnostic Worker options
 * minus the `declare` call, plus the site props the preset forwards to
 * `Cloudflare.Website.Vite`.
 */
export interface CloudflareAgentWorkerOptions<
  DurableObject = unknown,
  Binding extends string = typeof AGENT_WORKER_BINDING,
  SecretKey extends string = never,
> extends Omit<AgentWorkerPropsOptions<DurableObject>, "binding" | "secrets"> {
  /** The `env` key the Durable Object class is bound at. */
  readonly binding?: Binding;
  /** Provider secrets bound as Worker secrets, keyed by the `env` name. */
  readonly secrets?: Readonly<Record<SecretKey, AgentSecret>>;
  /**
   * The model access the deployed agent will use, validated at deploy time by
   * `Models.validate` unless `validateModels: false`.
   */
  readonly models?: HarnessOptions["models"];
  /** The run settings whose model references the lock checks. */
  readonly settings?: HarnessOptions["settings"];
  /** Run `Models.validate` as an alchemy Action before the Worker applies. @default true */
  readonly validateModels?: boolean;
  /** The remaining `Cloudflare.Website.Vite` props (`assets`, `memo`, `viteEnvironments`, …). */
  readonly site?: CloudflareAgentWorkerSite;
}

/**
 * The deploy-time declaration a Cloudflare Worker test config needs, derived
 * from the same options the stack deploys: the entry, the compatibility
 * settings, and the SQLite-backed Durable Object namespace binding.
 */
export interface CloudflareWorkerTestConfig {
  readonly name: string;
  readonly main: string;
  readonly compatibility_date: string;
  readonly compatibility_flags: ReadonlyArray<string>;
  readonly migrations: ReadonlyArray<{
    readonly tag: string;
    readonly new_sqlite_classes: ReadonlyArray<string>;
  }>;
  readonly durable_objects: {
    readonly bindings: ReadonlyArray<{
      readonly name: string;
      readonly class_name: string;
    }>;
  };
}

/**
 * Derive the Wrangler-shaped config a Workerd test needs from the same
 * `AgentWorker` options the stack deploys.
 *
 * Pure: it maps the preset's namespace binding to `durable_objects` and the
 * matching `new_sqlite_classes` migration, so the test Workerd hosts the class
 * the deployed Worker exports. The `name` is the test worker's, so it stays a
 * parameter; the deployed Worker's name is alchemy's.
 */
export const cloudflareWorkerTestConfig = (
  options: AgentWorkerPropsOptions & { readonly name: string },
): CloudflareWorkerTestConfig => {
  const props = agentWorkerProps(options);
  const binding = options.binding ?? AGENT_WORKER_BINDING;

  return {
    name: options.name,
    main: props.main,
    compatibility_date: props.compatibility.date,
    compatibility_flags: props.compatibility.flags ?? [],
    migrations: [{ tag: "v1", new_sqlite_classes: [options.className] }],
    durable_objects: { bindings: [{ name: binding, class_name: options.className }] },
  };
};

/**
 * Deploy one pi-durable agent as a Cloudflare Vite site through alchemy.
 *
 * The type argument is the Durable Object class the Worker exports. It is
 * type-level only: the preset writes no runtime value, but the binding's
 * provider `Shape` key carries it so `Cloudflare.InferEnv` types
 * `env.SESSIONS` as `DurableObjectNamespace<Session>`.
 *
 * The call is curried so the class and the option keys can both be inferred:
 * TypeScript stops inferring every type argument once one is supplied, so
 * `CloudflareAgentWorker<Session>("Chat", options)` would lose the
 * `binding: "SESSIONS"` and `secrets: { OPENAI_API_KEY }` literals. The first
 * call pins the class; the second infers the keys from the options.
 *
 * ```typescript
 * export const Chat = CloudflareAgentWorker<Session>()("Chat", {
 *   main: "./src/worker.ts",
 *   className: "Session",
 *   binding: "SESSIONS",
 *   models,
 *   secrets: { OPENAI_API_KEY: Config.Redacted("OPENAI_API_KEY") },
 *   site: { assets: { notFoundHandling: "single-page-application" } },
 * });
 *
 * export type AgentEnv = CloudflareAgentEnv<typeof Chat>;
 * ```
 *
 * The model lock, the compatibility date, and the secret validation stay in
 * `AgentWorker`; the one provider-specific call is the `Website.Vite` below.
 */
export const CloudflareAgentWorker =
  <DurableObject = unknown>() =>
  <
    const Binding extends string = typeof AGENT_WORKER_BINDING,
    const SecretKey extends string = never,
  >(
    name: string,
    options: CloudflareAgentWorkerOptions<DurableObject, Binding, SecretKey>,
  ) =>
    AgentWorker(name, {
      ...options,
      declare: (props: AgentWorkerProps<DurableObject>) =>
        Cloudflare.Website.Vite<CloudflareAgentWorkerBindings<DurableObject, Binding, SecretKey>>(
          name,
          {
            ...options.site,
            main: props.main,
            // SAFETY: `AgentWorker`'s env is provider-agnostic on purpose (this
            // package imports no provider), and the preset builds the
            // provider-shaped env under keys it owns: the binding name and the
            // secret keys. This is the one place that narrows it; the app never
            // casts.
            env: props.env as never,
            compatibility: props.compatibility,
          },
        ),
    });
