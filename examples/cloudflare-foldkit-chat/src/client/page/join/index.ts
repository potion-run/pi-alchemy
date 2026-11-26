import * as Effect from "effect/Effect";
import { Runtime, Subscription } from "foldkit";
import { Flags, Message, Model, init, update, view, type Flags as JoinFlags } from "./logic.ts";

const JoinPage = Runtime.makeApplication({
  Model,
  Flags,
  init,
  update,
  view,
  subscriptions: Subscription.make<Model, Message>()(() => ({})),
  container: document.getElementById("root"),
  devTools: { Message },
});

export const runJoin = (flags: JoinFlags): void => {
  Runtime.run(JoinPage, { flags: Effect.succeed(flags) });
};
