import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView } from "@earendil-works/pi-durable";
import {
  AgentApi,
  type ConversationFrame,
  makeTranscriptStore,
  type PageLoader,
} from "@potion.run/pi-alchemy";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

const applyFrame = (
  view: Option.Option<ConversationView>,
  frame: ConversationFrame,
): Option.Option<ConversationView> => {
  if (frame.kind === "snapshot") {
    return Option.some(frame.view);
  }

  if (frame.kind !== "ops") {
    return view;
  }

  return Option.map(view, (current) => applyImmutable(current, frame.ops));
};

// #region frames
export const foldFrames = (
  frames: ReadonlyArray<ConversationFrame>,
): Option.Option<ConversationView> => {
  const initial = Option.none<ConversationView>();

  return Arr.reduce(frames, initial, (view, frame) => applyFrame(view, frame));
};
// #endregion frames

export const views = Effect.gen(function* () {
  // #region stream
  const client = yield* AgentApi.clientHttp("https://app.example/api/agent");
  const chat = client.conversation(1);

  const views = chat.watch().pipe(
    Stream.mapAccum<Option.Option<ConversationView>, ConversationFrame, ConversationView>(
      () => Option.none<ConversationView>(),
      (view, frame) => {
        const next = applyFrame(view, frame);

        return [next, Option.toArray(next)];
      },
    ),
  );
  // #endregion stream

  return views;
});

/** The transport that fetches one history page; the app builds it over `AgentApi`. */
declare const fetchHistory: PageLoader;

/** One live view of a conversation, as the watch last delivered it. */
declare const liveView: ConversationView;

// #region transcript
/**
 * A live view only holds its window. The store keeps the whole transcript the
 * client has seen, pages earlier history on demand, and reports the ranges a
 * reconnect left missing.
 */
export const transcript = makeTranscriptStore(fetchHistory);

export const items = transcript.merge(1, liveView).items;
// #endregion transcript
