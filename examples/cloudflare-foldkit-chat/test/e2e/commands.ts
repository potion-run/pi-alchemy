import type { BrowserCommand } from "vitest/node";

export interface FoldkitE2eResult {
  readonly url: string;
  readonly assistantText: string;
  readonly conversationCount: number;
  readonly activityVisible: boolean;
}

declare module "vitest/browser" {
  interface BrowserCommands {
    readonly driveFoldkitE2e: () => Promise<FoldkitE2eResult>;
  }
}

/**
 * Drives the deployed-to-dev Foldkit page in a fresh browser context. The
 * Vitest runner page stays open; the app gets its own page, so navigation and
 * cookies are the app's, not the test harness's.
 */
export const driveFoldkitE2e: BrowserCommand<[]> = async (context) => {
  const url = process.env.FOLDKIT_E2E_URL;

  if (url === undefined) {
    throw new Error("FOLDKIT_E2E_URL is missing; the e2e global setup did not start the app");
  }

  if (context.provider.name !== "playwright") {
    throw new Error(`The Foldkit e2e command needs Playwright, not ${context.provider.name}`);
  }

  const browser = context.context.browser();

  if (browser === null) {
    throw new Error("The Playwright provider did not expose a browser");
  }

  const appContext = await browser.newContext();
  const page = await appContext.newPage();

  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });

    await page.getByLabel("Display name").fill("Alice");
    await page.getByRole("button", { name: "Create session" }).click();
    await page.waitForURL(/\/sessions\/[^/]+/u, { timeout: 60_000 });

    await page.getByRole("heading", { name: "Session" }).waitFor({ timeout: 60_000 });
    await page.getByText("Connected", { exact: true }).waitFor({ timeout: 60_000 });

    await page.getByLabel("Message").fill("hello from a real browser");
    await page.getByRole("button", { name: "Send" }).click();

    const reply = page
      .locator(".transcript-message--assistant")
      .filter({ hasText: "hello from a real browser" })
      .first();

    await reply.waitFor({ timeout: 60_000 });
    const assistantText = await reply.innerText();

    await page.getByRole("button", { name: "New conversation" }).click();
    await page.waitForFunction(
      () => document.querySelectorAll(".conversation-navigation li a").length >= 2,
      undefined,
      { timeout: 60_000 },
    );
    const conversationCount = await page.locator(".conversation-navigation li a").count();

    await page.getByRole("button", { name: /Activity/u }).click();
    await page.getByRole("heading", { name: "Activity" }).waitFor({ timeout: 60_000 });
    const activityVisible = await page.getByRole("heading", { name: "Activity" }).isVisible();

    return { url, assistantText, conversationCount, activityVisible };
  } finally {
    await appContext.close();
  }
};
