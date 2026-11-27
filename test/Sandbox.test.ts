import { describe, expect, it } from "@effect/vitest";
import { SandboxCapabilityError } from "../src/Errors.ts";
import {
  isSandboxImage,
  sandboxCwdSteps,
  sandboxImageOf,
  type SandboxImage,
} from "../src/Sandbox.ts";

describe("sandbox image", () => {
  it("recognizes a portable image and not a resource declaration", () => {
    expect(isSandboxImage({ image: "node:22-bookworm" })).toBe(true);
    expect(isSandboxImage({ run: ["apt-get update"] })).toBe(true);
    expect(isSandboxImage(undefined)).toBe(false);
    expect(isSandboxImage("node:22-bookworm")).toBe(false);
  });

  it("reads the base, run steps, and logical name", () => {
    const image: SandboxImage = {
      image: "node:22-bookworm",
      run: ["apt-get update"],
      name: "Workspace",
    };

    expect(sandboxImageOf(image, "E2B")).toStrictEqual({
      image: "node:22-bookworm",
      run: ["apt-get update"],
      name: "Workspace",
    });
    expect(sandboxImageOf({ dockerfile: "Dockerfile" }, "E2B").name).toBe("Workspace");
  });

  it("rejects an image with no base or two bases", () => {
    expect(() => sandboxImageOf({}, "E2B")).toThrow(SandboxCapabilityError);
    expect(() =>
      sandboxImageOf({ image: "node:22-bookworm", dockerfile: "Dockerfile" }, "Daytona"),
    ).toThrow(SandboxCapabilityError);
  });

  it("creates a relative cwd under the provider home and keeps an absolute one", () => {
    expect(sandboxCwdSteps({}, "/home/user", "user")).toStrictEqual([]);
    expect(sandboxCwdSteps({ cwd: "work" }, "/home/user", "user")).toStrictEqual([
      "install -d -o user -g user /home/user/work",
    ]);
    expect(sandboxCwdSteps({ cwd: "/srv/work" }, "/home/user", "user")).toStrictEqual([
      "install -d -o user -g user /srv/work",
    ]);
  });
});
