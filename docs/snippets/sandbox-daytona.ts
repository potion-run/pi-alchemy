import * as Daytona from "@alchemy.run/daytona";
import * as Dockerfile from "@alchemy.run/docker/Dockerfile";
import { workspace } from "@potion.run/pi-alchemy/Daytona";

/** The same image, lowered to a Daytona snapshot. */
export const WorkspaceSnapshot = Daytona.Snapshot("CodingWorkspace", {
  dockerfile: Dockerfile.inline`
    FROM node:22-bookworm
    RUN install -d -o daytona -g daytona /home/daytona/workspace
  `,
  sandboxClass: "container",
});

/**
 * The Daytona provider module. Replacing the E2B value with this one is the
 * whole swap; the stack merges `Workspace.providers` in either case.
 */
export const Workspace = workspace(WorkspaceSnapshot, {
  idle: { after: "15 minutes", action: "suspend" },
  cwd: "/home/daytona/workspace",
});
