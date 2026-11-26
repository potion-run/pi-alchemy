import * as Effect from "effect/Effect";
import { Runtime, Subscription } from "foldkit";
import { loadUsername } from "../../identity.ts";
import { Flags, Message, Model, init, update, view, type Flags as LandingFlags } from "./logic.ts";

const Landing = Runtime.makeApplication({
  Model,
  Flags,
  init,
  update,
  view,
  subscriptions: Subscription.make<Model, Message>()(() => ({})),
  container: document.getElementById("root"),
  devTools: { Message },
});

export const runLanding = (): void => {
  const flags: LandingFlags = { name: loadUsername() ?? "" };

  Runtime.run(Landing, { flags: Effect.succeed(flags) });
};
