import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { describe, expect, it } from "vitest";
import { workspaceEmptyText, workspaceOrder } from "../src/client/domain/workspace.ts";
import { listWorkspace, readWorkspaceFile } from "../src/workspace-listing.ts";
import { MAX_PREVIEW_BYTES } from "../src/workspace-wire.ts";

const withWorkspace = async (
  use: (directory: string, env: NodeExecutionEnv) => Promise<void>,
): Promise<void> => {
  const directory = await mkdtemp(join(tmpdir(), "pi-coding-workspace-"));

  try {
    await use(directory, new NodeExecutionEnv({ cwd: directory }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

describe("workspace listing", () => {
  it("walks nested directories and skips the names the panel cannot use", () =>
    withWorkspace(async (directory, env) => {
      await mkdir(join(directory, "src", "nested"), { recursive: true });
      await mkdir(join(directory, "node_modules", "pkg"), { recursive: true });
      await writeFile(join(directory, "README.md"), "# hi\n");
      await writeFile(join(directory, "src", "nested", "deep.ts"), "export {};\n");
      await writeFile(join(directory, "node_modules", "pkg", "index.js"), "ignored\n");

      const listed = await listWorkspace(env, ".", BACKGROUND_CONTEXT);

      expect(listed.ok).toBe(true);
      if (!listed.ok) return;

      expect(listed.value.entries.map((entry) => entry.path)).toStrictEqual([
        "README.md",
        "src",
        "src/nested",
        "src/nested/deep.ts",
      ]);
    }));

  it("lists a subdirectory from a path with a trailing slash", () =>
    withWorkspace(async (directory, env) => {
      await mkdir(join(directory, "src"), { recursive: true });
      await writeFile(join(directory, "src", "index.ts"), "export {};\n");

      const listed = await listWorkspace(env, "src/", BACKGROUND_CONTEXT);

      expect(listed.ok).toBe(true);
      if (!listed.ok) return;

      expect(listed.value.entries.map((entry) => entry.path)).toStrictEqual(["index.ts"]);
    }));

  it("rejects a path that leaves the workspace", () =>
    withWorkspace(async (_directory, env) => {
      const listed = await listWorkspace(env, "../outside", BACKGROUND_CONTEXT);
      const read = await readWorkspaceFile(env, "../outside", BACKGROUND_CONTEXT);

      expect(listed.ok).toBe(false);
      expect(read.ok).toBe(false);
    }));

  it("shows text and refuses to guess at a binary file", () =>
    withWorkspace(async (directory, env) => {
      await writeFile(join(directory, "notes.md"), "# notes\n");
      await writeFile(join(directory, "image.bin"), new Uint8Array([0, 1, 2, 3]));

      const text = await readWorkspaceFile(env, "notes.md", BACKGROUND_CONTEXT);
      const binary = await readWorkspaceFile(env, "image.bin", BACKGROUND_CONTEXT);

      expect(text).toStrictEqual({
        ok: true,
        value: { kind: "text", path: "notes.md", size: 8, text: "# notes\n" },
      });
      expect(binary).toStrictEqual({
        ok: true,
        value: { kind: "binary", path: "image.bin", size: 4 },
      });
    }));

  it("does not load a file larger than the preview limit", () =>
    withWorkspace(async (directory, env) => {
      await writeFile(join(directory, "large.txt"), new Uint8Array(MAX_PREVIEW_BYTES + 1));

      const read = await readWorkspaceFile(env, "large.txt", BACKGROUND_CONTEXT);

      expect(read.ok).toBe(true);
      if (!read.ok) return;

      expect(read.value.kind).toBe("too_large");
    }));
});

describe("workspace states", () => {
  it("names an absent workspace instead of calling it empty", () => {
    expect(workspaceEmptyText("absent")).toContain("No workspace yet");
    expect(workspaceEmptyText("loading")).toBe("Starting the workspace…");
    expect(workspaceEmptyText("ready")).toContain("The workspace is empty");
    expect(workspaceEmptyText("absent")).not.toBe(workspaceEmptyText("ready"));
  });
});

describe("workspace tree order", () => {
  it("puts parents before children and directories before files", () => {
    const ordered = workspaceOrder([
      { path: "README.md", kind: "file" },
      { path: "src/b.ts", kind: "file" },
      { path: "src", kind: "directory" },
      { path: "src/a.ts", kind: "file" },
      { path: "docs", kind: "directory" },
      { path: "docs/guide.md", kind: "file" },
    ]);

    expect(ordered.map((entry) => entry.path)).toStrictEqual([
      "docs",
      "docs/guide.md",
      "src",
      "src/a.ts",
      "src/b.ts",
      "README.md",
    ]);
  });
});
