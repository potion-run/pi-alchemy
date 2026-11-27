import * as Schema from "effect/Schema";
import type { WorkspaceEntry, WorkspaceFile } from "../../workspace-wire.ts";

export type { WorkspaceEntry, WorkspaceFile } from "../../workspace-wire.ts";

/**
 * What the Files panel is showing. `absent` is a state, not a failure: the
 * conversation has no sandbox yet, so there is nothing to read and nothing to
 * apologise for.
 */
export const WorkspaceStatus = Schema.Literals(["idle", "loading", "ready", "absent", "failed"]);

export type WorkspaceStatus = typeof WorkspaceStatus.Type;

/** The one line an empty Files panel shows, chosen by the state that emptied it. */
export const workspaceEmptyText = (status: WorkspaceStatus): string => {
  switch (status) {
    case "absent":
      return "No workspace yet. Send a message and the agent's first command starts one.";
    case "loading":
      return "Starting the workspace…";
    case "failed":
      return "The workspace could not be read.";
    case "idle":
    case "ready":
      return "The workspace is empty. Ask the agent to build something.";
  }
};

/** One rendered row of the file tree: its indentation and its display name. */
export interface WorkspaceRow {
  readonly entry: WorkspaceEntry;
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  readonly kind: WorkspaceEntry["kind"];
}

const segments = (path: string): readonly string[] => path.split("/");

const isDirectoryAt = (entry: WorkspaceEntry, index: number): boolean =>
  index < segments(entry.path).length - 1 || entry.kind === "directory";

/**
 * A flat listing as depth-first tree order: parents before their children,
 * directories before files at each level, then by name. The server returns a
 * complete relative-path listing; the page only decides how to draw it.
 */
export const workspaceOrder = (entries: readonly WorkspaceEntry[]): ReadonlyArray<WorkspaceEntry> =>
  [...entries].sort((left, right) => {
    const leftParts = segments(left.path);
    const rightParts = segments(right.path);
    const shared = Math.min(leftParts.length, rightParts.length);

    for (let index = 0; index < shared; index++) {
      if (leftParts[index] === rightParts[index]) continue;

      const leftDirectory = isDirectoryAt(left, index);
      const rightDirectory = isDirectoryAt(right, index);

      if (leftDirectory !== rightDirectory) return leftDirectory ? -1 : 1;

      return leftParts[index]! < rightParts[index]! ? -1 : 1;
    }

    return leftParts.length - rightParts.length;
  });

export const workspaceRows = (entries: readonly WorkspaceEntry[]): ReadonlyArray<WorkspaceRow> =>
  workspaceOrder(entries).map((entry) => {
    const parts = segments(entry.path);

    return {
      entry,
      path: entry.path,
      name: parts[parts.length - 1] ?? entry.path,
      depth: parts.length - 1,
      kind: entry.kind,
    };
  });

/** The badge a file row shows: a directory, a link, or the file's size. */
export const workspaceEntryLabel = (entry: WorkspaceEntry): string => {
  if (entry.kind === "directory") return "dir";
  if (entry.kind === "symlink") return "link";

  return entry.size === undefined ? "file" : formatBytes(entry.size);
};

export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;

  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
};

/** The preview's one-line state, so the view never invents wording. */
export const fileSummary = (file: WorkspaceFile): string => {
  switch (file.kind) {
    case "text":
      return `${formatBytes(file.size)} · text`;
    case "binary":
      return `${formatBytes(file.size)} · binary, not previewed`;
    case "too_large":
      return `${formatBytes(file.size)} · too large to preview`;
  }
};
