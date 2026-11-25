/* oxlint-disable effecttsgo/crypto-random-uuid-in-effect -- every `commandId` here is the caller's idempotency key: the page allocates it and resends it on a retry, as the React example does. */
import type { SubmissionDraft } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { ChatApi } from "./agent-api.ts";

const conversationId = 1;

const entryId = 1;

const token = "token";

export const program = Effect.gen(function* () {
  // #region client
  const client = yield* ChatApi.clientHttp("https://app.example/api/agent");

  const call = { headers: { authorization: `Bearer ${token}` } };

  const draft: SubmissionDraft = {
    type: "write",
    entry: { kind: "app.note", data: { text: "hello" } },
  };

  // Bind the conversation once; every call below leaves the id out.
  const chat = client.conversation(conversationId);

  // `commandId` becomes the submission's durable `requestId`: the same id is the
  // same submission, not a second note.
  const accepted = yield* chat.submit(draft, { commandId: crypto.randomUUID(), ...call });

  // The first frame is the whole view; every later frame is Chord operations.
  const frames = chat.watch({}, call);
  const first = yield* frames.pipe(Stream.take(1), Stream.runHead);

  const view =
    Option.isSome(first) && first.value.kind === "snapshot" ? first.value.view : undefined;

  // Resolves from the durable record, so a reopen does not lose the answer.
  const settled = yield* chat.wait(accepted.submissionId, call);

  // One turn: submit and wait.
  const answered = yield* chat.ask("hello", call);

  // Create and fork are retry-safe with a `commandId`; without one, each call
  // creates a new conversation.
  const created = yield* client.CreateConversation({ commandId: crypto.randomUUID() }, call);

  const forked = yield* client.ForkConversation(
    { conversationId, entryId, commandId: crypto.randomUUID() },
    call,
  );

  const info = yield* chat.get(call);
  // `null` clears a field; an absent field leaves it as it is.
  const configured = yield* chat.configure({ thinkingLevel: "high" }, call);
  // #endregion client

  return { accepted, view, settled, answered, created, forked, info, configured };
});
