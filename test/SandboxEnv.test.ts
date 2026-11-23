import { describe, expect, it } from "@effect/vitest";
import { dirnameOf } from "../src/SandboxEnv.ts";

describe("dirnameOf", () => {
  it("treats a bare relative path's directory as the current directory", () => {
    expect(dirnameOf("note.txt")).toBe(".");
    expect(dirnameOf("a/note.txt")).toBe("a");
    expect(dirnameOf("/note.txt")).toBe("/");
    expect(dirnameOf("/")).toBe("/");
  });
});
