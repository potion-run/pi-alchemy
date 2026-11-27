import * as E2B from "@alchemy.run/e2b";
import { Agent, Models } from "@potion.run/pi-alchemy";
import {
  envOf as daytonaEnvOf,
  type SandboxClient as DaytonaSandboxClient,
} from "@potion.run/pi-alchemy/Daytona";
import {
  envOf as e2bEnvOf,
  type SandboxClient as E2BSandboxClient,
} from "@potion.run/pi-alchemy/E2B";
import * as Effect from "effect/Effect";

/** The workspace root inside the sandbox: the `user` account's own directory. */
const WORKSPACE = "/home/user/workspace";

/** The image every conversation boots from. */
export const WorkspaceTemplate = E2B.Template("CodingWorkspace", {
  image: "node:22-bookworm",
  // The build runs as root and hands the sandbox to `user`, so the workspace
  // has to be created for that account.
  run: ["install -d -o user -g user /home/user/workspace"],
});

/** One E2B sandbox per conversation, paused to disk when it idles. */
export const e2bEnv = (sandboxes: E2BSandboxClient) =>
  e2bEnvOf(sandboxes, {
    create: { timeout: 900, autoPause: true, autoPauseMemory: false },
  });

/** The same environment on Daytona; the definition never sees the provider. */
export const daytonaEnv = (sandboxes: DaytonaSandboxClient) =>
  daytonaEnvOf(sandboxes, { name: "coding" });

/** The Worker init: one sandbox client, one environment, one definition. */
export const codingAgent = Effect.gen(function* () {
  const models = yield* Models.fromConfig({ providers: { openai: "OPENAI_API_KEY" } });
  const sandboxes = yield* E2B.CreateSandbox(WorkspaceTemplate);
  const env = yield* e2bEnv(sandboxes).pipe(Effect.orDie);

  // `agent.cwd` is the one working directory: the host passes it to `env`.
  return Agent.define("Coder", {
    models,
    env,
    agent: { cwd: WORKSPACE },
  });
}).pipe(Effect.provide(E2B.CreateSandboxHttp));
