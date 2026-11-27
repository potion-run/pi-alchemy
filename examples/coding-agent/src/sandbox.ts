import { workspace } from "@potion.run/pi-alchemy/E2B";

/**
 * The conversation's workspace: one sandbox per conversation, suspended after
 * fifteen minutes idle so the files outlive the Durable Object and the next
 * message resumes them.
 *
 * The image is portable: the provider lowers it and creates `cwd` for the
 * sandbox user, so this file names no home path. The provider import is the
 * only E2B-specific line; `workspace` from `/Daytona` with the same arguments
 * is the whole swap.
 */
export const Workspace = workspace(
  { image: "node:22-bookworm" },
  { idle: { after: "15 minutes", action: "suspend" }, cwd: "workspace" },
);
