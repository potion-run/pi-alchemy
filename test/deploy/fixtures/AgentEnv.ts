import type { CloudflareAgentEnv } from "../../../src/CloudflareAgentWorker.ts";
import type { DeployAgent } from "./Stack.ts";

/** The bindings the fixture stack declares: the namespace and the model secret. */
export type DeployEnv = CloudflareAgentEnv<typeof DeployAgent>;
