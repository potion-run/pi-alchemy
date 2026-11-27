import * as E2B from "@alchemy.run/e2b";
import { workspace } from "@potion.run/pi-alchemy/E2B";

/**
 * The workspace root inside the sandbox. It is the sandbox user's own
 * directory, so the agent can write it, and it is the definition's `agent.cwd`,
 * so the tools and the environment agree on where the project lives.
 */
const WORKSPACE = "/home/user/workspace";

/**
 * The conversation's workspace: one E2B sandbox per conversation, paused after
 * fifteen minutes idle so the files outlive the Durable Object and the next
 * message resumes them.
 *
 * This is the only provider-specific module. Swapping E2B for Daytona replaces
 * this file — a `Daytona.Snapshot` and `workspace` from
 * `@potion.run/pi-alchemy/Daytona` — and the stack's provider merge. The
 * definition, the Worker, and the client never name a provider.
 */
export const Workspace = workspace(
  E2B.Template("CodingWorkspace", {
    image: "node:22-bookworm",
    // The build runs as root; `install -d -o user` hands the workspace to the
    // sandbox's own user, so the directory the agent starts in is writable.
    run: [`install -d -o user -g user ${WORKSPACE}`],
  }),
  { idle: { after: "15 minutes", action: "suspend" }, cwd: WORKSPACE },
);
