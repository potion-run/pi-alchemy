import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AgentSession, SandboxEnv } from "@potion.run/pi-alchemy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import { WORKSPACE_FILE_PATH, WORKSPACE_FILES_PATH, WORKSPACE_RESET_PATH } from "./routes.ts";
import { listWorkspace, readWorkspaceFile } from "./workspace-listing.ts";
import type {
  WorkspaceFileResult,
  WorkspaceListingResult,
  WorkspaceResetResult,
} from "./workspace-wire.ts";

const fail = (error: unknown, status: number): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(
    { ok: false, error: error instanceof Error ? error.message : String(error) },
    { status },
  );

const result = (
  body: WorkspaceListingResult | WorkspaceFileResult,
): HttpServerResponse.HttpServerResponse => HttpServerResponse.jsonUnsafe(body);

const methodNotAllowed = (): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(
    { ok: false, error: "Method not allowed" },
    { status: 405, headers: { Allow: "POST" } },
  );

/**
 * The object's workspace surface: a typed JSON read of the conversation's
 * workspace, served beside the agent's `AgentApi`.
 *
 * The caller is the session page, so there is no conversation id in the wire
 * shape: the object *is* the conversation. The session's harness supplies the
 * committed reads an `EnvTarget` needs, and the environment's own cwd is the
 * workspace root, so `"."` lists it in a test as well as in a sandbox.
 *
 * The reset route answers before the session's environment is opened, so
 * resetting never creates a sandbox just to kill it. Every other route asks
 * `env.existing` first: a page refresh is a read, and a read must not boot a
 * container or replace an expired workspace with an empty one.
 */
export const workspaceResponse = (
  request: Request,
  options: { readonly session: AgentSession; readonly env: SandboxEnv },
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
  Effect.gen(function* () {
    const url = new URL(request.url);
    const path = url.searchParams.get("path") ?? ".";
    const conversationId = options.session.agent.conversationId;

    if (url.pathname === WORKSPACE_RESET_PATH) {
      if (request.method !== "POST") return methodNotAllowed();

      const killed = yield* Effect.exit(options.env.kill(conversationId));

      if (Exit.isFailure(killed)) return fail(Cause.squash(killed.cause), 502);

      return HttpServerResponse.jsonUnsafe({ ok: true } satisfies WorkspaceResetResult);
    }

    if (url.pathname !== WORKSPACE_FILES_PATH && url.pathname !== WORKSPACE_FILE_PATH) {
      return HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });
    }

    const found = yield* Effect.exit(options.env.existing(conversationId));

    if (Exit.isFailure(found)) return fail(Cause.squash(found.cause), 502);

    if (Option.isNone(found.value)) {
      return result({
        ok: false,
        reason: "no-workspace",
        error:
          "This conversation has no workspace yet. Send a message and the agent's first command starts one.",
      });
    }

    const opened = yield* Effect.exit(options.session.environment);

    if (Exit.isFailure(opened)) return fail(Cause.squash(opened.cause), 502);
    if (Option.isNone(opened.value))
      return fail(new Error("This conversation has no workspace environment."), 503);

    const env = opened.value.value;

    if (url.pathname === WORKSPACE_FILES_PATH) {
      const listed = yield* Effect.exit(
        Effect.tryPromise({
          try: () => listWorkspace(env, path, BACKGROUND_CONTEXT),
          catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
        }),
      );

      if (Exit.isFailure(listed)) return fail(Cause.squash(listed.cause), 502);

      return listed.value.ok
        ? result({ ok: true, listing: listed.value.value })
        : result({ ok: false, reason: "unreadable", error: listed.value.error.message });
    }

    if (url.pathname === WORKSPACE_FILE_PATH) {
      const file = yield* Effect.exit(
        Effect.tryPromise({
          try: () => readWorkspaceFile(env, path, BACKGROUND_CONTEXT),
          catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
        }),
      );

      if (Exit.isFailure(file)) return fail(Cause.squash(file.cause), 502);

      return file.value.ok
        ? result({ ok: true, file: file.value.value })
        : result({ ok: false, reason: "unreadable", error: file.value.error.message });
    }

    return HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });
  });
