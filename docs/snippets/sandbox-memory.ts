import { workspace } from "@potion.run/pi-alchemy/MemorySandbox";

/**
 * The in-process provider: one real `NodeExecutionEnv` per conversation, no
 * credentials and no isolation. The same definition, tools, and workspace route
 * run against it in a test or a local experiment; `kill` forgets the
 * environment but leaves the directory it was given.
 */
export const Workspace = workspace({ cwd: "/tmp/pi-workspace" });
