import * as E2B from "@alchemy.run/e2b";
import { Agent, Models } from "@potion.run/pi-alchemy";
import { workspace } from "@potion.run/pi-alchemy/E2B";
import * as Effect from "effect/Effect";

/** The workspace root inside the sandbox: the `user` account's own directory. */
const WORKSPACE = "/home/user/workspace";

/** The image every conversation boots from. */
export const WorkspaceTemplate = E2B.Template("CodingWorkspace", {
  image: "node:22-bookworm",
  // The build runs as root and hands the sandbox to `user`, so the workspace
  // has to be created for that account.
  run: [`install -d -o user -g user ${WORKSPACE}`],
});

/**
 * The provider module: the image, the idle policy, and the stack layers behind
 * one value. Swapping providers replaces this value; the definition, the
 * Worker, the tools, and the client do not change.
 */
export const Workspace = workspace(WorkspaceTemplate, {
  idle: { after: "15 minutes", action: "suspend" },
  cwd: WORKSPACE,
});

/** The Worker init: the model catalog and the conversation's environment. */
export const codingAgent = Effect.gen(function* () {
  const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
  const env = yield* Workspace.env;

  const model = { provider: "openai", modelId: "gpt-6-luna" } as const;
  const agent = Workspace.cwd === undefined ? { model } : { model, cwd: Workspace.cwd };

  return Agent.define("Coder", { models, env, agent });
});
