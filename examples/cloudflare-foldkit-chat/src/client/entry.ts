import { SESSION_ROUTE } from "../routes.ts";
import { loadUsername } from "./identity.ts";
import { runJoin } from "./page/join/index.ts";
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

const conversationIdFromLocation = (): number | undefined => {
  const value = new URLSearchParams(window.location.search).get("conversation");

  if (value === null || !/^\d+$/.test(value)) return undefined;

  const id = Number(value);

  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
};

const sessionId = sessionIdFromLocation();

if (sessionId === undefined) {
  runLanding();
} else {
  const username = loadUsername();

  if (username === undefined) {
    runJoin({ sessionId });
  } else {
    runSession({
      sessionId,
      username,
      commandSession: crypto.randomUUID(),
      ...(conversationIdFromLocation() === undefined
        ? {}
        : { conversationId: conversationIdFromLocation() }),
    });
  }
}
