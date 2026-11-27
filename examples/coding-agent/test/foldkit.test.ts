import type { ConversationView, TranscriptView } from "@earendil-works/pi-durable";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { init } from "../src/client/page/session/init.ts";
import { Message } from "../src/client/page/session/message.ts";
import type { Model } from "../src/client/page/session/model.ts";
import { update } from "../src/client/page/session/update.ts";

const flags = { sessionId: "session-1", commandSession: "test" };

const view = (): ConversationView =>
  ({
    conversation: { id: ROOT_CONVERSATION_ID },
    entries: [],
    docs: {},
  }) as unknown as ConversationView;

const ready = (): Model => {
  const opened = update(init(flags).model, Message.ReceivedConversationView({ view: view() }));

  return update(
    opened.model,
    Message.ReceivedWorkspace({
      listing: {
        entries: [
          { path: "src", kind: "directory" },
          { path: "src/index.ts", kind: "file", size: 12 },
          { path: "README.md", kind: "file", size: 8 },
        ],
        truncated: false,
      },
    }),
  ).model;
};

describe("foldkit session update", () => {
  it("asks the Api for the conversation's settings when the page opens", () => {
    expect(init(flags).commands?.[0]).toMatchObject({ name: "Agent.get" });
  });

  it("treats an absent workspace as a state, not a failure", () => {
    const absent = update(ready(), Message.FoundNoWorkspace());

    expect(absent.model.workspaceStatus).toBe("absent");
    expect(absent.model.workspace).toStrictEqual([]);
    expect(absent.model.error).toBeUndefined();
  });

  it("sends a model change through the published configure call", () => {
    const model = update(
      ready(),
      Message.ReceivedAgentInfo({
        info: {
          model: { provider: "openai", modelId: "gpt-6-luna" },
          thinkingLevel: "off",
          tools: [],
        },
      }),
    ).model;
    const changed = update(
      model,
      Message.ChangedModel({ provider: "openai", modelId: "gpt-6-sol" }),
    );

    expect(changed.model.settingsStatus).toBe("loading");
    expect(changed.commands?.[0]).toMatchObject({
      name: "Conversation.configure",
      args: {
        conversationId: ROOT_CONVERSATION_ID,
        model: { provider: "openai", modelId: "gpt-6-sol" },
      },
    });
  });

  it("ignores a thinking level the page does not offer", () => {
    const model = ready();

    expect(update(model, Message.ChangedThinkingLevel({ level: "impossible" }))).toStrictEqual({
      model,
    });
  });

  it("loads the workspace when the first conversation view arrives", () => {
    const result = update(init(flags).model, Message.ReceivedConversationView({ view: view() }));

    expect(result.model.status).toBe("connected");
    expect(result.model.workspaceStatus).toBe("loading");
    expect(result.commands?.[0]).toMatchObject({
      name: "LoadWorkspace",
      args: { sessionId: "session-1" },
    });
  });

  it("does not refetch the workspace for a view with the same entries", () => {
    const first = update(init(flags).model, Message.ReceivedConversationView({ view: view() }));
    const second = update(first.model, Message.ReceivedConversationView({ view: view() }));

    expect(second.commands ?? []).toStrictEqual([]);
  });

  it("keeps the tree and loads the selected file", () => {
    const model = ready();
    const selected = update(model, Message.SelectedFile({ path: "src/index.ts" }));

    expect(selected.model.selectedPath).toBe("src/index.ts");
    expect(selected.model.fileStatus).toBe("loading");
    expect(selected.commands?.[0]).toMatchObject({
      name: "LoadFile",
      args: { sessionId: "session-1", path: "src/index.ts" },
    });
  });

  it("drops a selection the refreshed tree no longer contains", () => {
    const selected = update(ready(), Message.SelectedFile({ path: "src/index.ts" })).model;
    const refreshed = update(
      selected,
      Message.ReceivedWorkspace({
        listing: {
          entries: [{ path: "README.md", kind: "file", size: 8 }],
          truncated: false,
        },
      }),
    );

    expect(refreshed.model.selectedPath).toBeUndefined();
    expect(refreshed.model.file).toBeUndefined();
  });

  it("allocates a command id and submits the prompt to the one conversation", () => {
    const model = { ...ready(), draft: "add a test" };
    const result = update(model, Message.SubmittedDraft());

    expect(result.model.draft).toBe("");
    expect(result.model.submitting).toBe(true);
    expect(result.model.commandIds.sent).toBe(model.commandIds.sent + 1);
    expect(result.commands?.[0]).toMatchObject({
      name: "Submit",
      args: {
        conversationId: ROOT_CONVERSATION_ID,
        commandId: `test:${model.commandIds.sent}`,
        draft: {
          type: "input",
          content: "add a test",
          whenBusy: "followUp",
        },
      },
    });
  });

  it("asks for the earlier transcript and merges the page it returns", () => {
    const asked = update(ready(), Message.RequestedEarlier());

    expect(asked.commands?.[0]).toMatchObject({
      name: "LoadEarlier",
      args: { sessionId: "session-1" },
    });

    const transcript = {
      conversation: { id: ROOT_CONVERSATION_ID },
      docs: {},
      items: [
        { kind: "earlier" },
        {
          kind: "entry",
          entry: {
            id: 1,
            conversationId: ROOT_CONVERSATION_ID,
            kind: "user",
            model: [{ role: "user", content: "an earlier prompt", timestamp: 0 }],
          },
        },
      ],
    } as unknown as TranscriptView;

    const loaded = update(asked.model, Message.LoadedEarlier({ transcript }));

    expect(loaded.model.snapshot?.entries.map((entry) => entry.text)).toContain(
      "an earlier prompt",
    );
    expect(loaded.model.snapshot?.earlier).toBe(true);
    expect(loaded.model.workspaceSignature).toBe(asked.model.workspaceSignature);
  });

  it("requests a reset, clearing the preview and emitting the reset command", () => {
    const selected = update(ready(), Message.SelectedFile({ path: "src/index.ts" })).model;
    const result = update(selected, Message.RequestedReset());

    expect(result.model.workspaceStatus).toBe("loading");
    expect(result.model.selectedPath).toBeUndefined();
    expect(result.model.file).toBeUndefined();
    expect(result.commands?.[0]).toMatchObject({
      name: "ResetWorkspace",
      args: { sessionId: "session-1" },
    });
  });

  it("refreshes the tree once the reset succeeds", () => {
    const resetting = update(ready(), Message.RequestedReset()).model;
    const result = update(resetting, Message.ResetWorkspace());

    expect(result.model.workspaceError).toBeUndefined();
    expect(result.commands?.[0]).toMatchObject({
      name: "LoadWorkspace",
      args: { sessionId: "session-1" },
    });
  });

  it("switches the sidebar without touching the conversation", () => {
    const result = update(ready(), Message.ChangedSidebar({ sidebar: "terminal" }));

    expect(result.model.sidebar).toBe("terminal");
    expect(result.commands ?? []).toStrictEqual([]);
  });
});
