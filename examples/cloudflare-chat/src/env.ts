import type { CloudflareAgentEnv } from "@potion.run/pi-alchemy/CloudflareAgentWorker";
import type { Chat } from "../alchemy.run.ts";

/**
 * Bindings the deployed Worker receives: the agent secret, its namespace, and
 * the static assets the Vite site serves. Read from the preset's declaration,
 * so the Durable Object namespace stays `DurableObjectNamespace<Session>` and
 * a rename in `alchemy.run.ts` is a type error here.
 *
 * The optional telemetry strings are the collector this demo does not ship:
 * unset, the browser relay drops every batch and the Session's agent tracer is
 * a no-op. Set them as Worker bindings (a Durable Object sees them too) to turn
 * browser and agent tracing on without an ingest token in the browser.
 *
 * The preset re-exports `Cloudflare.InferEnv` from the provider build it was
 * compiled against; importing the provider here instead would compare the
 * example's peer snapshot with the preset's and lose the declaration.
 */
export type AgentEnv = CloudflareAgentEnv<typeof Chat> & {
  /** The exporters list alchemy's `Telemetry.layerOtlp` binds. */
  readonly ALCHEMY_OTEL_EXPORTERS?: string;
  readonly OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?: string;
  readonly OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  readonly OTEL_EXPORTER_OTLP_TRACES_HEADERS?: string;
  readonly OTEL_EXPORTER_OTLP_HEADERS?: string;
};

declare global {
  interface Env extends AgentEnv {}

  namespace Cloudflare {
    interface Env extends AgentEnv {}

    interface GlobalProps {
      mainModule: typeof import("./worker.ts");
      durableNamespaces: "Session";
    }
  }
}

export {};
