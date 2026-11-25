import * as Cloudflare from "@alchemy.run/cloudflare";
import type { Chat } from "../alchemy.run.ts";

/**
 * The bindings the deployed Worker receives, read from the site declaration
 * with alchemy's own inference: `SESSIONS` is a `DurableObjectNamespace<Session>`
 * and `OPENAI_API_KEY` is the `secret_text` alchemy bound.
 *
 * The optional telemetry strings are the collector this demo does not ship:
 * unset, the browser relay drops every batch and the Session's agent tracer is
 * a no-op. Set them as Worker bindings (a Durable Object sees them too) to turn
 * browser and agent tracing on without an ingest token in the browser.
 */
export type AgentEnv = Cloudflare.InferEnv<typeof Chat> & {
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
