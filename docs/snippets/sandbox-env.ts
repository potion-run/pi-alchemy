import { Agent, Models } from "@potion.run/pi-alchemy";
import { workspace } from "@potion.run/pi-alchemy/E2B";
import * as Effect from "effect/Effect";

/**
 * The provider module: the image and the idle policy behind one value. The E2B
 * provider lowers the image to a template and creates `cwd` for the sandbox
 * user, so no file names the provider's home path. A provider swap replaces
 * this value; the definition, the Worker, the tools, and the client do not
 * change.
 */
export const Workspace = workspace(
  { image: "node:22-bookworm" },
  { idle: { after: "15 minutes", action: "suspend" }, cwd: "workspace" },
);

/** The Worker init: the model catalog and the conversation's environment. */
export const codingAgent = Effect.gen(function* () {
  const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
  const env = yield* Workspace.env;

  const model = { provider: "openai", modelId: "gpt-6-luna" } as const;
  const agent = Workspace.cwd === undefined ? { model } : { model, cwd: Workspace.cwd };

  return Agent.define("Coder", { models, env, agent });
});
