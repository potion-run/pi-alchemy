// oxlint-disable enfect/prefer-option-over-null -- this mirrors Daytona's own `undefined`-shaped records so the adapter can consume them unchanged.
import type { CreateSandboxInput } from "@alchemy.run/daytona";
import { makeSandboxClient } from "@alchemy.run/daytona/SandboxClient";
import { credentials } from "@distilled.cloud/daytona/Credentials";
import type { Credentials } from "@distilled.cloud/daytona/Credentials";
import * as sandboxes from "@distilled.cloud/daytona/sandbox";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type { SandboxClient, SandboxFault, SandboxHandle } from "../../src/Daytona.ts";

export interface RealDaytona {
  readonly client: SandboxClient;
}

interface CredentialsConfig {
  apiKey: Redacted.Redacted<string>;
  apiBaseUrl?: string;
  toolboxBaseUrl?: string;
}

type Services = Credentials | HttpClient.HttpClient;

const sleepStep = "1 second";

const startBudget = 180;

const fault = (cause: { readonly message: string }): SandboxFault => ({ message: cause.message });

/**
 * The real `CreateSandbox` client the Daytona adapter needs.
 *
 * `@alchemy.run/daytona` exports `makeSandboxClient`, but its `CreateSandboxHttp`
 * layer mints a host key through a deployed stack. A live test runs as a
 * script with the deployer's key, so it creates the sandbox with the same
 * distilled call and wraps the record.
 */
export const makeRealDaytona = (options: {
  readonly apiKey: string;
  readonly apiBaseUrl?: string;
  readonly toolboxBaseUrl?: string;
}): RealDaytona => {
  const config: CredentialsConfig = { apiKey: Redacted.make(options.apiKey) };

  if (options.apiBaseUrl !== undefined) config.apiBaseUrl = options.apiBaseUrl;

  if (options.toolboxBaseUrl !== undefined) config.toolboxBaseUrl = options.toolboxBaseUrl;

  const services = Layer.mergeAll(credentials(config), FetchHttpClient.layer);

  // SAFETY: `services` provides every service the peer's `Runner` excludes;
  // the assertion only settles `Exclude` on the generic `R`.
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provide(effect, services) as Effect.Effect<A, E, Exclude<R, Services> | RuntimeContext>;

  /** A created sandbox is usable only once Daytona reports it `started`. */
  const waitStarted = (
    created: sandboxes.Sandbox2,
  ): Effect.Effect<sandboxes.Sandbox2, SandboxFault, RuntimeContext> =>
    run(
      Effect.gen(function* () {
        let record = created;

        for (let attempt = 0; attempt < startBudget; attempt++) {
          if (record.state === "started") return record;

          if (
            record.state === "error" ||
            record.state === "build_failed" ||
            record.state === "destroyed"
          ) {
            return yield* Effect.fail({
              message: `Daytona sandbox ${record.id} reached ${record.state}: ${record.errorReason ?? "no reason given"}`,
            } satisfies SandboxFault);
          }

          yield* Effect.sleep(sleepStep);
          record = yield* sandboxes.getSandbox({ sandboxIdOrName: record.id });
        }

        return yield* Effect.fail({
          message: `Daytona sandbox ${created.id} did not start within ${startBudget} seconds`,
        } satisfies SandboxFault);
      }),
    ).pipe(Effect.mapError(fault));

  const handleOf = (record: sandboxes.Sandbox2) =>
    makeSandboxClient(
      { id: record.id, name: record.name, toolboxProxyUrl: record.toolboxProxyUrl },
      Effect.succeed(record.organizationId),
      run,
    );

  const create = (
    input?: CreateSandboxInput,
  ): Effect.Effect<SandboxHandle, SandboxFault, RuntimeContext> => {
    const { mounts, ...request } = input ?? {};

    if (mounts !== undefined && mounts.length > 0) {
      return Effect.die(new Error("the live Daytona client does not mount volumes"));
    }

    return run(sandboxes.createSandbox(request)).pipe(
      Effect.flatMap(waitStarted),
      Effect.mapBoth({ onSuccess: handleOf, onFailure: fault }),
    );
  };

  const get = (
    idOrName: string,
  ): Effect.Effect<SandboxHandle | undefined, SandboxFault, RuntimeContext> =>
    run(sandboxes.getSandbox({ sandboxIdOrName: idOrName })).pipe(
      Effect.map((record) =>
        record.state === "destroyed" || record.state === "destroying"
          ? undefined
          : handleOf(record),
      ),
      Effect.catchTag("SandboxNotFound", () => Effect.undefined),
      Effect.mapError(fault),
    );

  const remove = (idOrName: string): Effect.Effect<void, SandboxFault, RuntimeContext> =>
    run(sandboxes.deleteSandbox({ sandboxIdOrName: idOrName })).pipe(
      Effect.asVoid,
      Effect.catchTag("SandboxNotFound", () => Effect.void),
      Effect.mapError(fault),
    );

  const client: SandboxClient = { create, get, delete: remove };

  return { client };
};
