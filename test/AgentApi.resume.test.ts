import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as S from "effect/String";
import { agentApiHandler, agentClient, resumableConversation } from "../src/AgentApi.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable } from "../src/PiDurable.ts";

const models = createModels();

const WatchRequest = Schema.Struct({
  tag: Schema.String,
  payload: Schema.Struct({ from: Schema.optionalKey(Schema.Int) }),
});

const decodeWatchRequest = Schema.decodeUnknownOption(Schema.fromJsonString(WatchRequest));

/** Records the `from` cursor of every watch call the RPC client sends. */
const recordWatchRequest = (
  body: string,
  watchPayloads: Array<{ readonly from?: number }>,
): boolean => {
  for (const line of S.split(body, "\n")) {
    const decoded = decodeWatchRequest(line);

    if (Option.isSome(decoded) && decoded.value.tag === "Conversation.watch") {
      watchPayloads.push(decoded.value.payload);

      return true;
    }
  }

  return false;
};

/**
 * Delivers the first watch response's real snapshot frame, then drops the
 * transport. The second pull errors, so the frame is queued before the
 * failure and the client sees exactly what a half-open connection delivers.
 */
const droppingWatchClient = (
  handler: (request: Request) => Promise<Response>,
  watchPayloads: Array<{ readonly from?: number }>,
): HttpClient.HttpClient => {
  let dropped = false;

  return HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const body = yield* Effect.promise(() => web.clone().text());
      const isWatch = recordWatchRequest(body, watchPayloads);
      const response = yield* Effect.promise(() => handler(web));

      if (!isWatch || dropped) return HttpClientResponse.fromWeb(request, response);

      dropped = true;

      const reader = response.body?.getReader();

      if (reader === undefined) return HttpClientResponse.fromWeb(request, response);

      const first = yield* Effect.promise(() => reader.read());

      yield* Effect.promise(() => reader.cancel()).pipe(Effect.ignore);

      let pending = first.done ? undefined : first.value;

      const droppedBody = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pending === undefined) {
            controller.error(new Error("test transport dropped"));

            return;
          }

          controller.enqueue(pending);
          pending = undefined;
        },
      });

      return HttpClientResponse.fromWeb(
        request,
        new Response(droppedBody, {
          status: response.status,
          headers: { "content-type": "application/x-ndjson" },
        }),
      );
    }),
  );
};

describe("resumableConversation", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("resubscribes with the newest entry id after the stream drops", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });

        yield* agent.submit({
          type: "write",
          entry: { kind: "app.note", data: { text: "before reconnect" } },
        });

        const { handler, dispose } = agentApiHandler(agent);
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const watchPayloads: Array<{ readonly from?: number }> = [];

        const client = yield* agentClient("http://test/api/agent", {
          httpClient: Layer.succeed(
            HttpClient.HttpClient,
            droppingWatchClient(handler, watchPayloads),
          ),
        });

        const frames = yield* resumableConversation(
          client,
          { conversationId: agent.conversationId },
          { retry: Schedule.recurs(2) },
        ).pipe(Stream.take(2), Stream.runCollect);

        const collected = Array.from(frames);

        expect(collected).toHaveLength(2);
        expect(collected[0]?.kind).toBe("snapshot");
        expect(collected[1]?.kind).toBe("snapshot");

        const first = collected[0];
        const second = collected[1];

        const lastEntryId = first?.kind === "snapshot" ? first.view.entries.at(-1)?.id : undefined;

        expect(lastEntryId).toBeDefined();
        expect(watchPayloads.length).toBeGreaterThanOrEqual(2);
        expect(watchPayloads[0]?.from).toBeUndefined();
        expect(watchPayloads[1]?.from).toBe(lastEntryId);

        const reconnected = second?.kind === "snapshot" ? second.view : undefined;

        expect(reconnected?.entries.at(-1)?.kind).toBe("app.note");
        expect(reconnected?.entries.at(-1)?.data).toStrictEqual({ text: "before reconnect" });
      }),
    );
  });
});
