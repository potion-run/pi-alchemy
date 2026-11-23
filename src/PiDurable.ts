import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createRegistry,
  type ConversationId,
  type EntryRecord,
  type Harness,
  type HarnessOptions,
  type SettledSubmissionRecord,
  type Submission,
  type SubmissionDraft,
  type Wake,
} from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import { AgentHost, type AgentConfig } from "./AgentHost.ts";
import { type AgentStartError, AgentRequestError } from "./Errors.ts";

/** What `PiDurable` accepts: model access plus the Harness settings a host cannot supply. */
export interface PiDurableOptions {
  readonly models: HarnessOptions["models"];
  /** Installed extensions, tools, and tasks. Default: an empty registry. */
  readonly registry?: HarnessOptions["registry"];
  readonly settings?: HarnessOptions["settings"];
  readonly env?: HarnessOptions["env"];
  /** Runs in every commit that creates or forks a conversation. */
  readonly conversationCreated?: HarnessOptions["conversationCreated"];
  /** Receives failures that do not fail the calling operation. */
  readonly onReport?: HarnessOptions["onReport"];
}

/** A durable agent, wired to the conversation its host opened. */
export interface AgentHandle {
  /** The conversation this handle drives; stable for the host's lifetime. */
  readonly conversationId: ConversationId;
  /** Escape hatch for calls this handle does not wrap (forks, tasks, signals). */
  readonly harness: Harness;
  /** Durably admit user input, a passive entry write, or a continue. */
  submit(draft: SubmissionDraft): Effect.Effect<Submission, AgentRequestError>;
  /**
   * Submit to another conversation in the same Harness, arming the host first
   * exactly as `submit` does for the host's root conversation.
   */
  submitTo(
    conversationId: ConversationId,
    draft: SubmissionDraft,
  ): Effect.Effect<Submission, AgentRequestError>;
  /** Wait until the submission is answered (`done`) or failed (`unanswered`). */
  wait(submission: Submission): Effect.Effect<SettledSubmissionRecord, AgentRequestError>;
  /** The newest committed entries of the active transcript, newest first. */
  entries(limit?: number): Effect.Effect<ReadonlyArray<EntryRecord>, AgentRequestError>;
  /** Whether this agent needs a running process now, and the earliest sleep when it does not. */
  readonly wake: Effect.Effect<Wake, AgentRequestError>;
  /** Enable task scheduling: continue work a previous process left unfinished. */
  readonly resume: Effect.Effect<void, AgentRequestError>;
  /** Close the Harness. The platform also closes it when its scope ends. */
  readonly close: Effect.Effect<void, AgentRequestError>;
}

const request = <A>(what: string, fix: string, call: () => Promise<A>) =>
  Effect.tryPromise({
    try: call,
    catch: (cause) =>
      AgentRequestError.make({
        message: `The agent ${what}. Fix: ${fix}`,
        cause,
      }),
  });

const attempt = <A>(what: string, fix: string, call: () => A) =>
  Effect.try({
    try: call,
    catch: (cause) =>
      AgentRequestError.make({
        message: `The agent ${what}. Fix: ${fix}`,
        cause,
      }),
  });

const toAgentConfig = (options: PiDurableOptions): AgentConfig => {
  const base = { models: options.models, registry: options.registry ?? createRegistry() };

  const withSettings =
    options.settings === undefined ? base : { ...base, settings: options.settings };

  const withEnv = options.env === undefined ? withSettings : { ...withSettings, env: options.env };

  const withCreated =
    options.conversationCreated === undefined
      ? withEnv
      : { ...withEnv, conversationCreated: options.conversationCreated };

  return options.onReport === undefined
    ? withCreated
    : { ...withCreated, onReport: options.onReport };
};

/**
 * Open the durable agent this host owns.
 *
 * Requires the platform layer: `MemoryHost()` opens it in this process, and
 * the Cloudflare and Rivet layers open it on the object that owns the
 * conversation. The Harness lives for the layer's lifetime, so a submit and
 * the entries read after it see one conversation.
 *
 * ```typescript
 * Effect.gen(function* () {
 *   const agent = yield* PiDurable({ models });
 *   yield* agent.submit({ type: "write", entry: { kind: "app.note", data: { text: "hi" } } });
 *   return yield* agent.entries();
 * }).pipe(Effect.provide(MemoryHost()))
 * ```
 *
 * @layer
 * @requires @potion.run/pi-alchemy/AgentHost
 */
export const PiDurable = (
  options: PiDurableOptions,
): Effect.Effect<AgentHandle, AgentStartError, AgentHost> =>
  Effect.gen(function* () {
    const host = yield* AgentHost;
    const { harness, conversation } = yield* host.acquire(toAgentConfig(options));

    const submitTo = (
      conversationId: ConversationId,
      draft: SubmissionDraft,
    ): Effect.Effect<Submission, AgentRequestError> =>
      Effect.gen(function* () {
        yield* host.arm;

        return yield* request(
          "could not accept the submission",
          "check that the conversation exists, is idle (`waitForIdle`), and belongs to this Harness; a missing, busy, or read-only conversation rejects new input",
          () =>
            harness.conversation(conversationId, BACKGROUND_CONTEXT).then((target) => {
              if (target === undefined) {
                throw new Error(`Conversation ${conversationId} does not exist`);
              }

              return target.submit(draft, BACKGROUND_CONTEXT);
            }),
        );
      });

    return {
      conversationId: conversation.id,
      harness,
      submit: (draft) => submitTo(conversation.id, draft),
      submitTo,
      wait: (submission) =>
        request(
          "could not wait for the submission",
          "check that the Harness is still open; reacquire the submission with `harness.submission(id)` after a reopen",
          () => submission.wait(BACKGROUND_CONTEXT),
        ),
      entries: (limit = 50) =>
        request(
          "could not read the transcript",
          "check that the Harness is still open; a Host whose scope closed rejects every read",
          () =>
            conversation
              .entries({}, limit, undefined, BACKGROUND_CONTEXT)
              .then((page) => page.items),
        ),
      wake: attempt(
        "could not read its wake state",
        "reopen the agent with a host whose scope is still open; `harness.wake()` throws after the Harness closes",
        () => harness.wake(),
      ),
      resume: Effect.gen(function* () {
        yield* host.arm;

        return yield* attempt(
          "could not resume its Harness",
          "reopen the agent with a host whose scope is still open; `harness.resume()` throws after the Harness closes",
          () => harness.resume(),
        );
      }),
      close: request(
        "could not close its Harness",
        "close the platform layer's scope instead, so its finalizer owns the close",
        () => harness.close(BACKGROUND_CONTEXT),
      ),
    };
  });
