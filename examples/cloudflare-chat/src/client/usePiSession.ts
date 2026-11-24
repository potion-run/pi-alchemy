import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import {
  ConversationTranscript,
  type ConversationRecord,
  type ConversationView,
  type Cursor,
  type EntryRecord,
  type Page,
  ROOT_CONVERSATION_ID,
  type TaskGraph,
} from "@earendil-works/pi-durable";
import { useAtom } from "@effect/atom-react";
import {
  agentProtocolHttp,
  type AgentClient,
  type AgentClientFailure,
  makeAgentAtoms,
  resumableConversation,
  type SubmissionSnapshot,
} from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { ChatApi } from "../auth.ts";
import { attributedPrompt } from "../identity.ts";
import { MAX_PROMPT_CHARACTERS } from "../limits.ts";
import { parsePresenceServerMessage } from "../presence-wire.ts";
import {
  chooseConversation,
  type ConnectionStatus,
  initialSessionState,
  sessionReducer,
  type ConversationSnapshot,
  type TranscriptGap,
} from "./session-state.ts";
import { browserAtomRuntimeFactory, browserManagedRuntime } from "./telemetry.ts";

type EntryPage = Page<EntryRecord, Cursor>;

type EntryQuery = {
  readonly minEntryId?: number;
  readonly maxEntryId?: number;
  readonly order?: "ascending" | "descending";
};

type CallOptions = { readonly headers: { readonly "x-chat-user": string } };

const LIVE_RETRY = Schedule.exponential("250 millis");

const presenceRetryDelay = (attempt: number): number => Math.min(250 * 2 ** attempt, 5_000);

const reportMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The atom setter rejects with the squashed cause; only transport failures get an automatic retry. */
const isTransportFailure = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  (error as { readonly _tag?: unknown })._tag === "RpcClientError";

export interface PiSession {
  readonly status: ConnectionStatus;
  readonly conversations: readonly ConversationRecord[];
  readonly activeConversationId: number | undefined;
  readonly activeConversation: ConversationSnapshot | undefined;
  readonly activity: TaskGraph | undefined;
  readonly error: string | undefined;
  openConversation(conversationId: number): void;
  createConversation(): void;
  forkConversation(conversationId: number, entryId: number): void;
  setTyping(conversationId: number, typing: boolean): void;
  submitPrompt(conversationId: number, content: string): Promise<boolean>;
  /** Loads the page of the transcript before the oldest entry loaded. */
  loadEarlier(conversationId: number): void;
  /** Loads the next page of entries missing in `gap`. */
  fillGap(conversationId: number, gap: TranscriptGap): void;
}

export function usePiSession(
  sessionId: string,
  username: string,
  initialConversationId?: number,
): PiSession {
  const [state, dispatch] = useReducer(sessionReducer, initialSessionState);
  const agentUrl = useMemo(
    () =>
      new URL(`/api/sessions/${encodeURIComponent(sessionId)}/api/agent`, window.location.origin)
        .href,
    [sessionId],
  );
  const presenceUrl = useMemo(
    () =>
      new URL(
        `/api/sessions/${encodeURIComponent(sessionId)}/presence?username=${encodeURIComponent(username)}`,
        window.location.origin,
      ).href,
    [sessionId, username],
  );
  const callOptions = useMemo<CallOptions>(
    () => ({ headers: { "x-chat-user": username } }),
    [username],
  );

  // Mutations go through the published atoms; reads use the typed client below.
  // `useMemo` keeps one atom service per session id while the hook calls stay
  // unconditional. The shared runtime factory is what puts every atom under
  // the browser tracer, so a click and the RPC it causes share one trace.
  const Agent = useMemo(
    () =>
      makeAgentAtoms(
        ChatApi,
        agentProtocolHttp(agentUrl).pipe(Layer.provide(FetchHttpClient.layer)),
        { runtime: browserAtomRuntimeFactory },
      ),
    [agentUrl],
  );
  const [, submit] = useAtom(Agent.mutation("Submit"), { mode: "promise" });
  const [, create] = useAtom(Agent.mutation("CreateConversation"), { mode: "promise" });
  const [, fork] = useAtom(Agent.mutation("ForkConversation"), { mode: "promise" });

  const selectedConversationRef = useRef(initialConversationId ?? ROOT_CONVERSATION_ID);
  // A conversation's view as last received, to apply operations to, and the
  // transcript the client holds, which keeps entries that left the view's
  // window and pages in older ones.
  const viewsRef = useRef(new Map<number, ConversationView>());
  const transcriptsRef = useRef(new Map<number, ConversationTranscript>());
  const presenceSocketRef = useRef<WebSocket | null>(null);
  const typingRef = useRef<{ conversationId: number; typing: boolean } | null>(null);
  const pendingPromptRef = useRef<{
    conversationId: number;
    content: string;
    commandId: string;
  } | null>(null);
  const pendingCreateRef = useRef<string | null>(null);
  const pendingForkRef = useRef<{
    conversationId: number;
    entryId: number;
    commandId: string;
  } | null>(null);
  const mutationTailRef = useRef<Promise<void>>(Promise.resolve());

  /** The atom setter reports the next settled result, so writes are serialized one at a time. */
  const serializeMutation = useCallback(<A>(operation: () => Promise<A>): Promise<A> => {
    const next = mutationTailRef.current.then(operation, operation);
    mutationTailRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }, []);

  const reportFailure = useCallback((error: unknown) => {
    dispatch({ type: "error", message: reportMessage(error) });
  }, []);

  const requestPage = useCallback(
    (conversationId: number, query: EntryQuery, limit: number): Promise<EntryPage> =>
      browserManagedRuntime.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* ChatApi.clientHttp(agentUrl).pipe(
              Effect.provide(FetchHttpClient.layer),
            );

            return yield* client.Entries.list(
              { conversationId, ...query, take: limit },
              callOptions,
            );
          }),
        ),
      ),
    [agentUrl, callOptions],
  );

  const transcriptFor = useCallback(
    (conversationId: number): ConversationTranscript => {
      let transcript = transcriptsRef.current.get(conversationId);

      if (transcript === undefined) {
        transcript = new ConversationTranscript((query, limit) =>
          requestPage(conversationId, query, limit),
        );
        transcriptsRef.current.set(conversationId, transcript);
      }

      return transcript;
    },
    [requestPage],
  );

  const showView = useCallback(
    (conversationId: number, view: ConversationView) => {
      viewsRef.current.set(conversationId, view);
      dispatch({ type: "view", conversationId, view: transcriptFor(conversationId).merge(view) });
    },
    [transcriptFor],
  );

  const selectConversation = useCallback((conversationId: number) => {
    selectedConversationRef.current = conversationId;
    dispatch({ type: "select", conversationId });
  }, []);

  useEffect(() => {
    viewsRef.current.clear();
    transcriptsRef.current.clear();
  }, [agentUrl, username]);

  useEffect(() => {
    const watch = Effect.gen(function* () {
      const client = yield* ChatApi.clientHttp(agentUrl).pipe(
        Effect.provide(FetchHttpClient.layer),
      );

      yield* client.Conversations.watch(callOptions).pipe(
        Stream.runForEach((frame) =>
          Effect.sync(() => {
            dispatch({ type: "connection", status: "connected" });

            if (frame.kind === "changed") {
              dispatch({ type: "conversation", conversation: frame.conversation });
              return;
            }

            dispatch({ type: "conversations", conversations: frame.conversations });

            const chosen = chooseConversation(frame.conversations, selectedConversationRef.current);

            if (chosen !== undefined) selectConversation(chosen);
          }),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.catch((error: AgentClientFailure) =>
        Effect.sync(() => {
          dispatch({ type: "connection", status: "connecting" });
          reportFailure(error);
        }),
      ),
      Effect.andThen(Effect.sleep("250 millis")),
      Effect.forever,
    );

    const fiber = browserManagedRuntime.runFork(watch);

    return () => {
      browserManagedRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [agentUrl, callOptions, reportFailure, selectConversation]);

  useEffect(() => {
    const conversationId = state.activeConversationId;

    if (conversationId === undefined) return;

    const watch = Effect.gen(function* () {
      const client = yield* ChatApi.clientHttp(agentUrl).pipe(
        Effect.provide(FetchHttpClient.layer),
      );

      yield* resumableConversation(
        client.conversation(conversationId),
        {},
        { call: callOptions, retry: LIVE_RETRY },
      ).pipe(
        Stream.runForEach((frame) =>
          Effect.sync(() => {
            if (frame.kind === "failed") {
              dispatch({ type: "error", message: frame.message });
              return;
            }

            if (frame.kind === "snapshot") {
              showView(conversationId, frame.view);
              return;
            }

            const view = viewsRef.current.get(conversationId);

            if (view !== undefined) showView(conversationId, applyImmutable(view, frame.ops));
          }),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.catch((error: AgentClientFailure) => Effect.sync(() => reportFailure(error))),
    );

    const fiber = browserManagedRuntime.runFork(watch);

    return () => {
      browserManagedRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [agentUrl, callOptions, reportFailure, showView, state.activeConversationId]);

  useEffect(() => {
    const watch = Effect.gen(function* () {
      const client = yield* ChatApi.clientHttp(agentUrl).pipe(
        Effect.provide(FetchHttpClient.layer),
      );

      yield* client.Activity.watch(callOptions).pipe(
        Stream.runForEach((activity) =>
          Effect.sync(() => dispatch({ type: "activity", activity })),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.catch((error: AgentClientFailure) => Effect.sync(() => reportFailure(error))),
      Effect.andThen(Effect.sleep("250 millis")),
      Effect.forever,
    );

    const fiber = browserManagedRuntime.runFork(watch);

    return () => {
      browserManagedRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [agentUrl, callOptions, reportFailure]);

  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const clearTyping = () => {
      const typing = typingRef.current;

      if (typing === null) return;

      typingRef.current = { conversationId: typing.conversationId, typing: false };
      dispatch({ type: "presence", conversationId: typing.conversationId, usernames: [] });
    };

    const connect = () => {
      const current = new WebSocket(presenceUrl);
      socket = current;
      presenceSocketRef.current = current;

      current.addEventListener("open", () => {
        attempt = 0;

        // Presence only knows the conversations a socket announces; the first
        // frame subscribes the tab even before anyone types.
        const typing = typingRef.current;

        if (typing !== null) {
          current.send(JSON.stringify({ type: "typing", ...typing }));
        } else if (selectedConversationRef.current !== undefined) {
          current.send(
            JSON.stringify({
              type: "typing",
              conversationId: selectedConversationRef.current,
              typing: false,
            }),
          );
        }
      });
      current.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;

        const frame = parsePresenceServerMessage(event.data);

        if (frame !== undefined) {
          dispatch({
            type: "presence",
            conversationId: frame.conversationId,
            usernames: frame.usernames,
          });
        }
      });
      current.addEventListener("close", () => {
        if (socket === current) {
          socket = null;
          presenceSocketRef.current = null;
        }

        if (disposed) return;

        clearTyping();
        retryTimer = setTimeout(connect, presenceRetryDelay(attempt));
        attempt += 1;
      });
      current.addEventListener("error", () => current.close());
    };

    connect();

    return () => {
      disposed = true;

      if (retryTimer !== undefined) clearTimeout(retryTimer);

      const typing = typingRef.current;
      typingRef.current = null;

      if (typing !== null) {
        dispatch({ type: "presence", conversationId: typing.conversationId, usernames: [] });
      }

      socket?.close(1000, "Session view closed");
    };
  }, [presenceUrl]);

  useEffect(() => {
    const conversationId = state.activeConversationId;

    if (conversationId === undefined) return;

    typingRef.current = { conversationId, typing: false };

    const socket = presenceSocketRef.current;

    if (socket !== null && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "typing", conversationId, typing: false }));
    }
  }, [state.activeConversationId]);

  const setTyping = useCallback((conversationId: number, typing: boolean) => {
    typingRef.current = { conversationId, typing };

    const socket = presenceSocketRef.current;

    if (socket !== null && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "typing", conversationId, typing }));
    }
  }, []);

  const waitForSubmission = useCallback(
    (conversationId: number, submissionId: number): Promise<SubmissionSnapshot> =>
      browserManagedRuntime.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* ChatApi.clientHttp(agentUrl).pipe(
              Effect.provide(FetchHttpClient.layer),
            );

            return yield* client.Submission.wait({ conversationId, submissionId }, callOptions);
          }),
        ),
      ),
    [agentUrl, callOptions],
  );

  const submitPrompt = useCallback(
    (conversationId: number, content: string): Promise<boolean> => {
      if (content.trim().length === 0) {
        dispatch({ type: "error", message: "A prompt must contain text" });
        return Promise.resolve(false);
      }

      if (content.length > MAX_PROMPT_CHARACTERS) {
        dispatch({
          type: "error",
          message: `A prompt cannot exceed ${MAX_PROMPT_CHARACTERS.toLocaleString()} characters`,
        });
        return Promise.resolve(false);
      }

      const pending = pendingPromptRef.current;

      if (
        pending === null ||
        pending.conversationId !== conversationId ||
        pending.content !== content
      ) {
        pendingPromptRef.current = {
          conversationId,
          content,
          commandId: crypto.randomUUID(),
        };
      }

      const prompt = pendingPromptRef.current;

      if (prompt === null) return Promise.resolve(false);

      dispatch({ type: "clear-error" });

      return serializeMutation(async () => {
        try {
          const accepted = await submit({
            payload: {
              conversationId,
              commandId: prompt.commandId,
              draft: {
                type: "input",
                content: attributedPrompt(username, content),
                whenBusy: "followUp",
              },
            },
            headers: callOptions.headers,
          });

          pendingPromptRef.current = null;

          try {
            const settled = await waitForSubmission(conversationId, accepted.submissionId);

            if (settled.status === "unanswered") {
              dispatch({
                type: "error",
                message: settled.reason ?? "The agent did not answer the prompt.",
              });
            }
          } catch (error) {
            // Admission is the durable acknowledgement; a lost wait still
            // leaves the submission readable through `Submission.status`.
            reportFailure(error);
          }

          return true;
        } catch (error) {
          reportFailure(error);
          return false;
        }
      });
    },
    [callOptions.headers, reportFailure, serializeMutation, submit, username, waitForSubmission],
  );

  const createConversation = useCallback(() => {
    pendingCreateRef.current ??= crypto.randomUUID();

    const commandId = pendingCreateRef.current;
    dispatch({ type: "clear-error" });

    void serializeMutation(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const created = await create({ payload: { commandId }, headers: callOptions.headers });

          pendingCreateRef.current = null;
          selectConversation(created.conversationId);
          return;
        } catch (error) {
          if (attempt === 0 && isTransportFailure(error)) continue;

          reportFailure(error);
          return;
        }
      }
    });
  }, [callOptions.headers, create, reportFailure, selectConversation, serializeMutation]);

  const forkConversation = useCallback(
    (conversationId: number, entryId: number) => {
      const pending = pendingForkRef.current;

      if (
        pending === null ||
        pending.conversationId !== conversationId ||
        pending.entryId !== entryId
      ) {
        pendingForkRef.current = { conversationId, entryId, commandId: crypto.randomUUID() };
      }

      const command = pendingForkRef.current;

      if (command === null) return;

      dispatch({ type: "clear-error" });

      void serializeMutation(async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const forked = await fork({
              payload: {
                conversationId,
                entryId,
                commandId: command.commandId,
              },
              headers: callOptions.headers,
            });

            pendingForkRef.current = null;
            selectConversation(forked.conversationId);
            return;
          } catch (error) {
            if (attempt === 0 && isTransportFailure(error)) continue;

            reportFailure(error);
            return;
          }
        }
      });
    },
    [callOptions.headers, fork, reportFailure, selectConversation, serializeMutation],
  );

  const openConversation = useCallback(
    (conversationId: number) => selectConversation(conversationId),
    [selectConversation],
  );

  const loadEarlier = useCallback((conversationId: number) => {
    const transcript = transcriptsRef.current.get(conversationId);

    if (transcript === undefined) return;

    transcript.loadEarlier(BACKGROUND_CONTEXT).then(
      (view) => dispatch({ type: "view", conversationId, view }),
      (error: unknown) => dispatch({ type: "error", message: reportMessage(error) }),
    );
  }, []);

  const fillGap = useCallback((conversationId: number, gap: TranscriptGap) => {
    const transcript = transcriptsRef.current.get(conversationId);

    if (transcript === undefined) return;

    transcript.fillGap(gap, BACKGROUND_CONTEXT).then(
      (view) => dispatch({ type: "view", conversationId, view }),
      (error: unknown) => dispatch({ type: "error", message: reportMessage(error) }),
    );
  }, []);

  const activeConversation =
    state.activeConversationId === undefined
      ? undefined
      : state.snapshots[state.activeConversationId];

  return {
    status: state.status,
    conversations: state.conversations,
    activeConversationId: state.activeConversationId,
    activeConversation,
    activity: state.activity,
    error: state.error,
    openConversation,
    createConversation,
    forkConversation,
    setTyping,
    submitPrompt,
    loadEarlier,
    fillGap,
  };
}
