import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AgentSession } from "@potion.run/pi-alchemy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import { listWorkspace, readWorkspaceFile } from "./workspace-listing.ts";
import type { WorkspaceFileResult, WorkspaceListingResult } from "./workspace-wire.ts";

const fail = (error: unknown, status: number): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(
    { ok: false, error: error instanceof Error ? error.message : String(error) },
    { status },
  );

const result = (
  body: WorkspaceListingResult | WorkspaceFileResult,
): HttpServerResponse.HttpServerResponse => HttpServerResponse.jsonUnsafe(body);

/**
 * The object's workspace surface: a typed JSON read of the conversation's
 * workspace, served beside the agent's `AgentApi`.
 *
 * The caller is the session page, so there is no conversation id in the wire
 * shape: the object *is* the conversation. The session's harness supplies the
 * committed reads an `EnvTarget` needs, and the environment's own cwd is the
 * workspace root, so `"."` lists it in a test as well as in a sandbox.
 */
export const workspaceResponse = (
  request: Request,
  options: { readonly session: AgentSession },
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
  Effect.gen(function* () {
    const url = new URL(request.url);
    const path = url.searchParams.get("path") ?? ".";

    const opened = yield* Effect.exit(options.session.environment);

    if (Exit.isFailure(opened)) return fail(Cause.squash(opened.cause), 502);
    if (Option.isNone(opened.value))
      return fail(new Error("This conversation has no workspace environment."), 503);

    const env = opened.value.value;

    if (url.pathname === "/api/workspace/files") {
      const listed = yield* Effect.exit(
        Effect.tryPromise({
          try: () => listWorkspace(env, path, BACKGROUND_CONTEXT),
          catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
        }),
      );

      if (Exit.isFailure(listed)) return fail(Cause.squash(listed.cause), 502);

      return listed.value.ok
        ? result({ ok: true, listing: listed.value.value })
        : result({ ok: false, error: listed.value.error.message });
    }

    if (url.pathname === "/api/workspace/file") {
      const file = yield* Effect.exit(
        Effect.tryPromise({
          try: () => readWorkspaceFile(env, path, BACKGROUND_CONTEXT),
          catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
        }),
      );

      if (Exit.isFailure(file)) return fail(Cause.squash(file.cause), 502);

      return file.value.ok
        ? result({ ok: true, file: file.value.value })
        : result({ ok: false, error: file.value.error.message });
    }

    return HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });
  });
