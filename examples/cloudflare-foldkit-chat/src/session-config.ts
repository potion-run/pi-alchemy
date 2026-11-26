import type { Models as PiModels, MutableModels } from "@earendil-works/pi-ai/models";
import { type AgentConfig, Models } from "@potion.run/pi-alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { createChatHarnessOptions } from "./chat.ts";

/**
 * The binding the Workerd suite points at an emulate.dev AI server. A deploy
 * never sets it, and it is named for the test so a production gateway URL
 * cannot silently select the reduced model catalog below.
 */
export const TEST_PROVIDER_BASE_URL = "PI_TEST_PROVIDER_BASE_URL";

const reportError = (
  message: string,
  error: unknown,
  details: Readonly<Record<string, unknown>> = {},
): void => {
  console.error(
    JSON.stringify({
      message,
      ...details,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
};

/**
 * The emulator supports the Responses wire format but not pi-ai's
 * transcript-anchored tool additions or mid-conversation configuration
 * updates. Disable those model capabilities for the test provider so the same
 * gpt-6-luna model sends an ordinary request the emulator can answer.
 */
const withoutUnsupportedResponsesFeatures = <T>(model: T): T => {
  const value = model as T & { readonly compat?: Readonly<Record<string, unknown>> };

  if (value.compat === undefined) return model;

  return {
    ...model,
    compat: {
      ...value.compat,
      supportsAdditionalTools: false,
      supportsToolSearch: false,
      supportsMidConvoSystemMessages: false,
      supportsMidConvoToolAdditions: false,
      supportsExplicitPromptCacheMode: false,
      supportsMidConvoEffort: false,
      supportsStrictMode: false,
      supportsOpenAIGrammarTools: false,
    },
  };
};

/** Point one catalog at the emulator without copying the production entry's URL into every call. */
const withTestProvider = (models: PiModels, baseUrl: string): PiModels => {
  const provider = models.getProvider("openai");
  const apiKey = provider?.auth.apiKey;

  if (provider === undefined || apiKey === undefined) return models;

  const getAllModels = provider.getAllModels;

  // `Models.fromConfig` builds a mutable catalog; its public return type is the
  // read-only view the Harness needs. The base URL belongs on the resolved
  // auth: each catalog entry carries its own production URL, and auth's
  // override is what replaces it for one request.
  (models as MutableModels).setProvider({
    ...provider,
    baseUrl,
    getModels: () => provider.getModels().map(withoutUnsupportedResponsesFeatures),
    ...(getAllModels === undefined
      ? {}
      : {
          getAllModels: () => getAllModels().map(withoutUnsupportedResponsesFeatures),
        }),
    auth: {
      ...provider.auth,
      apiKey: {
        ...apiKey,
        resolve: (input) =>
          apiKey
            .resolve(input)
            .then((result) =>
              result === undefined ? undefined : { ...result, auth: { ...result.auth, baseUrl } },
            ),
      },
    },
  });

  return models;
};

/**
 * The agent this Session hosts: models from the secret alchemy bound, the app's
 * registry and conversation defaults, and a failure reporter. The host owns
 * storage, the alarm, and recovery; this is only what the agent is. The object
 * factory provides the `ConfigProvider` over its `env`, so no line here reads a
 * binding.
 */
export const sessionConfig: Effect.Effect<AgentConfig, Config.ConfigError> = Effect.gen(
  function* () {
    const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
    const baseUrl = yield* Config.String(TEST_PROVIDER_BASE_URL).pipe(Config.withDefault(""));

    return {
      ...createChatHarnessOptions(
        baseUrl.length === 0 ? models : withTestProvider(models, baseUrl),
      ),
      // `kind` says what happened, e.g. `task_faulted` or `task_interrupted`, with the task and extension.
      onReport: ({ error, ...report }) => reportError("Harness reported a failure", error, report),
    };
  },
);
