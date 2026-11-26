import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
// oxlint-disable effecttsgo/process-env -- the live suite is opt-in from the shell: the key picks `describe.skipIf` at module load, before Effect's runtime exists.
import { afterAll, describe, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { envOf, type SandboxEnvOptions } from "../../src/Daytona.ts";
import { credentialsOf, liveCases, type OpenLiveEnvironment, runLive } from "./LiveSandbox.ts";
import { makeRealDaytona } from "./RealDaytona.ts";

const apiKey = credentialsOf("DAYTONA_API_KEY");

const prefix = process.env.DAYTONA_E2E_NAME ?? "pi-e2e";

const conversationId = ROOT_CONVERSATION_ID;

interface LiveOptions {
  name: string;
  cwd?: string;
}

const optionsOf = (name: string, cwd?: string): SandboxEnvOptions => {
  const options: LiveOptions = { name };

  if (cwd !== undefined) options.cwd = cwd;

  return options;
};

describe.skipIf(Option.isNone(apiKey))("Daytona sandbox (live)", () => {
  const real = makeRealDaytona({ apiKey: Option.getOrElse(apiKey, () => "") });

  const open: OpenLiveEnvironment = (cwd) =>
    Effect.runPromise(
      envOf(real.client, optionsOf(prefix, cwd)).pipe(Effect.provide(RuntimeContext.phantom)),
    );

  afterAll(() => runLive(real.client.delete(`${prefix}-${String(conversationId)}`)));

  // Daytona's file API resolves a link before it answers, so no entry can be
  // reported as a link and `noFollow` is refused as unsupported (see the
  // adapter's `unsupportedNoFollow`); the symlink cases cannot run here.
  for (const testCase of liveCases(open, conversationId, { symlinks: false })) {
    // oxlint-disable-next-line ai-guard/no-assertionless-test -- the shared conformance case owns its assertions.
    it(testCase.name, () => testCase.run());
  }
});
