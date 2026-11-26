// oxlint-disable effecttsgo/async-function -- the conformance provider contract is promise-based; these callbacks are that boundary.
// oxlint-disable effecttsgo/process-env -- the live suite is opt-in from the shell: the key picks `describe.skipIf` at module load, before Effect's runtime exists.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, EnvTarget } from "@earendil-works/pi-durable";
import { getOrThrow, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createEnvConformance, createExpectAssertions } from "@earendil-works/pi-durable/testing";
import { expect } from "@effect/vitest";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/** The environment a provider's `envOf` returns, opened for one conversation. */
export type LiveEnvironment = (target: EnvTarget, context: Context) => Promise<ExecutionEnv>;

/** Opens the sandbox at `cwd`; the sandbox itself is the conversation's and outlives the call. */
export type OpenLiveEnvironment = (cwd?: string) => Promise<LiveEnvironment>;

export interface LiveCase {
  readonly name: string;
  run(): Promise<void>;
}

/** What a provider can honor; a platform that cannot express one says so here. */
export interface LiveCaseOptions {
  /** `false` when the platform resolves a link before it answers, so no kind can name one. */
  readonly symlinks?: boolean;
}

const reader = {
  snapshot: () => Promise.resolve(undefined),
  snapshotAsOf: () => Promise.resolve(undefined),
};

const target = (conversationId: ConversationId): EnvTarget => ({
  conversationId,
  read: reader,
});

/**
 * The shared live suite: the full `ExecutionEnv` conformance contract (exec,
 * watch, listFiles and symlinks included) plus the one guarantee the adapter
 * adds — a conversation keeps one sandbox.
 *
 * The provider supplies only how to open the environment; everything the
 * suite asserts goes through the same public surface the fakes drive.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- returns the case list both provider suites register; there is no effect to pipe.
export const liveCases = (
  open: OpenLiveEnvironment,
  conversationId: ConversationId,
  options: LiveCaseOptions = {},
): ReadonlyArray<LiveCase> => {
  const conformance = createEnvConformance({
    assertions: createExpectAssertions(expect),
    symlinks: options.symlinks ?? true,
    listFiles: true,
    withEnv: async (use) => {
      const base = await open();
      const opened = await base(target(conversationId), BACKGROUND_CONTEXT);
      const cwd = getOrThrow(await opened.createTempDir("pi-conformance", BACKGROUND_CONTEXT));
      const env = await open(cwd);

      await use(await env(target(conversationId), BACKGROUND_CONTEXT));
    },
  });

  const shared: LiveCase = {
    name: "a conversation keeps its sandbox across environment calls",
    async run() {
      const first = await open();
      const env = await first(target(conversationId), BACKGROUND_CONTEXT);

      getOrThrow(await env.writeFile("shared.txt", "written once", BACKGROUND_CONTEXT));

      const second = await open();
      const reopened = await second(target(conversationId), BACKGROUND_CONTEXT);

      expect(getOrThrow(await reopened.readTextFile("shared.txt", BACKGROUND_CONTEXT))).toBe(
        "written once",
      );
    },
  };

  return [...conformance, shared];
};

/** A live suite is opt-in: no credentials, no run. */
export const credentialsOf = (name: string): Option.Option<string> =>
  Option.flatMap(Option.fromUndefinedOr(process.env[name]), (value) =>
    value === "" ? Option.none() : Option.some(value),
  );

/** Run a live effect to completion from a vitest callback. */
export const runLive = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(RuntimeContext.phantom)));
