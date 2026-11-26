import { CommandIds, next } from "@potion.run/pi-alchemy/AgentFoldkit";
import { Story } from "foldkit";
import { describe, expect, it } from "vitest";
import { Chat } from "../src/client/api.ts";
import { NoteTyping, StopTyping, SyncConversationUrl } from "../src/client/page/session/command.ts";
import { init } from "../src/client/page/session/init.ts";
import { Message } from "../src/client/page/session/message.ts";
import type { Model } from "../src/client/page/session/model.ts";
import { update } from "../src/client/page/session/update.ts";

const flags = {
  sessionId: "session-1",
  username: "Alice",
  commandSession: "test",
};

const openRoot = () =>
  Story.steps(
    Story.message(Message.ReceivedConversationsSnapshot({ conversations: [{ id: 1 }] })),
    Story.Command.resolve(SyncConversationUrl, Message.SyncedUrl()),
    Story.model((model: Model) => {
      expect(model.activeConversationId).toBe(1);
      expect(model.status).toBe("connected");
    }),
  );

describe("foldkit session update", () => {
  it("allocates a page command id and submits an attributed prompt", () => {
    Story.story(
      update,
      Story.given(init(flags).model),
      openRoot(),
      Story.message(Message.UpdatedDraft({ value: "hello" })),
      Story.Command.resolve(NoteTyping, Message.PresenceNoted()),
      Story.model((model: Model) => {
        expect(model.draft).toBe("hello");
      }),
      Story.message(Message.SubmittedDraft()),
      Story.Command.resolve(StopTyping, Message.PresenceNoted()),
      Story.Command.resolve(
        Chat.Submit,
        Chat.Message.SucceededSubmit({
          commandId: "test:0",
          accepted: { submissionId: 1, conversationId: 1 },
        }),
      ),
      Story.model((model: Model) => {
        expect(model.draft).toBe("");
        expect(model.submitting).toBe(false);
        expect(model.commandIds.sent).toBe(1);
      }),
    );
  });

  it("emits the submit command with the attribution and follow-up policy", () => {
    const model = {
      ...init(flags).model,
      status: "connected" as const,
      activeConversationId: 1,
      draft: "hello",
    };
    const result = update(model, Message.SubmittedDraft());
    const command = result.commands?.[0];

    expect(command?.name).toBe("StopTyping");
    expect(result.commands?.[1]).toMatchObject({
      name: "Submit",
      args: {
        conversationId: 1,
        commandId: "test:0",
        draft: {
          type: "input",
          content: "[Alice]\nhello",
          whenBusy: "followUp",
        },
      },
    });
    expect(next(model.commandIds)).toStrictEqual({
      commandId: "test:0",
      commandIds: CommandIds.make({ session: "test", sent: 1 }),
    });
  });

  it("selects a newly created conversation and clears the old view", () => {
    Story.story(
      update,
      Story.given(init(flags).model),
      openRoot(),
      Story.message(Message.RequestedCreateConversation()),
      Story.Command.resolve(
        Chat.CreateConversation,
        Chat.Message.SucceededCreateConversation({ commandId: "test:0", conversationId: 2 }),
      ),
      Story.Command.resolve(SyncConversationUrl, Message.SyncedUrl()),
      Story.model((model: Model) => {
        expect(model.activeConversationId).toBe(2);
        expect(model.snapshot).toBeUndefined();
        expect(model.creating).toBe(false);
      }),
    );
  });

  it("keeps the live typing indicator on the conversation it belongs to", () => {
    Story.story(
      update,
      Story.given(init(flags).model),
      openRoot(),
      Story.message(Message.ReceivedPresence({ conversationId: 1, usernames: ["Bob"] })),
      Story.model((model: Model) => {
        expect(model.typing).toStrictEqual(["Bob"]);
      }),
      Story.message(Message.ReceivedPresence({ conversationId: 2, usernames: ["Eve"] })),
      Story.model((model: Model) => {
        expect(model.typing).toStrictEqual(["Bob"]);
      }),
    );
  });

  it("toggles the activity panel without allocating a session command id", () => {
    Story.story(
      update,
      Story.given(init(flags).model),
      Story.message(Message.ToggledActivity()),
      Story.model((model: Model) => {
        expect(model.activityOpen).toBe(true);
        expect(model.commandIds).toStrictEqual(CommandIds.make({ session: "test", sent: 0 }));
      }),
    );
  });
});

describe("foldkit landing update", () => {
  it("returns the create-session command for a valid display name", async () => {
    const {
      Message: LandingMessage,
      init: landingInit,
      update: landingUpdate,
    } = await import("../src/client/page/landing/logic.ts");
    const model = {
      ...landingInit({ name: "" }).model,
      name: "Alice",
    };
    const result = landingUpdate(model, LandingMessage.Submitted());

    expect(result.commands?.[0]?.name).toBe("CreateSession");
    expect(result.model.creating).toBe(true);
  });

  it("navigates once the server returns the session URL", async () => {
    const {
      Message: LandingMessage,
      init: landingInit,
      update: landingUpdate,
    } = await import("../src/client/page/landing/logic.ts");
    const result = landingUpdate(
      landingInit({ name: "" }).model,
      LandingMessage.CreatedSession({ url: "/sessions/abc" }),
    );

    expect(result.commands?.[0]).toMatchObject({
      name: "Navigate",
      args: { url: "/sessions/abc" },
    });
  });

  it("rejects an empty display name locally", async () => {
    const {
      Message: LandingMessage,
      init: landingInit,
      update: landingUpdate,
    } = await import("../src/client/page/landing/logic.ts");
    const result = landingUpdate(landingInit({ name: "" }).model, LandingMessage.Submitted());

    expect(result.commands).toBeUndefined();
    expect(result.model.error).toMatchObject({ _tag: "Some", value: "Enter a display name" });
  });
});
