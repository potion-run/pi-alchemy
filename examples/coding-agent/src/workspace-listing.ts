import type { Context } from "@earendil-works/chord/context";
import {
  err,
  FileError,
  ok,
  type ExecutionEnv,
  type FileInfo,
  type Result,
} from "@earendil-works/pi-durable/env";
import {
  MAX_LISTING_ENTRIES,
  MAX_PREVIEW_BYTES,
  WORKSPACE_EXCLUDES,
  type WorkspaceEntry,
  type WorkspaceFile,
  type WorkspaceListing,
} from "./workspace-wire.ts";

const EXCLUDED: ReadonlySet<string> = new Set(WORKSPACE_EXCLUDES);

const MAX_DEPTH = 12;

const decoder = new TextDecoder();

/**
 * A caller's path, relative to the workspace. Absolute paths are treated as
 * workspace-relative, and `..` is rejected, so the preview can never leave the
 * conversation's workspace.
 */
export const workspacePathOf = (path: string): string | undefined => {
  const trimmed = path
    .trim()
    .replace(/^\/+/, "")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");

  if (trimmed === "" || trimmed === ".") return ".";

  const parts = trimmed.split("/");

  return parts.some((part) => part === "" || part === "..") ? undefined : parts.join("/");
};

const invalidPath = (path: string): FileError =>
  new FileError("invalid", `\`${path}\` is not a workspace-relative path`, path);

const byName = (left: FileInfo, right: FileInfo): number =>
  left.name < right.name ? -1 : left.name > right.name ? 1 : 0;

const entryOf = (info: FileInfo, path: string): WorkspaceEntry => ({
  path,
  kind: info.kind,
  size: info.size,
});

/**
 * The workspace tree, through the environment's own `listFiles` when it has
 * one (both sandbox adapters do), otherwise a bounded walk over `listDir`, as
 * pi-durable's contract says a caller falls back. The walk never follows a
 * symbolic link, skips the names the panel cannot render usefully, and stops
 * at the same entry bound the sandbox listing uses.
 */
export const listWorkspace = async (
  env: ExecutionEnv,
  path: string,
  context: Context,
): Promise<Result<WorkspaceListing, FileError>> => {
  const root = workspacePathOf(path);

  if (root === undefined) return err(invalidPath(path));

  if (env.listFiles !== undefined) {
    const listed = await env.listFiles(
      root,
      {
        exclude: WORKSPACE_EXCLUDES,
        hidden: true,
        gitignore: true,
        maxEntries: MAX_LISTING_ENTRIES,
      },
      context,
    );

    if (listed.ok) {
      return ok({
        entries: listed.value.entries.map((entry) => ({
          path: entry.path,
          kind: entry.kind,
        })),
        truncated: listed.value.truncated,
      });
    }

    if (listed.error.code !== "not_supported") return listed;
  }

  return walkWorkspace(env, root, context);
};

const walkWorkspace = async (
  env: ExecutionEnv,
  root: string,
  context: Context,
): Promise<Result<WorkspaceListing, FileError>> => {
  const entries: WorkspaceEntry[] = [];
  let truncated = false;

  const visit = async (
    directory: string,
    prefix: string,
    depth: number,
  ): Promise<Result<boolean, FileError>> => {
    const listed = await env.listDir(directory, context);

    if (!listed.ok) return listed;

    const children = [...listed.value].sort(byName);

    for (const info of children) {
      if (EXCLUDED.has(info.name)) continue;

      if (entries.length >= MAX_LISTING_ENTRIES) {
        truncated = true;

        return ok(false);
      }

      const path = prefix === "" ? info.name : `${prefix}/${info.name}`;

      entries.push(entryOf(info, path));

      if (info.kind === "directory" && depth < MAX_DEPTH) {
        const keepGoing = await visit(info.path, path, depth + 1);

        if (!keepGoing.ok) return keepGoing;
        if (!keepGoing.value) return ok(false);
      }
    }

    return ok(true);
  };

  const completed = await visit(root, "", 0);

  if (!completed.ok) return completed;

  return ok({ entries, truncated });
};

/** One file's preview: text, or why it cannot be shown. */
export const readWorkspaceFile = async (
  env: ExecutionEnv,
  path: string,
  context: Context,
): Promise<Result<WorkspaceFile, FileError>> => {
  const relative = workspacePathOf(path);

  if (relative === undefined) return err(invalidPath(path));

  const info = await env.fileInfo(relative, context);

  if (!info.ok) return info;

  if (info.value.kind !== "file") {
    return err(
      new FileError("invalid", `\`${relative}\` is a ${info.value.kind}, not a file`, relative),
    );
  }

  if (info.value.size > MAX_PREVIEW_BYTES) {
    return ok({ kind: "too_large", path: relative, size: info.value.size });
  }

  const bytes = await env.readBinaryFile(relative, context);

  if (!bytes.ok) return bytes;

  if (bytes.value.includes(0)) {
    return ok({ kind: "binary", path: relative, size: info.value.size });
  }

  return ok({
    kind: "text",
    path: relative,
    size: info.value.size,
    text: decoder.decode(bytes.value),
  });
};

const KIND_MARK = { file: "f", directory: "d", symlink: "l" } as const;

/** The listing as the model reads it: one `kind path` line per entry. */
export const workspaceTextOf = (listing: WorkspaceListing): string =>
  listing.entries.length === 0
    ? "(the workspace is empty)"
    : listing.entries.map((entry) => `${KIND_MARK[entry.kind]} ${entry.path}`).join("\n");
