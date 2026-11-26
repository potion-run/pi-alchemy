import type { AgentDefinition } from "@potion.run/pi-alchemy";
import { CloudflareAgentPlatform } from "@potion.run/pi-alchemy/CloudflareAgent";

/** The routes every host of this agent serves. */
export const agentRoutes = {
  live: { path: "/api/agent/live" },
} as const;

/**
 * The only Cloudflare-specific module. It declares the Durable Object class
 * and returns the same conversation namespace `RivetAgentPlatform` returns on
 * Rivet, so the Worker handler never changes.
 */
export const AssistantPlatform = (definition: AgentDefinition) =>
  CloudflareAgentPlatform(definition, agentRoutes);
