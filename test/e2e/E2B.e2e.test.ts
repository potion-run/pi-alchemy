import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
// oxlint-disable effecttsgo/process-env -- the live suite is opt-in from the shell: the key picks `describe.skipIf` at module load, before Effect's runtime exists.
import { afterAll, describe, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { CONVERSATION_METADATA_KEY, envOf, type SandboxEnvOptions } from "../../src/E2B.ts";
import { credentialsOf, liveCases, type OpenLiveEnvironment, runLive } from "./LiveSandbox.ts";
import { makeRealE2B } from "./RealE2B.ts";

const apiKey = credentialsOf("E2B_API_KEY");

const template = process.env.E2B_TEMPLATE ?? "base";

// A key that does not own `base` cannot resolve its alias (`GET
// /templates/aliases/base` answers 403) while `createSandbox` accepts the same
// name in `templateID`; naming the template by id skips the lookup entirely.
const templateId = process.env.E2B_TEMPLATE_ID;

const conversationId = ROOT_CONVERSATION_ID;

interface LiveOptions {
  create: { timeout: number; autoPause: boolean };
  cwd?: string;
}

interface ClientOptions {
  apiKey: string;
  template: string;
  templateId?: string;
}

const clientOptionsOf = (): ClientOptions => {
  const options: ClientOptions = { apiKey: Option.getOrElse(apiKey, () => ""), template };

  if (templateId !== undefined) options.templateId = templateId;

  return options;
};

const optionsOf = (create: LiveOptions["create"], cwd?: string): SandboxEnvOptions => {
  const options: LiveOptions = { create };

  if (cwd !== undefined) options.cwd = cwd;

  return options;
};

const sandbox = { timeout: 600, autoPause: true };

describe.skipIf(Option.isNone(apiKey))("E2B sandbox (live)", () => {
  const real = makeRealE2B(clientOptionsOf());

  const open: OpenLiveEnvironment = (cwd) =>
    Effect.runPromise(
      envOf(real.client, optionsOf(sandbox, cwd)).pipe(Effect.provide(RuntimeContext.phantom)),
    );

  // The sandbox is the conversation's, so only the adapter's owner ends it.
  afterAll(() =>
    runLive(
      real
        .list({ [CONVERSATION_METADATA_KEY]: String(conversationId) })
        .pipe(
          Effect.flatMap((ids) =>
            Effect.forEach(ids, real.kill, { discard: true, concurrency: 1 }),
          ),
        ),
    ),
  );

  for (const testCase of liveCases(open, conversationId)) {
    // oxlint-disable-next-line ai-guard/no-assertionless-test -- the shared conformance case owns its assertions.
    it(testCase.name, () => testCase.run());
  }
});
