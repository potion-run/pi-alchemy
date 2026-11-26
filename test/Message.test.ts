import { describe, expect, it } from "@effect/vitest";
import { messageOf } from "../src/Message.ts";

describe("messageOf", () => {
  it("reads an Error's own message", () => {
    expect(messageOf(new Error("boom"))).toBe("boom");
  });

  it("reads a thrown string as it is", () => {
    expect(messageOf("plain")).toBe("plain");
  });

  it("reads a nested reason's message", () => {
    expect(messageOf({ message: "", reason: { message: "inner" } })).toBe("inner");
  });

  it("walks a reason's cause when the reason has no message", () => {
    expect(messageOf({ reason: { cause: new Error("deep") } })).toBe("deep");
  });

  it("pretty-prints a value with no message", () => {
    const message = messageOf({ code: "unknown" });

    expect(message.length).toBeGreaterThan(0);
    expect(message).not.toContain("[object Object]");
  });
});
