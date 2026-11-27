// oxlint-disable enfect/prefer-option-over-null -- this mirrors E2B's own `undefined`-shaped records so the adapter can consume them unchanged.
import type { CreateSandboxOptions, ListSandboxesOptions } from "@alchemy.run/e2b";
import { credentials, DEFAULT_DOMAIN } from "@alchemy.run/e2b";
import { sandboxConnection, type SandboxConnectionConfig } from "@distilled.cloud/e2b";
import { apiBaseUrlFor } from "@distilled.cloud/e2b/Credentials";
import * as envd from "@distilled.cloud/e2b/envd";
import * as filesystem from "@distilled.cloud/e2b/filesystem";
import * as process from "@distilled.cloud/e2b/process";
import * as sandboxes from "@distilled.cloud/e2b/sandboxes";
import * as templates from "@distilled.cloud/e2b/templates";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type {
  SandboxChild,
  SandboxClient,
  SandboxEntry,
  SandboxFailure,
  SandboxHandle,
  SandboxOutput,
} from "../../src/E2B.ts";

/**
 * The minimal real `SandboxClient` the E2B adapter needs, over the same
 * distilled calls `@alchemy.run/e2b` uses internally.
 *
 * The peer's handle builder (`makeSandboxHandle`) is not exported, and the
 * binding's HTTP client needs a deployed host's minted key. A live test runs
 * as a script with the deployer's key, so it wires the subset itself.
 */
export interface RealE2B {
  readonly client: SandboxClient;
  readonly kill: (sandboxId: string) => Effect.Effect<void, SandboxFailure>;
  readonly list: (
    metadata: Readonly<Record<string, string>>,
  ) => Effect.Effect<ReadonlyArray<string>, SandboxFailure>;
}

interface Reach {
  readonly sandboxId: string;
  readonly domain: string;
  readonly accessToken: Redacted.Redacted<string> | undefined;
}

interface ReachConnection {
  sandboxId: string;
  domain: string;
  accessToken?: Redacted.Redacted<string>;
}

interface StartRequest {
  cmd: string;
  args: ReadonlyArray<string>;
  cwd?: string;
  envs?: Readonly<Record<string, string>>;
}

interface StartOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

type Command = string | readonly [string, ...string[]];

const reachOf = (info: sandboxes.Sandbox, domain: string): Reach => ({
  sandboxId: info.sandboxID,
  domain: info.domain ?? domain,
  accessToken:
    info.envdAccessToken === undefined
      ? undefined
      : Redacted.isRedacted(info.envdAccessToken)
        ? info.envdAccessToken
        : Redacted.make(info.envdAccessToken),
});

/** One sandbox's own envd connection, never the team key. */
const envdServices = (reach: Reach) => {
  const config: ReachConnection = { sandboxId: reach.sandboxId, domain: reach.domain };

  if (reach.accessToken !== undefined) config.accessToken = reach.accessToken;

  return Layer.mergeAll(
    sandboxConnection(config satisfies SandboxConnectionConfig),
    FetchHttpClient.layer,
  );
};

const startRequest = (command: Command, options?: StartOptions): StartRequest => {
  const request: StartRequest =
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- E2B's command is exactly a shell line or an argument vector; this branch is the peer's union.
    typeof command === "string"
      ? { cmd: "/bin/bash", args: ["-l", "-c", command] }
      : { cmd: command[0], args: command.slice(1) };

  if (options?.cwd !== undefined) request.cwd = options.cwd;

  if (options?.env !== undefined) request.envs = options.env;

  return request;
};

const makeHandle = (info: sandboxes.Sandbox, domain: string): SandboxHandle => {
  const services = envdServices(reachOf(info, domain));

  const inSandbox = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof services>>) =>
    Effect.provide(effect, services);

  const inSandboxStream = <A, E>(stream: Stream.Stream<A, E, Layer.Success<typeof services>>) =>
    Stream.provide(stream, services);

  const files = {
    read: (path: string) => inSandbox(envd.readFile({ path })),
    write: (path: string, data: string | Uint8Array) =>
      inSandbox(
        envd.writeFiles({
          path,
          // oxlint-disable-next-line anti-slop/no-runtime-typeof -- E2B's write takes a string or bytes; this branch is the peer's union.
          file: new Blob([typeof data === "string" ? data : new Uint8Array(data)]),
        }),
      ).pipe(Effect.asVoid),
    list: (path: string, options?: { readonly depth?: number }) =>
      inSandbox(filesystem.listDir({ path, depth: options?.depth ?? 1 })).pipe(
        Effect.map((response): ReadonlyArray<SandboxEntry> => response.entries ?? []),
      ),
    stat: (path: string) =>
      inSandbox(filesystem.statPath({ path })).pipe(
        Effect.flatMap((response) =>
          response.entry === undefined
            ? Effect.die(new Error(`E2B sent no entry for stat ${path}`))
            : Effect.succeed(response.entry),
        ),
      ),
    remove: (path: string) => inSandbox(filesystem.removePath({ path })).pipe(Effect.asVoid),
    makeDir: (path: string) => inSandbox(filesystem.makeDir({ path })).pipe(Effect.asVoid),
    move: (source: string, destination: string) =>
      inSandbox(filesystem.movePath({ source, destination })).pipe(
        Effect.flatMap((response) =>
          response.entry === undefined
            ? Effect.die(new Error(`E2B sent no entry for move to ${destination}`))
            : Effect.succeed(response.entry),
        ),
      ),
    watch: (
      path: string,
      options?: { readonly recursive?: boolean; readonly includeEntry?: boolean },
    ) =>
      inSandboxStream(
        filesystem.watchDir({
          path,
          recursive: options?.recursive ?? false,
          includeEntry: options?.includeEntry ?? false,
        }),
      ),
  };

  const start = (
    command: Command,
    options?: StartOptions,
  ): Effect.Effect<SandboxChild, SandboxFailure, Scope.Scope> =>
    Effect.gen(function* () {
      const events = inSandboxStream(
        process.startProcess({ process: startRequest(command, options) }),
      );

      const output = yield* Queue.unbounded<SandboxOutput, SandboxFailure>();

      const started = yield* Deferred.make<number, SandboxFailure>();

      const exited = yield* Deferred.make<
        {
          readonly exitCode: number;
          readonly stdout: string;
          readonly stderr: string;
          readonly error?: string | undefined;
        },
        SandboxFailure
      >();

      const stdout = new TextDecoder();
      const stderr = new TextDecoder();

      let out = "";
      let err = "";

      const fail = (cause: Cause.Cause<SandboxFailure>) =>
        Effect.all(
          [
            Deferred.failCause(started, cause),
            Deferred.failCause(exited, cause),
            Queue.failCause(output, cause),
          ],
          { discard: true, concurrency: 1 },
        );

      yield* events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            // oxlint-disable-next-line anti-slop-effect/no-manual-tag-comparison -- the pump handles a peer event union whose other tags (KeepAlive, Pty) are deliberate no-ops; a Match chain would obscure that.
            switch (event._tag) {
              case "Start":
                yield* Deferred.succeed(started, event.pid);

                return;
              case "Stdout":
                out += stdout.decode(event.data, { stream: true });
                yield* Queue.offer(output, { fd: "stdout", data: event.data });

                return;
              case "Stderr":
                err += stderr.decode(event.data, { stream: true });
                yield* Queue.offer(output, { fd: "stderr", data: event.data });

                return;
              case "End":
                yield* Deferred.succeed(exited, {
                  exitCode: event.exitCode,
                  stdout: out + stdout.decode(),
                  stderr: err + stderr.decode(),
                  error: event.error,
                });
                yield* Queue.end(output);

                return;
              default:
                return;
            }
          }),
        ),
        // A stream that ends without an End event means envd dropped the
        // connection; never leave the caller waiting on `wait`.
        Effect.andThen(
          Effect.suspend(() =>
            Deferred.isDone(exited).pipe(
              Effect.flatMap((done) =>
                done
                  ? Effect.void
                  : Effect.die(new Error("E2B closed the process stream before it exited")),
              ),
            ),
          ),
        ),
        Effect.catchCause(fail),
        Effect.forkScoped,
      );

      const pid = yield* Deferred.await(started);

      return {
        output: Stream.fromQueue(output),
        kill: (signal?: "SIGTERM" | "SIGKILL") =>
          inSandbox(
            process.sendProcessSignal({
              process: { pid },
              signal: signal === "SIGTERM" ? "SIGNAL_SIGTERM" : "SIGNAL_SIGKILL",
            }),
          ).pipe(Effect.asVoid),
        wait: Deferred.await(exited),
      } satisfies SandboxChild;
    });

  return { sandboxId: info.sandboxID, files, start } satisfies SandboxHandle;
};

const controlServices = (apiKey: string, domain: string) =>
  Layer.mergeAll(
    credentials({
      apiKey: Redacted.make(apiKey),
      domain,
      apiBaseUrl: apiBaseUrlFor(domain),
    }),
    FetchHttpClient.layer,
  );

/** Build the live client from an E2B API key (`E2B_API_KEY`). */
export const makeRealE2B = (options: {
  readonly apiKey: string;
  /** Template name (alias), as `E2B.Template.lookup({ name })` takes it. */
  readonly template: string;
  readonly templateId?: string;
  readonly domain?: string;
}): RealE2B => {
  const domain = options.domain ?? DEFAULT_DOMAIN;
  const control = controlServices(options.apiKey, domain);

  const authorize = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof control>>) =>
    Effect.provide(effect, control);

  const templateId = authorize(
    options.templateId === undefined
      ? templates
          .getTemplateByAlias({ alias: options.template })
          .pipe(Effect.map((alias) => alias.templateID))
      : Effect.succeed(options.templateId),
  );

  const kill = (sandboxId: string) =>
    authorize(sandboxes.deleteSandbox({ sandboxID: sandboxId })).pipe(Effect.asVoid);

  return {
    client: {
      create: (createOptions?: CreateSandboxOptions) =>
        authorize(
          templateId.pipe(
            Effect.flatMap((resolved) =>
              sandboxes.createSandbox({
                ...createOptions,
                templateID: createOptions?.templateID ?? resolved,
              }),
            ),
          ),
        ).pipe(Effect.map((info) => makeHandle(info, domain))),
      connect: (sandboxId: string) =>
        authorize(sandboxes.connectSandbox({ sandboxID: sandboxId })).pipe(
          Effect.map((info) => makeHandle(info, domain)),
        ),
      list: (listOptions?: ListSandboxesOptions) =>
        authorize(
          sandboxes.listSandboxes
            .items({
              ...listOptions,
              metadata:
                listOptions?.metadata === undefined
                  ? undefined
                  : new URLSearchParams(listOptions.metadata).toString(),
            })
            .pipe(Stream.runCollect),
        ).pipe(
          Effect.map((found) => Array.from(found, (sandbox) => ({ sandboxID: sandbox.sandboxID }))),
        ),
      kill,
    },
    kill,
    list: (metadata: Readonly<Record<string, string>>) =>
      authorize(
        sandboxes.listSandboxes
          .items({ metadata: new URLSearchParams(metadata).toString() })
          .pipe(Stream.runCollect),
      ).pipe(Effect.map((found) => Array.from(found, (sandbox) => sandbox.sandboxID))),
  };
};
