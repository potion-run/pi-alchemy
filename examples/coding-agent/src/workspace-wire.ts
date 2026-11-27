import * as Schema from "effect/Schema";

/**
 * The workspace root inside the sandbox. It is the user account's own directory,
 * so the sandbox user can write it, and it is the environment's cwd because the
 * definition names it as `agent.cwd`.
 */
export const WORKSPACE_ROOT = "/home/user/workspace";

/** The only entries the workspace panel shows: a bounded, readable project tree. */
export const WORKSPACE_EXCLUDES = [
  ".git",
  ".turbo",
  ".cache",
  "node_modules",
  "dist",
  "build",
  ".next",
  "target",
] as const;

/** The UI's preview limit; larger files are listed but not fetched. */
export const MAX_PREVIEW_BYTES = 128 * 1024;

/** The UI's listing bound; the sandbox adapter's own `listFiles` bound is 50k. */
export const MAX_LISTING_ENTRIES = 2_000;

export const WorkspaceKind = Schema.Literals(["file", "directory", "symlink"]);

export type WorkspaceKind = typeof WorkspaceKind.Type;

export const WorkspaceEntry = Schema.Struct({
  path: Schema.String,
  kind: WorkspaceKind,
  size: Schema.optionalKey(Schema.Number),
});

export type WorkspaceEntry = typeof WorkspaceEntry.Type;

export const WorkspaceListing = Schema.Struct({
  entries: Schema.Array(WorkspaceEntry),
  truncated: Schema.Boolean,
});

export type WorkspaceListing = typeof WorkspaceListing.Type;

export const WorkspaceListingResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), listing: WorkspaceListing }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);

export type WorkspaceListingResult = typeof WorkspaceListingResult.Type;

export const WorkspaceFile = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("text"),
    path: Schema.String,
    size: Schema.Number,
    text: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("binary"),
    path: Schema.String,
    size: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("too_large"),
    path: Schema.String,
    size: Schema.Number,
  }),
]);

export type WorkspaceFile = typeof WorkspaceFile.Type;

export const WorkspaceFileResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), file: WorkspaceFile }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);

export type WorkspaceFileResult = typeof WorkspaceFileResult.Type;
