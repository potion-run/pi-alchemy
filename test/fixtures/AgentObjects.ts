/// <reference types="@cloudflare/workers-types" />

// The Workerd entry module: one Worker exports both Durable Object classes the
// runtime suite declares, exactly as a multi-class deployment does.
export { AgentObject } from "./AgentObject.ts";
export { FactoryObject } from "./AgentObjectFactory.ts";
