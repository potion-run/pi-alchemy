import { useAtom } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type SubmitEvent, useEffect, useState } from "react";
import { SESSION_ROUTE } from "../routes.ts";
import { ChatSession } from "./ChatSession.tsx";
import { loadUsername, MAX_USERNAME_CHARACTERS, saveUsername } from "./identity.ts";
import { createSession } from "./session-creation.ts";

export function App() {
  const pathname = window.location.pathname;
  if (pathname === "/") return <LandingPage />;

  const match = SESSION_ROUTE.exec(pathname);
  if (match !== null && match[1].length > 0) {
    // Keep the session ID as the opaque encoded path segment the presence socket reuses.
    return <ExistingSession key={match[1]} sessionId={match[1]} />;
  }

  return (
    <main>
      <h1>Page not found</h1>
      <p>
        <a href="/">Return to the landing page</a>
      </p>
    </main>
  );
}

function LandingPage() {
  const [username, setUsername] = useState(() => loadUsername() ?? "");
  const [saveError, setSaveError] = useState<string>();
  const [creation, startSession] = useAtom(createSession);

  useEffect(() => {
    if (AsyncResult.isSuccess(creation)) window.location.assign(creation.value.url);
  }, [creation]);

  const error =
    saveError ??
    AsyncResult.matchWithError(creation, {
      onInitial: () => undefined,
      onError: () => undefined,
      onDefect: (defect) =>
        defect instanceof Error
          ? defect.message
          : "Session creation failed. Fix: check the Worker, then try again.",
      onSuccess: () => undefined,
    });

  const create = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();

    try {
      saveUsername(username);
      setSaveError(undefined);
      startSession({});
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Unable to save the display name");
    }
  };

  return (
    <main>
      <header>
        <h1>pi-durable</h1>
        <p>A minimal chat interface for durable conversations and forks.</p>
      </header>
      <section aria-labelledby="create-session-heading">
        <h2 id="create-session-heading">Start a session</h2>
        <p>Create an isolated durable session, send messages, and fork its transcript.</p>
        <form onSubmit={create}>
          <p>
            <label htmlFor="username">Display name</label>{" "}
            <input
              id="username"
              name="username"
              value={username}
              maxLength={MAX_USERNAME_CHARACTERS}
              autoComplete="nickname"
              required
              onChange={(event) => setUsername(event.currentTarget.value)}
            />
          </p>
          <button type="submit" disabled={creation.waiting}>
            {creation.waiting ? "Creating session…" : "Create session"}
          </button>
        </form>
        {error === undefined ? null : <p role="alert">{error}</p>}
      </section>
    </main>
  );
}

function ExistingSession({ sessionId }: { readonly sessionId: string }) {
  const [username, setUsername] = useState(loadUsername);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string>();

  if (username !== undefined) return <ChatSession sessionId={sessionId} username={username} />;

  const join = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setError(undefined);
    try {
      setUsername(saveUsername(draft));
    } catch (error) {
      setError(error instanceof Error ? error.message : "Unable to join session");
    }
  };

  return (
    <main>
      <header>
        <h1>pi-durable</h1>
        <p>You have been invited to a shared session.</p>
      </header>
      <section aria-labelledby="join-session-heading">
        <h2 id="join-session-heading">Join session</h2>
        <form onSubmit={join}>
          <p>
            <label htmlFor="join-username">Display name</label>{" "}
            <input
              id="join-username"
              name="username"
              value={draft}
              maxLength={MAX_USERNAME_CHARACTERS}
              autoComplete="nickname"
              autoFocus
              required
              onChange={(event) => setDraft(event.currentTarget.value)}
            />
          </p>
          <button type="submit">Join</button>
        </form>
        {error === undefined ? null : <p role="alert">{error}</p>}
      </section>
    </main>
  );
}
