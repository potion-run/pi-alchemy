import * as Option from "effect/Option";
import { routes } from "../routes.ts";
import { runLanding } from "./page/landing/index.ts";
import { runSession } from "./page/session/index.ts";
import "./styles.css";

const sessionId = Option.getOrUndefined(routes.pageSessionOf(window.location.pathname));

if (sessionId === undefined) {
  runLanding();
} else {
  runSession({ sessionId, commandSession: crypto.randomUUID() });
}
