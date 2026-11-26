import { SESSION_ROUTE } from "../routes.ts";
import { runLanding } from "./page/landing/index.ts";
import { runSession } from "./page/session/index.ts";
import "./styles.css";

const sessionIdFromLocation = (): string | undefined => {
  const match = SESSION_ROUTE.exec(window.location.pathname);

  if (match === null) return undefined;

  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return undefined;
  }
};

const sessionId = sessionIdFromLocation();

if (sessionId === undefined) {
  runLanding();
} else {
  runSession({ sessionId, commandSession: crypto.randomUUID() });
}
