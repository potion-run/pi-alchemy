import type { ConversationRecord, ConversationView, TaskGraph } from "@earendil-works/pi-durable";
import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { type Accepted, type AgentFailure } from "@potion.run/pi-alchemy";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { attributedPrompt } from "../identity.ts";
import { MAX_PROMPT_CHARACTERS } from "../limits.ts";
import type { Chat } from "./chat.ts";
import { makeChat } from "./chat.ts";
import { errorText, failureMessage, resultFailure } from "./failure.ts";
import {
  chooseConversation,
  conversationSnapshot,
  type ConnectionStatus,
  type ConversationSnapshot,
} from "./session-state.ts";
import { settledAtom } from "./settled-atom.ts";
import {
  makeTranscriptStore,
  type TranscriptGap,
  type TranscriptStore,
} from "./transcript-store.ts";

const EMPTY_VIEW = Atom.make<AsyncResult.AsyncResult<ConversationView, AgentFailure>>(
  AsyncResult.initial(),
);
const EMPTY_FAILURE = Atom.make<string | undefined>(undefined);

/** One live chat client per session and display name; the shared telemetry runtime stays global. */
export const useSessionChat = (sessionId: string, username: string): Chat =>
  useMemo(() => makeChat(sessionId, username), [sessionId, username]);

export interface SessionUi {
  readonly status: ConnectionStatus;
  readonly conversations: readonly ConversationRecord[];
  readonly activeConversationId: number | undefined;
  readonly activity: TaskGraph | undefined;
  readonly error: string | undefined;
  readonly openConversation: (conversationId: number) => void;
}

/** The session-wide live atoms: conversation list, chosen conversation, and activity graph. */
export const useSessionUi = (chat: Chat, initialConversationId: number | undefined): SessionUi => {
  const conversationsResult = useAtomValue(chat.conversations);
  const activityResult = useAtomValue(chat.activity);
  const conversations = Option.getOrElse(AsyncResult.value(conversationsResult), () => []);
  const activity = Option.getOrUndefined(AsyncResult.value(activityResult));
  const [activeConversationId, setActiveConversationId] = useState(initialConversationId);
  const pendingConversationRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (conversations.length === 0) return;

    const pending = pendingConversationRef.current;
    const exists = conversations.some(({ id }) => id === activeConversationId);

    // A create or fork selects a conversation before its changed frame joins
    // the live list; keep the selection instead of falling back to the root.
    if (pending !== undefined && pending === activeConversationId && !exists) return;

    if (pending !== undefined && exists) pendingConversationRef.current = undefined;

    const chosen = chooseConversation(conversations, activeConversationId);

    if (chosen !== undefined && chosen !== activeConversationId) setActiveConversationId(chosen);
  }, [conversations, activeConversationId]);

  const openConversation = useCallback((conversationId: number) => {
    pendingConversationRef.current = conversationId;
    setActiveConversationId(conversationId);
  }, []);

  const connectionFailure = resultFailure(conversationsResult);
  const activityFailure = resultFailure(activityResult);
  const error =
    connectionFailure !== undefined
      ? failureMessage(connectionFailure)
      : activityFailure !== undefined
        ? failureMessage(activityFailure)
        : undefined;

  return {
    status: AsyncResult.isFailure(conversationsResult)
      ? "failed"
      : AsyncResult.isSuccess(conversationsResult)
        ? "connected"
        : "connecting",
    conversations,
    activeConversationId,
    activity,
    error,
    openConversation,
  };
};

export interface ActiveConversation {
  readonly snapshot: ConversationSnapshot | undefined;
  readonly error: string | undefined;
  readonly loadEarlier: () => void;
  readonly fillGap: (gap: TranscriptGap) => void;
}

interface RenderedTranscript {
  readonly chat: Chat;
  readonly conversationId: number;
  readonly view: ReturnType<TranscriptStore["merge"]>;
}

/**
 * The active conversation's live view, folded through one stateful transcript
 * per conversation so paging keeps entries the window dropped. Page loads run
 * through an atom on the chat's runtime, not a second client or transport.
 */
export const useActiveConversation = (
  chat: Chat,
  activeConversationId: number | undefined,
  typing: readonly string[],
): ActiveConversation => {
  const registry = useContext(RegistryContext);
  const store = useMemo(
    () =>
      makeTranscriptStore((conversationId, query, limit) =>
        settledAtom(registry, chat.pageEntries(conversationId), { query, limit }),
      ),
    [chat, registry],
  );
  const viewAtom = useMemo(
    () =>
      activeConversationId === undefined
        ? EMPTY_VIEW
        : chat.conversation(activeConversationId).view,
    [chat, activeConversationId],
  );
  const failureAtom = useMemo(
    () =>
      activeConversationId === undefined
        ? EMPTY_FAILURE
        : chat.conversation(activeConversationId).failure,
    [chat, activeConversationId],
  );
  const view = useAtomValue(viewAtom);
  const liveFailure = useAtomValue(failureAtom);
  const [rendered, setRendered] = useState<RenderedTranscript>();
  const [pageError, setPageError] = useState<string>();

  useEffect(() => {
    setRendered(undefined);
    setPageError(undefined);
  }, [chat]);

  useEffect(() => {
    if (activeConversationId === undefined || !AsyncResult.isSuccess(view)) return;

    setRendered({
      chat,
      conversationId: activeConversationId,
      view: store.merge(activeConversationId, view.value),
    });
  }, [chat, store, activeConversationId, view]);

  useEffect(() => {
    setPageError(undefined);
  }, [activeConversationId]);

  const loadEarlier = useCallback(() => {
    if (activeConversationId === undefined) return;

    setPageError(undefined);

    store.loadEarlier(activeConversationId).then(
      (next) =>
        setRendered((current) =>
          current === undefined ||
          (current.chat === chat && current.conversationId === activeConversationId)
            ? { chat, conversationId: activeConversationId, view: next }
            : current,
        ),
      (error: unknown) => setPageError(errorText(error)),
    );
  }, [activeConversationId, chat, store]);

  const fillGap = useCallback(
    (gap: TranscriptGap) => {
      if (activeConversationId === undefined) return;

      setPageError(undefined);

      store.fillGap(activeConversationId, gap).then(
        (next) =>
          setRendered((current) =>
            current === undefined ||
            (current.chat === chat && current.conversationId === activeConversationId)
              ? { chat, conversationId: activeConversationId, view: next }
              : current,
          ),
        (error: unknown) => setPageError(errorText(error)),
      );
    },
    [activeConversationId, chat, store],
  );

  const viewFailure = resultFailure(view);
  const snapshot =
    activeConversationId === undefined ||
    rendered === undefined ||
    rendered.chat !== chat ||
    rendered.conversationId !== activeConversationId
      ? undefined
      : conversationSnapshot(activeConversationId, rendered.view, typing);

  return {
    snapshot,
    error:
      pageError ??
      (viewFailure === undefined ? undefined : failureMessage(viewFailure)) ??
      liveFailure,
    loadEarlier,
    fillGap,
  };
};

export interface ChatWriteCallbacks {
  readonly onSubmitted?: (conversationId: number, content: string) => void;
  readonly onConversationCreated?: (conversationId: number) => void;
  readonly onConversationForked?: (conversationId: number) => void;
}

export interface ChatWrites {
  readonly submit: AsyncResult.AsyncResult<Accepted, AgentFailure>;
  readonly create: AsyncResult.AsyncResult<{ readonly conversationId: number }, AgentFailure>;
  readonly fork: AsyncResult.AsyncResult<{ readonly conversationId: number }, AgentFailure>;
  readonly submitting: boolean;
  readonly creating: boolean;
  readonly forking: boolean;
  readonly submitError: string | undefined;
  readonly createError: string | undefined;
  readonly forkError: string | undefined;
  readonly submitPrompt: (conversationId: number, content: string) => void;
  readonly createConversation: () => void;
  readonly forkConversation: (conversationId: number, entryId: number) => void;
}

interface PendingSubmit {
  readonly conversationId: number;
  readonly content: string;
  readonly commandId: string;
}

interface PendingFork {
  readonly conversationId: number;
  readonly entryId: number;
  readonly commandId: string;
}

const useLatest = <A>(value: A) => {
  const ref = useRef(value);

  ref.current = value;

  return ref;
};

/**
 * The three write atoms and their typed failures. Each write resets its atom
 * before starting, so a previous success is never mistaken for this write's
 * admission; a lost reply keeps its `commandId` for a safe retry.
 */
export const useChatWrites = (chat: Chat, callbacks: ChatWriteCallbacks): ChatWrites => {
  const submit = useAtomValue(chat.Submit);
  const create = useAtomValue(chat.CreateConversation);
  const fork = useAtomValue(chat.ForkConversation);
  const setSubmit = useAtomSet(chat.Submit);
  const setCreate = useAtomSet(chat.CreateConversation);
  const setFork = useAtomSet(chat.ForkConversation);
  const latest = useLatest(callbacks);
  const pendingSubmitRef = useRef<PendingSubmit | null>(null);
  const pendingCreateRef = useRef<string | null>(null);
  const pendingForkRef = useRef<PendingFork | null>(null);
  const [validationError, setValidationError] = useState<string>();
  const [lastWrite, setLastWrite] = useState<"submit" | "create" | "fork">();

  const submitPrompt = useCallback(
    (conversationId: number, content: string) => {
      if (submit.waiting) return;

      setLastWrite("submit");
      setValidationError(undefined);

      if (content.trim().length === 0) {
        setValidationError("A prompt must contain text. Fix: type a message before sending.");
        return;
      }

      if (content.length > MAX_PROMPT_CHARACTERS) {
        setValidationError(
          `A prompt cannot exceed ${MAX_PROMPT_CHARACTERS.toLocaleString()} characters. Fix: shorten the message before sending.`,
        );
        return;
      }

      const pending = pendingSubmitRef.current;

      if (
        pending === null ||
        pending.conversationId !== conversationId ||
        pending.content !== content
      ) {
        pendingSubmitRef.current = { conversationId, content, commandId: crypto.randomUUID() };
      }

      const current = pendingSubmitRef.current;

      if (current === null) return;

      setSubmit(Atom.Reset);
      setSubmit({
        conversationId,
        commandId: current.commandId,
        draft: {
          type: "input",
          content: attributedPrompt(chat.username, content),
          whenBusy: "followUp",
        },
      });
    },
    [chat.username, setSubmit, submit.waiting],
  );

  const createConversation = useCallback(() => {
    if (create.waiting) return;

    setLastWrite("create");
    pendingCreateRef.current ??= crypto.randomUUID();
    setCreate(Atom.Reset);
    setCreate({ commandId: pendingCreateRef.current });
  }, [create.waiting, setCreate]);

  const forkConversation = useCallback(
    (conversationId: number, entryId: number) => {
      if (fork.waiting) return;

      setLastWrite("fork");

      const pending = pendingForkRef.current;

      if (
        pending === null ||
        pending.conversationId !== conversationId ||
        pending.entryId !== entryId
      ) {
        pendingForkRef.current = { conversationId, entryId, commandId: crypto.randomUUID() };
      }

      const current = pendingForkRef.current;

      if (current === null) return;

      setFork(Atom.Reset);
      setFork(current);
    },
    [fork.waiting, setFork],
  );

  useEffect(() => {
    if (!AsyncResult.isSuccess(submit)) return;

    const pending = pendingSubmitRef.current;

    if (pending === null) return;

    pendingSubmitRef.current = null;
    latest.current.onSubmitted?.(pending.conversationId, pending.content);
  }, [submit, latest]);

  useEffect(() => {
    if (!AsyncResult.isSuccess(create)) return;

    if (pendingCreateRef.current === null) return;

    pendingCreateRef.current = null;
    latest.current.onConversationCreated?.(create.value.conversationId);
  }, [create, latest]);

  useEffect(() => {
    if (!AsyncResult.isSuccess(fork)) return;

    const pending = pendingForkRef.current;

    if (pending === null) return;

    pendingForkRef.current = null;
    latest.current.onConversationForked?.(fork.value.conversationId);
  }, [fork, latest]);

  const submitFailure = resultFailure(submit);
  const createFailure = resultFailure(create);
  const forkFailure = resultFailure(fork);

  return {
    submit,
    create,
    fork,
    submitting: submit.waiting,
    creating: create.waiting,
    forking: fork.waiting,
    submitError:
      lastWrite !== "submit"
        ? undefined
        : (validationError ??
          (submitFailure === undefined
            ? undefined
            : failureMessage(submitFailure, pendingSubmitRef.current?.commandId))),
    createError:
      lastWrite !== "create" || createFailure === undefined
        ? undefined
        : failureMessage(createFailure, pendingCreateRef.current ?? undefined),
    forkError:
      lastWrite !== "fork" || forkFailure === undefined
        ? undefined
        : failureMessage(forkFailure, pendingForkRef.current?.commandId),
    submitPrompt,
    createConversation,
    forkConversation,
  };
};
