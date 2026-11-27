import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command } from "foldkit";
import {
  sessionWorkspaceFilePath,
  sessionWorkspaceFilesPath,
  sessionWorkspaceResetPath,
} from "../../../routes.ts";
import {
  WorkspaceFileResult,
  WorkspaceListingResult,
  WorkspaceResetResult,
} from "../../../workspace-wire.ts";
import { transcriptStoreFor } from "../../domain/transcript.ts";
import { Message } from "./message.ts";

const requestFailure = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const decode = <A>(schema: Schema.ConstraintDecoder<A>, body: unknown): Effect.Effect<A, Error> =>
  Effect.try({
    try: () => Schema.decodeUnknownSync(schema)(body),
    catch: (error) => new Error(requestFailure(error)),
  });

const responseFailure = async (response: Response): Promise<string> => {
  const fallback = `The workspace request failed (${response.status})`;

  try {
    const body: unknown = await response.json();

    if (
      typeof body === "object" &&
      body !== null &&
      "error" in body &&
      typeof body.error === "string"
    ) {
      return `${fallback}: ${body.error}`;
    }
  } catch {
    // A non-JSON error page has no message to preserve.
  }

  return fallback;
};

const fetchJson = <A>(
  schema: Schema.ConstraintDecoder<A>,
  url: string,
  method: "GET" | "POST" = "GET",
): Effect.Effect<A, Error> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () => fetch(url, { method, headers: { accept: "application/json" } }),
      catch: (error) => new Error(`The workspace request failed: ${requestFailure(error)}`),
    });

    if (!response.ok) {
      const reason = yield* Effect.promise(() => responseFailure(response));

      return yield* Effect.fail(new Error(reason));
    }

    const body = yield* Effect.tryPromise({
      try: () => response.json() as Promise<unknown>,
      catch: (error) => new Error(`The workspace response was not JSON: ${requestFailure(error)}`),
    });

    return yield* decode(schema, body);
  });

export const LoadWorkspace = Command.define("LoadWorkspace", {
  args: { sessionId: Schema.String },
  messages: [Message],
  execute: ({ sessionId }) =>
    fetchJson(WorkspaceListingResult, sessionWorkspaceFilesPath(sessionId)).pipe(
      Effect.match({
        onFailure: (error) => Message.FailedWorkspace({ reason: error.message }),
        onSuccess: (result) =>
          result.ok
            ? Message.ReceivedWorkspace({ listing: result.listing })
            : result.reason === "no-workspace"
              ? Message.FoundNoWorkspace()
              : Message.FailedWorkspace({ reason: result.error }),
      }),
    ),
});

export const LoadFile = Command.define("LoadFile", {
  args: { sessionId: Schema.String, path: Schema.String },
  messages: [Message],
  execute: ({ sessionId, path }) =>
    fetchJson(WorkspaceFileResult, sessionWorkspaceFilePath(sessionId, path)).pipe(
      Effect.match({
        onFailure: (error) => Message.FailedFile({ reason: error.message }),
        onSuccess: (result) =>
          result.ok
            ? Message.ReceivedFile({ file: result.file })
            : Message.FailedFile({ reason: result.error }),
      }),
    ),
});

export const ResetWorkspace = Command.define("ResetWorkspace", {
  args: { sessionId: Schema.String },
  messages: [Message],
  execute: ({ sessionId }) =>
    fetchJson(WorkspaceResetResult, sessionWorkspaceResetPath(sessionId), "POST").pipe(
      Effect.match({
        onFailure: (error) => Message.FailedReset({ reason: error.message }),
        onSuccess: () => Message.ResetWorkspace(),
      }),
    ),
});

export const LoadEarlier = Command.define("LoadEarlier", {
  args: { sessionId: Schema.String },
  messages: [Message],
  execute: ({ sessionId }) =>
    Effect.tryPromise({
      try: () => transcriptStoreFor(sessionId).loadEarlier(ROOT_CONVERSATION_ID),
      catch: (error) =>
        new Error(error instanceof Error ? error.message : "Loading earlier messages failed"),
    }).pipe(
      Effect.match({
        onFailure: (error) => Message.FailedEarlier({ reason: error.message }),
        onSuccess: (transcript) => Message.LoadedEarlier({ transcript }),
      }),
    ),
});
