import { workspace } from "@potion.run/pi-alchemy/Daytona";

/**
 * The Daytona provider module. The image and the policy are identical to the
 * E2B snippet; only the import changes. Daytona lowers the image to a snapshot
 * (an inline Dockerfile once the policy adds build steps) and creates `cwd`
 * for the sandbox user.
 */
export const Workspace = workspace(
  { image: "node:22-bookworm" },
  { idle: { after: "15 minutes", action: "suspend" }, cwd: "workspace" },
);
