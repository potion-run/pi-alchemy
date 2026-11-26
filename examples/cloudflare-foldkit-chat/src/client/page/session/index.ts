import * as Effect from "effect/Effect";
import { Runtime } from "foldkit";
import { Flags, init, type Flags as SessionFlags } from "./init.ts";
import { Message } from "./message.ts";
import { Model } from "./model.ts";
import { sessionResources } from "./resources.ts";
import { subscriptions } from "./subscription.ts";
import { update } from "./update.ts";
import { view } from "./view.ts";

// APP

export const makeSessionApp = (flags: SessionFlags) =>
  Runtime.makeApplication({
    Model,
    Flags,
    init,
    update,
    view,
    subscriptions,
    container: document.getElementById("root"),
    resources: sessionResources(flags.sessionId, flags.username),
    devTools: { Message },
  });

export const runSession = (flags: SessionFlags): void => {
  Runtime.run(makeSessionApp(flags), { flags: Effect.succeed(flags) });
};
