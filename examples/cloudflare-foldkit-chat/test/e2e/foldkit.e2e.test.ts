import { describe, expect, it } from "vitest";
import { commands } from "vitest/browser";

describe("Foldkit browser e2e", () => {
  it("creates a session, chats, creates a conversation, and opens Activity", async () => {
    const result = await commands.driveFoldkitE2e();

    expect(result.assistantText).toContain("hello from a real browser");
    expect(result.conversationCount).toBeGreaterThanOrEqual(2);
    expect(result.activityVisible).toBe(true);
  }, 180_000);
});
