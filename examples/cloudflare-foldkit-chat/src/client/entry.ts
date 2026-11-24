import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { Runtime } from "foldkit";
import { ChatApi } from "./api.ts";
import { Flags, Message, Model, init, subscriptions, update } from "./main.ts";
import { view } from "./view.ts";
import "./styles.css";

/**
 * The Api client for the page's lifetime. Same-origin HTTP streams for live
 * reads, so the Durable Object's `api: { path: "/api/agent" }` is the only
 * route the client needs.
 */
const Resources = ChatApi.layerClientHttp("/api/agent").pipe(Layer.provide(FetchHttpClient.layer));

Runtime.run(
  Runtime.makeApplication({
    Model,
    Flags,
    init,
    update,
    view,
    subscriptions,
    resources: Resources,
    container: document.getElementById("root"),
    devTools: { Message },
  }),
  {
    // A fresh session per page load names this page's command ids, so a
    // reload never reuses a `commandId`.
    flags: Effect.succeed({ session: crypto.randomUUID() }),
  },
);
