import { applyImmutable } from "@earendil-works/chord/delta";
import {
  ConversationTranscript,
  type ConversationRecord,
  type ConversationView,
  type TaskGraph,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
  initialSessionState,
  sessionReducer,
  type SessionState,
} from "../src/client/session-state.ts";
import { formatScheduledInstruction } from "../src/scheduled-instruction.ts";

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const assistant = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "faux",
  provider: "faux",
  model: "faux",
  usage,
  stopReason: "stop",
  timestamp: 2,
});

const user = (id: number, content: string) => ({
  id,
  conversationId: 1,
  kind: "pi.user",
  model: [{ role: "user", content, timestamp: 1 }],
});

const conversation = (id: number, extra: Record<string, unknown> = {}): ConversationRecord =>
  ({ id, ...extra }) as unknown as ConversationRecord;

const viewOf = (
  entries: readonly object[],
  docs: Record<string, object> = {},
  before?: number,
): ConversationView =>
  ({
    conversation: { id: 1 },
    entries,
    docs,
    ...(before === undefined ? {} : { before }),
  }) as unknown as ConversationView;

/** A client transcript that never pages: the tests below only merge views. */
const transcript = () => new ConversationTranscript(async () => ({ items: [] }));

/** Merges `view` into `client` and shows it, as the session hook does. */
const show = (
  state: SessionState,
  view: ConversationView,
  client: ConversationTranscript = transcript(),
): SessionState =>
  sessionReducer(state, { type: "view", conversationId: 1, view: client.merge(view) });

describe("session state", () => {
  it("renders a late join and the streamed answer from view operations", () => {
    let view = viewOf([user(2, "Hello")], {
      "pi.live": {
        run: { taskId: 5, inputs: [3], turns: 0 },
        generation: { attempt: 1, message: assistant("Hel") },
      },
      "pi.agent": { thinkingLevel: "off", tools: [] },
      "pi.usage": { models: {}, tools: {} },
    });
    const client = transcript();
    let state = show(initialSessionState, view, client);
    expect(state.snapshots[1]).toMatchObject({
      entries: [{ role: "user", text: "Hello" }],
      live: { active: true, text: "Hel" },
      agent: { thinkingLevel: "off", tools: [] },
      usage: { models: {}, tools: {} },
    });

    const apply = (ops: Parameters<typeof applyImmutable>[1]) => {
      view = applyImmutable(view, ops);
      state = show(state, view, client);
    };

    apply([["a", ["docs", "pi.live", "generation", "message", "content", 0, "text"], "lo"]]);
    expect(state.snapshots[1]?.live).toEqual({ active: true, text: "Hello" });

    apply([
      [
        "p",
        ["entries"],
        1,
        0,
        [{ id: 4, conversationId: 1, kind: "pi.assistant", model: [assistant("Hello")] }],
      ],
      ["d", ["docs", "pi.live", "generation"]],
      ["d", ["docs", "pi.live", "run"]],
    ]);
    expect(state.snapshots[1]).toMatchObject({
      entries: [
        { role: "user", text: "Hello" },
        { role: "assistant", text: "Hello" },
      ],
      live: null,
    });
  });

  it("selects from the conversation snapshot and upserts committed records", () => {
    let state = sessionReducer(initialSessionState, {
      type: "conversations",
      conversations: [
        conversation(1),
        conversation(7, { owner: { conversationId: 1, taskId: 2 } }),
      ],
    });
    expect(state.conversations.map(({ id }) => id)).toEqual([1, 7]);
    expect(state.activeConversationId).toBe(1);

    state = sessionReducer(state, { type: "select", conversationId: 7 });
    expect(state.activeConversationId).toBe(7);

    state = sessionReducer(state, {
      type: "conversations",
      conversations: [conversation(1), conversation(7), conversation(9)],
    });
    expect(state.activeConversationId).toBe(7);

    state = sessionReducer(state, {
      type: "conversation",
      conversation: conversation(7, { owner: { conversationId: 1, taskId: 3 } }),
    });
    expect(state.conversations).toEqual([
      { id: 1 },
      { id: 7, owner: { conversationId: 1, taskId: 3 } },
      { id: 9 },
    ]);
    expect(state.activeConversationId).toBe(7);
  });

  it("keeps a URL conversation from the first snapshot and falls back to the root", () => {
    let state = sessionReducer(initialSessionState, { type: "select", conversationId: 7 });
    state = sessionReducer(state, {
      type: "conversations",
      conversations: [conversation(1), conversation(7)],
    });
    expect(state.activeConversationId).toBe(7);

    state = sessionReducer(state, {
      type: "conversations",
      conversations: [conversation(1), conversation(2)],
    });
    expect(state.activeConversationId).toBe(1);

    state = sessionReducer(state, {
      type: "conversations",
      conversations: [conversation(3), conversation(4)],
    });
    expect(state.activeConversationId).toBe(3);
  });

  it("labels scheduled deliveries rather than user messages", () => {
    const state = show(
      initialSessionState,
      viewOf([
        user(
          2,
          formatScheduledInstruction({ id: "schedule:2", instruction: "Look outside the window" }),
        ),
        user(
          3,
          formatScheduledInstruction({
            id: "schedule:3",
            instruction: "Check again tomorrow",
            recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "Europe/Vienna" },
          }),
        ),
      ]),
    );
    expect(state.snapshots[1]?.entries).toEqual([
      expect.objectContaining({
        role: "scheduled",
        text: "Look outside the window",
        canFork: false,
      }),
      expect.objectContaining({ role: "scheduled", text: "Check again tomorrow", canFork: false }),
    ]);
  });

  it("labels compaction and reset entries in place and strips the summary wrapper", () => {
    const state = show(
      initialSessionState,
      viewOf([
        user(2, "Before the summary"),
        {
          id: 5,
          conversationId: 1,
          kind: "pi.compaction",
          head: 3,
          model: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nUser asked about weather.\n</summary>",
                },
              ],
              timestamp: 1,
            },
          ],
          data: { reason: "threshold" },
        },
        { id: 6, conversationId: 1, kind: "pi.reset", head: 6 },
        {
          id: 7,
          conversationId: 1,
          kind: "pi.reset",
          head: 7,
          model: [{ role: "user", content: "Continue from the handoff.", timestamp: 2 }],
        },
      ]),
    );
    // The view keeps the history; head markers sit where they were written.
    expect(state.snapshots[1]?.entries).toEqual([
      expect.objectContaining({ role: "user", text: "Before the summary" }),
      expect.objectContaining({
        role: "compaction",
        text: "User asked about weather.",
        canFork: false,
      }),
      expect.objectContaining({ role: "reset", text: "Context reset", canFork: false }),
      expect.objectContaining({
        role: "reset",
        text: "Continue from the handoff.",
        canFork: false,
      }),
    ]);
  });

  it("omits the rendered diagnostics block from tool result text", () => {
    const diagnostics = [{ severity: "warn", code: "truncated", message: "Output truncated" }];
    const state = show(
      initialSessionState,
      viewOf([
        {
          id: 4,
          conversationId: 1,
          kind: "pi.tool-result",
          model: [
            {
              role: "toolResult",
              toolCallId: "call-1",
              toolName: "get_weather",
              content: [
                { type: "text", text: "Sunny" },
                { type: "text", text: "<harness>\n[warn] Output truncated\n</harness>" },
              ],
              details: { source: "cache" },
              isError: false,
              timestamp: 1,
            },
          ],
          data: { diagnostics },
        },
      ]),
    );
    expect(state.snapshots[1]?.entries).toEqual([
      expect.objectContaining({
        role: "tool",
        text: "Sunny",
        diagnostics,
        toolResult: {
          callId: "call-1",
          name: "get_weather",
          isError: false,
          details: { source: "cache" },
        },
      }),
    ]);
  });

  it("keeps assistant tool calls structured instead of repeating them as transcript text", () => {
    const state = show(
      initialSessionState,
      viewOf([
        {
          id: 3,
          conversationId: 1,
          kind: "pi.assistant",
          model: [
            {
              ...assistant("I will check."),
              content: [
                { type: "text", text: "I will check." },
                {
                  type: "toolCall",
                  id: "call-1",
                  name: "get_weather",
                  arguments: { location: "Vienna" },
                },
              ],
            },
          ],
        },
      ]),
    );
    expect(state.snapshots[1]?.entries).toEqual([
      expect.objectContaining({
        role: "assistant",
        text: "I will check.",
        toolCalls: [{ callId: "call-1", name: "get_weather", args: { location: "Vienna" } }],
      }),
    ]);
  });

  it("shows tool progress, compactions, the agent, and usage from the view's documents", () => {
    const state = show(
      initialSessionState,
      viewOf([], {
        "pi.live": {
          run: { taskId: 5, inputs: [3], turns: 1 },
          tools: [
            {
              callId: "call-1",
              name: "search",
              status: "running",
              taskId: 8,
              output: "searching",
              details: { matches: 2 },
              diagnostics: [{ severity: "info", message: "Using cached index" }],
            },
          ],
          compactions: [{ taskId: 9, trigger: "threshold", blocking: true, attempt: 1 }],
        },
        "pi.agent": {
          model: { provider: "openai", modelId: "gpt-test" },
          thinkingLevel: "high",
          tools: ["search"],
        },
        "pi.usage": {
          models: {
            "openai/gpt-test": { ...usage, input: 10, output: 5, totalTokens: 15 },
          },
          tools: {},
        },
      }),
    );
    expect(state.snapshots[1]).toMatchObject({
      live: { active: true, text: "" },
      tools: [
        {
          callId: "call-1",
          name: "search",
          status: "running",
          output: "searching",
          details: { matches: 2 },
          diagnostics: [{ severity: "info", message: "Using cached index" }],
        },
      ],
      compactions: [{ taskId: 9, reason: "threshold", blocking: true }],
      agent: {
        model: { provider: "openai", modelId: "gpt-test" },
        thinkingLevel: "high",
        tools: ["search"],
      },
      usage: { models: { "openai/gpt-test": { input: 10, output: 5, totalTokens: 15 } } },
    });
  });

  it("explains a run or compaction that ended without a result", () => {
    let state = show(
      initialSessionState,
      viewOf([], {
        "pi.live": {
          runFailure: { taskId: 9, inputs: [3], reason: "model_error", detail: "401 Unauthorized" },
          compactionFailure: { taskId: 10, trigger: "manual", error: "summary failed" },
        },
      }),
    );
    expect(state.snapshots[1]?.failure).toEqual({
      taskId: 9,
      kind: "Run",
      message: "The model request failed: 401 Unauthorized",
    });

    state = show(
      state,
      viewOf([], {
        "pi.live": {
          compactionFailure: { taskId: 10, trigger: "manual", error: "summary failed" },
        },
      }),
    );
    expect(state.snapshots[1]?.failure).toEqual({
      taskId: 10,
      kind: "Compaction",
      message: "summary failed",
    });

    state = show(state, viewOf([], { "pi.live": { run: { taskId: 11, inputs: [12], turns: 0 } } }));
    expect(state.snapshots[1]?.failure).toBeUndefined();
  });

  it("lists queued inputs from the inbox document, without passive writes", () => {
    const state = show(
      initialSessionState,
      viewOf([], {
        "pi.inbox": {
          items: [
            { id: 5, mode: "followUp", content: "Next question" },
            {
              id: 6,
              mode: "steer",
              content: [{ type: "text", text: "Faster" }, { type: "image" }],
            },
            { id: 7, mode: "write", content: "context only" },
          ],
        },
      }),
    );
    expect(state.snapshots[1]?.queued).toEqual([
      { submissionId: 5, mode: "followUp", text: "Next question" },
      { submissionId: 6, mode: "steer", text: "Faster\n[Image]" },
    ]);
  });

  it("offers earlier entries and missing ranges the client has not loaded", () => {
    const client = transcript();
    let state = show(
      initialSessionState,
      viewOf([user(11, "Eleven"), user(12, "Twelve")], {}, 10),
      client,
    );
    expect(state.snapshots[1]).toMatchObject({ earlier: true, gaps: [] });

    // A reconnect whose window starts past what the client holds leaves a gap between them.
    state = show(state, viewOf([user(20, "Twenty")], {}, 15), client);
    expect(state.snapshots[1]?.entries.map(({ id }) => id)).toEqual([11, 12, 20]);
    expect(state.snapshots[1]?.gaps).toEqual([{ kind: "gap", after: 12, upTo: 20 }]);
  });

  it("keeps typing presence when the view changes", () => {
    let state = sessionReducer(initialSessionState, {
      type: "presence",
      conversationId: 1,
      usernames: ["Bob"],
    });
    state = show(state, viewOf([user(2, "Hi")]));
    expect(state.snapshots[1]?.typing).toEqual(["Bob"]);
  });

  it("tracks typing presence per conversation", () => {
    let state = sessionReducer(initialSessionState, {
      type: "presence",
      conversationId: 2,
      usernames: ["Anne", "John"],
    });
    expect(state.snapshots[2]?.typing).toEqual(["Anne", "John"]);

    state = sessionReducer(state, {
      type: "presence",
      conversationId: 2,
      usernames: [],
    });
    expect(state.snapshots[2]?.typing).toEqual([]);
  });

  it("tracks the session activity graph from Activity.watch", () => {
    const activity = {
      tasks: {
        "4": {
          id: 4,
          kind: "pi.generation",
          conversationId: 1,
          background: false,
          abortRequested: false,
          state: { status: "running", phase: "stream" },
          conversations: [],
        },
      },
    } as unknown as TaskGraph;

    const state = sessionReducer(initialSessionState, { type: "activity", activity });
    expect(state.activity?.tasks["4"]).toMatchObject({
      kind: "pi.generation",
      state: { status: "running", phase: "stream" },
    });
  });

  it("keeps conversation owners in the conversation list", () => {
    const state = sessionReducer(initialSessionState, {
      type: "conversations",
      conversations: [
        conversation(1),
        conversation(7, { owner: { conversationId: 1, taskId: 2 } }),
      ],
    });
    expect(state.conversations).toEqual([
      { id: 1 },
      { id: 7, owner: { conversationId: 1, taskId: 2 } },
    ]);
  });

  it("adds a committed subagent conversation without replacing the conversation list", () => {
    const initial = sessionReducer(initialSessionState, {
      type: "conversations",
      conversations: [conversation(1)],
    });
    const state = sessionReducer(initial, {
      type: "conversation",
      conversation: conversation(7, { owner: { conversationId: 1, taskId: 2 } }),
    });

    expect(state.conversations).toEqual([
      { id: 1 },
      { id: 7, owner: { conversationId: 1, taskId: 2 } },
    ]);
  });

  it("turns connection changes and failures into renderable state", () => {
    let state = sessionReducer(initialSessionState, { type: "connection", status: "connected" });
    expect(state.status).toBe("connected");

    state = sessionReducer(state, { type: "error", message: "The session is not connected" });
    expect(state.error).toBe("The session is not connected");

    state = sessionReducer(state, { type: "clear-error" });
    expect(state.error).toBeUndefined();

    state = sessionReducer(state, { type: "connection", status: "failed" });
    expect(state.status).toBe("failed");
  });
});
