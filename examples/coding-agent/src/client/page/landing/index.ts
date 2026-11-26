import { Runtime, Subscription } from "foldkit";
import { Message, Model, init, update, view } from "./logic.ts";

const Landing = Runtime.makeApplication({
  Model,
  init,
  update,
  view,
  subscriptions: Subscription.make<Model, Message>()(() => ({})),
  container: document.getElementById("root"),
  devTools: { Message },
});

export const runLanding = (): void => {
  Runtime.run(Landing);
};
