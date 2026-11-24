import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import * as Atom from "effect/reactivity/Atom";

/**
 * The browser's tracer: OTLP/JSON to the app's own origin, where
 * `src/worker.ts` relays each batch with the deployment's credentials. The
 * exporter batches spans, exports them on its interval, and flushes the last
 * batch when its scope closes; this module holds one layer so the whole page
 * shares it rather than one per render.
 */
export const BrowserTelemetry = OtlpTracer.layer({
  url: `${location.origin}/api/telemetry/v1/traces`,
  resource: { serviceName: "pi-durable-chat-web" },
}).pipe(Layer.provide(OtlpSerialization.layerJson), Layer.provide(FetchHttpClient.layer));

/**
 * The RPC atoms' runtime factory. `makeAgentAtoms` takes the factory that
 * builds an `AtomRuntime`, so every atom runs under this tracer without the
 * layer being rebuilt per atom or per session.
 */
export const browserAtomRuntimeFactory: Atom.RuntimeFactory = Atom.context();

browserAtomRuntimeFactory.addGlobalLayer(BrowserTelemetry);

/**
 * The runtime for the client's hand-run effects (`agentClient` streams and
 * one-shot reads), so their spans join the same trace as the atoms'.
 */
export const browserManagedRuntime = ManagedRuntime.make(BrowserTelemetry);
