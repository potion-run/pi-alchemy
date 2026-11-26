import type {
  BlockedReason,
  ConversationRecord,
  TaskGraph,
  TaskGraphNode,
  ToolDiagnostic,
} from "@earendil-works/pi-durable";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import type { Document, Html, HtmlBuilder } from "foldkit/html";
import { MAX_PROMPT_CHARACTERS } from "../../../limits.ts";
import type {
  ConversationSnapshot,
  TranscriptEntry,
  TranscriptToolCall,
  ToolProgress,
} from "../../domain/conversation.ts";
import type { TranscriptGap } from "../../domain/transcript.ts";
import { Message } from "./message.ts";
import type { Model } from "./model.ts";

const conversationLabel = ({ id, parent, owner }: ConversationRecord): string => {
  if (id === ROOT_CONVERSATION_ID) return `Main conversation (id: ${id})`;
  if (owner !== undefined) return `Subagent (id: ${id}, owner: ${owner.conversationId})`;
  if (parent !== undefined) return `Fork (id: ${id}, from: ${parent.at})`;
  return `Conversation (id: ${id})`;
};

const statusLabel = {
  connecting: "Connecting",
  connected: "Connected",
  failed: "Connection failed",
} as const;

const typingLabel = (usernames: readonly string[]): string => {
  if (usernames.length === 1) return `${usernames[0]} is typing…`;
  if (usernames.length === 2) return `${usernames[0]}, ${usernames[1]} are typing…`;
  return usernames.length > 2 ? "Many are typing…" : "";
};

const roleLabel: Record<TranscriptEntry["role"], string> = {
  user: "User",
  assistant: "Assistant",
  system: "System",
  tool: "Tool",
  scheduled: "Scheduled",
  compaction: "Context summary",
  reset: "Context reset",
  event: "Event",
};

const toolStatusLabel: Record<ToolDisplayStatus, string> = {
  waiting: "Waiting",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  missing: "No result",
};

type ToolDisplayStatus = "waiting" | "running" | "completed" | "failed" | "missing";

const messageText = (text: string, h: HtmlBuilder<Message>): ReadonlyArray<Html> =>
  text.split(/\n{2,}/).map((paragraph) => h.p([], [paragraph]));

const formatMessageTime = (timestamp: Date): string => {
  const now = new Date();
  const isToday =
    timestamp.getDate() === now.getDate() &&
    timestamp.getMonth() === now.getMonth() &&
    timestamp.getFullYear() === now.getFullYear();

  return timestamp.toLocaleString(undefined, {
    ...(isToday ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
};

const formatAbsoluteTime = (timestamp: Date): string =>
  timestamp.toLocaleString(undefined, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });

const capitalize = (value: string): string =>
  value.length === 0 ? value : value[0].toUpperCase() + value.slice(1);

const messageTime = (timestamp: number, h: HtmlBuilder<Message>): Html => {
  const date = new Date(timestamp);

  return h.time(
    [h.Attribute("datetime", date.toISOString()), h.Title(formatAbsoluteTime(date))],
    [formatMessageTime(date)],
  );
};

const diagnostics = (values: readonly ToolDiagnostic[], h: HtmlBuilder<Message>): Html =>
  h.ul(
    [h.Class("diagnostics")],
    values.map((diagnostic, index) =>
      h.keyed("li")(
        `${diagnostic.code ?? "diagnostic"}-${index}`,
        [],
        [h.strong([], [capitalize(diagnostic.severity)]), `: ${diagnostic.message}`],
      ),
    ),
  );

const forkAction = (entryId: number, h: HtmlBuilder<Message>): Html =>
  h.button(
    [
      h.Class("text-button transcript-fork"),
      h.Type("button"),
      h.AriaLabel("Fork from this entry"),
      h.OnClick(Message.RequestedForkConversation({ entryId })),
    ],
    ["Fork"],
  );

const entryTitle = (
  entryId: number,
  label: string,
  timestamp: number | undefined,
  h: HtmlBuilder<Message>,
  detail?: string,
): Html =>
  h.div(
    [h.Class("transcript-message-title"), h.Title(`Entry (id: ${entryId})`)],
    [
      h.strong([], [label]),
      ...(detail === undefined ? [] : [h.span([], [detail])]),
      ...(timestamp === undefined ? [] : [messageTime(timestamp, h)]),
    ],
  );

const transcriptMessage = (entry: TranscriptEntry, h: HtmlBuilder<Message>): Html =>
  h.keyed("li")(
    String(entry.id),
    [],
    [
      h.article(
        [h.Class(`transcript-message transcript-message--${entry.role}`)],
        [
          h.header(
            [],
            [
              entryTitle(entry.id, roleLabel[entry.role], entry.timestamp, h),
              ...(entry.canFork ? [forkAction(entry.id, h)] : []),
            ],
          ),
          ...messageText(entry.text, h),
          ...(entry.diagnostics === undefined ? [] : [diagnostics(entry.diagnostics, h)]),
        ],
      ),
    ],
  );

const toolExecution = (
  call: TranscriptToolCall,
  progress: ToolProgress | undefined,
  result: TranscriptEntry | undefined,
  runActive: boolean,
  h: HtmlBuilder<Message>,
  showArguments = true,
): Html => {
  const committed = result?.toolResult;
  const status: ToolDisplayStatus =
    committed !== undefined
      ? committed.isError
        ? "failed"
        : "completed"
      : progress?.status === "running"
        ? "running"
        : progress?.status === "done"
          ? "completed"
          : runActive
            ? "waiting"
            : "missing";
  const output = result?.text ?? progress?.output;
  const details = committed?.details ?? progress?.details;
  const diagnosticsValue = result?.diagnostics ?? progress?.diagnostics;
  const timestamp = result?.timestamp;

  return h.article(
    [
      h.Class(`tool-execution tool-execution--${status}`),
      h.AriaBusy(status === "waiting" || status === "running"),
    ],
    [
      h.header(
        [],
        [
          h.strong([], [call.name]),
          h.span([h.Class("tool-status")], [toolStatusLabel[status]]),
          ...(timestamp === undefined ? [] : [messageTime(timestamp, h)]),
        ],
      ),
      ...(showArguments
        ? [
            h.details(
              [],
              [h.summary([], ["Arguments"]), h.pre([], [JSON.stringify(call.args, null, 2)])],
            ),
          ]
        : []),
      ...(output === undefined || output.length === 0 ? [] : messageText(output, h)),
      ...(details === undefined
        ? []
        : [
            h.details(
              [],
              [h.summary([], ["Details"]), h.pre([], [JSON.stringify(details, null, 2)])],
            ),
          ]),
      ...(committed?.nestedCalls === undefined
        ? []
        : [
            h.details(
              [],
              [
                h.summary([], ["Nested tool calls"]),
                h.pre([], [JSON.stringify(committed.nestedCalls, null, 2)]),
              ],
            ),
          ]),
      ...(diagnosticsValue === undefined || diagnosticsValue.length === 0
        ? []
        : [diagnostics(diagnosticsValue, h)]),
    ],
  );
};

const correlateToolResults = (
  entries: readonly TranscriptEntry[],
): {
  readonly resultsByRequest: ReadonlyMap<number, ReadonlyMap<string, TranscriptEntry>>;
  readonly groupedResultIds: ReadonlySet<number>;
} => {
  const pending = new Map<string, number[]>();
  const resultsByRequest = new Map<number, Map<string, TranscriptEntry>>();
  const groupedResultIds = new Set<number>();

  for (const entry of entries) {
    for (const call of entry.toolCalls ?? []) {
      const requests = pending.get(call.callId) ?? [];

      requests.push(entry.id);
      pending.set(call.callId, requests);
    }

    if (entry.toolResult === undefined) continue;

    const requests = pending.get(entry.toolResult.callId);
    const requestId = requests?.shift();

    if (requestId === undefined) continue;

    const results = resultsByRequest.get(requestId) ?? new Map<string, TranscriptEntry>();

    results.set(entry.toolResult.callId, entry);
    resultsByRequest.set(requestId, results);
    groupedResultIds.add(entry.id);

    if (requests?.length === 0) pending.delete(entry.toolResult.callId);
  }

  return { resultsByRequest, groupedResultIds };
};

const transcriptList = (snapshot: ConversationSnapshot, h: HtmlBuilder<Message>): Html => {
  const { resultsByRequest, groupedResultIds } = correlateToolResults(snapshot.entries);
  const progress = new Map(snapshot.tools.map((tool) => [tool.callId, tool]));
  const gapsAfter = new Map<number, TranscriptGap>(snapshot.gaps.map((gap) => [gap.after, gap]));
  const runActive = snapshot.live !== null;

  const row = (entry: TranscriptEntry): Html => {
    if (groupedResultIds.has(entry.id)) return h.empty;

    if (entry.toolCalls !== undefined && entry.toolCalls.length > 0) {
      const results = resultsByRequest.get(entry.id);

      return h.keyed("li")(
        String(entry.id),
        [h.Class("transcript-turn")],
        [
          entry.text.length > 0
            ? transcriptMessage(entry, h)
            : h.article(
                [
                  h.Class(
                    "transcript-message transcript-message--assistant transcript-message--tool-request",
                  ),
                ],
                [
                  h.header(
                    [],
                    [
                      entryTitle(entry.id, "Assistant", entry.timestamp, h, "Tool request"),
                      forkAction(entry.id, h),
                    ],
                  ),
                ],
              ),
          h.ol(
            [h.Class("tool-executions"), h.AriaLabel("Tool calls")],
            entry.toolCalls.map((call) =>
              h.keyed("li")(
                call.callId,
                [],
                [
                  toolExecution(
                    call,
                    progress.get(call.callId),
                    results?.get(call.callId),
                    runActive,
                    h,
                  ),
                ],
              ),
            ),
          ),
        ],
      );
    }

    if (entry.toolResult !== undefined) {
      return h.keyed("li")(
        String(entry.id),
        [],
        [
          toolExecution(
            { callId: entry.toolResult.callId, name: entry.toolResult.name, args: {} },
            undefined,
            entry,
            false,
            h,
            false,
          ),
        ],
      );
    }

    return transcriptMessage(entry, h);
  };

  return h.ol(
    [h.Class("transcript-list")],
    snapshot.entries.flatMap((entry) => {
      const gap = gapsAfter.get(entry.id);
      const transcriptRow = row(entry);

      return gap === undefined
        ? [transcriptRow]
        : [
            transcriptRow,
            h.keyed("li")(
              `gap-${gap.after}`,
              [],
              [
                h.button(
                  [
                    h.Class("text-button transcript-load"),
                    h.Type("button"),
                    h.OnClick(
                      Message.RequestedGap({
                        after: gap.after as number,
                        upTo: gap.upTo as number,
                      }),
                    ),
                  ],
                  ["Load missing messages"],
                ),
              ],
            ),
          ];
    }),
  );
};

const liveMessage = (snapshot: ConversationSnapshot, h: HtmlBuilder<Message>): Html =>
  snapshot.live === null
    ? h.empty
    : h.article(
        [
          h.Class("transcript-message transcript-message--assistant transcript-message--live"),
          h.AriaBusy(snapshot.live.active),
        ],
        [
          h.header(
            [],
            [
              h.div([h.Class("transcript-message-title")], [h.strong([], ["Assistant"])]),
              h.button(
                [
                  h.Class("text-button transcript-fork transcript-fork--placeholder"),
                  h.Type("button"),
                  h.AriaHidden(true),
                  h.Tabindex(-1),
                  h.Disabled(true),
                ],
                ["Fork"],
              ),
            ],
          ),
          ...(snapshot.live.text.length === 0
            ? [h.p([h.Class("responding")], ["Responding…"])]
            : messageText(snapshot.live.text, h)),
          ...(snapshot.live.retry === undefined
            ? []
            : [h.p([h.Role("status")], [`Retrying: ${snapshot.live.retry.error}`])]),
        ],
      );

const conversationDetails = (snapshot: ConversationSnapshot, h: HtmlBuilder<Message>): Html => {
  const agent = snapshot.agent;
  const totals = usageTotals(snapshot.usage);
  const model =
    agent?.model === undefined
      ? "Provider default"
      : `${agent.model.provider}/${agent.model.modelId}`;
  const tools =
    agent?.tools === undefined
      ? "Host default"
      : Array.isArray(agent.tools)
        ? agent.tools.length === 0
          ? "None"
          : agent.tools.join(", ")
        : `Host default except ${agent.tools.remove.join(", ")}`;

  return h.section(
    [h.Class("runtime-information"), h.AriaLabel("Runtime information")],
    [
      h.dl(
        [],
        [
          h.div(
            [h.Class("runtime-primary")],
            [
              runtimeDatum("Model", model, h),
              runtimeDatum("Thinking", agent?.thinkingLevel ?? "off", h),
              runtimeDatum("Tokens", totals.tokens.toLocaleString(), h),
              runtimeDatum("Cost", formatCost(totals.cost), h),
            ],
          ),
          h.div([h.Class("runtime-tools")], [h.dt([], ["Tools:"]), h.dd([], [tools])]),
        ],
      ),
    ],
  );
};

const runtimeDatum = (label: string, value: string, h: HtmlBuilder<Message>): Html =>
  h.div([], [h.dt([], [`${label}:`]), h.dd([], [value])]);

const costFormatter = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

const formatCost = (cost: number): string => costFormatter.format(cost);

const usageTotals = (usage: ConversationSnapshot["usage"]): { tokens: number; cost: number } => {
  let tokens = 0;
  let cost = 0;

  for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) {
    for (const value of Object.values(bucket)) {
      tokens += value.totalTokens;
      cost += value.cost.total;
    }
  }

  return { tokens, cost };
};

const compactionStatusText = (compactions: ConversationSnapshot["compactions"]): string =>
  compactions.some(({ blocking }) => blocking)
    ? "Compacting context before responding…"
    : "Compacting context in the background…";

const blockedReasons: Record<BlockedReason, string> = {
  missing_task: "Blocked · no installed task definition",
  task_too_old: "Blocked · task definition too old",
  migration_failed: "Blocked · task migration failed",
};

const taskStatus = (node: TaskGraphNode): string => {
  const state = node.state;

  switch (state.status) {
    case "pending":
      return `Pending · ${state.phase}`;
    case "running":
      return `Running · ${state.phase}`;
    case "sleeping":
      return state.until === undefined
        ? `Sleeping · ${state.phase}`
        : `Sleeping until ${new Date(state.until).toLocaleString()} · ${state.phase}`;
    case "waiting":
      return `Waiting for ${state.on.map((id) => `#${id}`).join(", ")} · ${state.policy === "failFast" ? "fail fast" : "all settled"}`;
    case "completing":
      return `Finishing · ${state.outcome}`;
  }
};

const activityPanel = (model: Model, h: HtmlBuilder<Message>): Html => {
  const graph = model.activity;
  const nodes = Object.values(graph?.tasks ?? {}).sort((left, right) => left.id - right.id);
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<number, TaskGraphNode[]>();
  const roots: TaskGraphNode[] = [];

  for (const node of nodes) {
    const directOwner = node.owner === undefined ? undefined : nodesById.get(node.owner);
    const conversationOwner =
      directOwner === undefined
        ? nodes.find((candidate) => candidate.conversations.includes(node.conversationId))
        : undefined;
    const parent = directOwner ?? conversationOwner;

    if (parent === undefined || parent.id === node.id) {
      roots.push(node);
      continue;
    }

    const siblings = children.get(parent.id) ?? [];

    siblings.push(node);
    children.set(parent.id, siblings);
  }

  const conversationLink = (conversationId: number, label: string): Html =>
    h.a(
      [
        h.Href(`?conversation=${conversationId}`),
        ...(conversationId === model.activeConversationId ? [h.AriaCurrent("page")] : []),
        h.OnClick(Message.SelectedConversation({ conversationId }), {
          defaultAction: "Prevent",
        }),
      ],
      [label],
    );

  const task = (node: TaskGraphNode): Html => {
    const owned = children.get(node.id) ?? [];

    return h.keyed("li")(
      String(node.id),
      [],
      [
        h.article(
          [h.Class("activity-task")],
          [
            h.header([], [h.strong([], [node.kind]), h.span([], [`#${node.id}`])]),
            h.p([h.Class("activity-task-status")], [taskStatus(node)]),
            ...(node.blocked === undefined
              ? []
              : [h.p([h.Class("activity-task-blocked")], [blockedReasons[node.blocked]])]),
            h.p(
              [h.Class("activity-task-conversation")],
              [
                conversationLink(node.conversationId, `Conversation #${node.conversationId}`),
                ...(node.owner === undefined ? [] : [` · Owner task #${node.owner}`]),
              ],
            ),
            ...(node.background || node.abortRequested
              ? [
                  h.ul(
                    [h.Class("activity-task-flags"), h.AriaLabel("Task flags")],
                    [
                      ...(node.background ? [h.li([], ["Background"])] : []),
                      ...(node.abortRequested ? [h.li([], ["Aborting"])] : []),
                    ],
                  ),
                ]
              : []),
            ...(node.conversations.length === 0
              ? []
              : [
                  h.p(
                    [h.Class("activity-task-owned")],
                    [
                      "Owns ",
                      ...node.conversations.flatMap((conversationId, index) => [
                        ...(index === 0 ? [] : [", "]),
                        conversationLink(conversationId, `conversation #${conversationId}`),
                      ]),
                    ],
                  ),
                ]),
          ],
        ),
        ...(owned.length === 0
          ? []
          : [
              h.ol(
                [
                  h.Class("activity-tree activity-tree--nested"),
                  h.AriaLabel(`Children of task ${node.id}`),
                ],
                owned.map(task),
              ),
            ]),
      ],
    );
  };

  return h.aside(
    [h.Class("activity-panel"), h.Id("activity-panel"), h.AriaLabelledBy("activity-heading")],
    [
      h.header(
        [h.Class("activity-header")],
        [
          h.div(
            [],
            [
              h.h2([h.Id("activity-heading")], ["Activity"]),
              h.p([], [`${nodes.length} active task${nodes.length === 1 ? "" : "s"}`]),
            ],
          ),
          h.button([h.Type("button"), h.OnClick(Message.ToggledActivity())], ["Close"]),
        ],
      ),
      h.div(
        [h.Class("activity-content")],
        [
          graph === undefined
            ? h.p([h.Class("activity-empty")], ["Loading activity…"])
            : roots.length === 0
              ? h.p([h.Class("activity-empty")], ["No active tasks"])
              : h.ol([h.Class("activity-tree"), h.AriaLabel("Active task graph")], roots.map(task)),
        ],
      ),
    ],
  );
};

const queue = (snapshot: ConversationSnapshot, h: HtmlBuilder<Message>): Html =>
  snapshot.queued.length === 0
    ? h.empty
    : h.ol(
        [h.Class("transcript-list queued-inputs"), h.AriaLabel("Queued messages")],
        snapshot.queued.map((input) =>
          h.keyed("li")(
            String(input.submissionId),
            [],
            [
              h.article(
                [h.Class("transcript-message transcript-message--user transcript-message--queued")],
                [
                  h.header(
                    [],
                    [
                      h.div(
                        [h.Class("transcript-message-title")],
                        [h.strong([], ["User"]), h.span([], ["Queued"])],
                      ),
                    ],
                  ),
                  ...messageText(input.text, h),
                ],
              ),
            ],
          ),
        ),
      );

export const view = (model: Model, h: HtmlBuilder<Message>): Document => {
  const snapshot = model.snapshot;
  const activeSummary = model.conversations.find(({ id }) => id === model.activeConversationId);
  const activityCount = Object.keys(model.activity?.tasks ?? {}).length;
  const isConnected = model.status === "connected";
  const canSubmit =
    isConnected &&
    model.activeConversationId !== undefined &&
    !model.submitting &&
    model.draft.trim().length > 0;

  return {
    title: "pi-durable",
    body: h.div(
      [
        h.Class(
          `session-workspace${model.activityOpen ? " session-workspace--activity-open" : ""}`,
        ),
      ],
      [
        h.aside(
          [h.Class("session-sidebar")],
          [
            h.header(
              [h.Class("session-header")],
              [
                h.a([h.Class("product-link"), h.Href("/")], ["pi-durable"]),
                h.h1([], ["Session"]),
                h.p([h.Class("participant-name")], ["Joining as ", h.strong([], [model.username])]),
                h.p([h.Class("connection-status"), h.Role("status")], [statusLabel[model.status]]),
              ],
            ),
            ...(model.error === undefined
              ? []
              : [h.p([h.Class("session-error"), h.Role("alert")], [model.error])]),
            h.nav(
              [h.Class("conversation-navigation"), h.AriaLabelledBy("conversations-heading")],
              [
                h.div(
                  [h.Class("conversation-navigation-header")],
                  [
                    h.h2([h.Id("conversations-heading")], ["Conversations"]),
                    h.button(
                      [
                        h.Type("button"),
                        h.Disabled(!isConnected || model.creating),
                        h.OnClick(Message.RequestedCreateConversation()),
                      ],
                      ["New conversation"],
                    ),
                  ],
                ),
                h.div(
                  [h.Class("conversation-list"), h.Tabindex(0)],
                  [
                    model.conversations.length === 0
                      ? h.p([h.Class("conversation-list-empty")], ["No conversations yet."])
                      : h.ul(
                          [],
                          model.conversations.map((conversation) =>
                            h.keyed("li")(
                              String(conversation.id),
                              [],
                              [
                                h.a(
                                  [
                                    h.Href(`?conversation=${conversation.id}`),
                                    ...(conversation.id === model.activeConversationId
                                      ? [h.AriaCurrent("page")]
                                      : []),
                                    h.OnClick(
                                      Message.SelectedConversation({
                                        conversationId: conversation.id,
                                      }),
                                      { defaultAction: "Prevent" },
                                    ),
                                  ],
                                  [conversationLabel(conversation)],
                                ),
                              ],
                            ),
                          ),
                        ),
                  ],
                ),
              ],
            ),
          ],
        ),
        h.main(
          [h.Class("conversation-view")],
          [
            h.header(
              [h.Class("conversation-header")],
              [
                h.div(
                  [h.Class("conversation-titlebar")],
                  [
                    h.h2(
                      [h.Id("transcript-heading"), h.Tabindex(-1)],
                      [
                        activeSummary === undefined
                          ? "Conversation"
                          : conversationLabel(activeSummary),
                      ],
                    ),
                    h.button(
                      [
                        h.Class("activity-toggle"),
                        h.Type("button"),
                        h.AriaControls("activity-panel"),
                        h.AriaExpanded(model.activityOpen),
                        h.OnClick(Message.ToggledActivity()),
                      ],
                      ["Activity ", h.span([h.AriaHidden(true)], [String(activityCount)])],
                    ),
                  ],
                ),
                ...(snapshot === undefined ? [] : [conversationDetails(snapshot, h)]),
              ],
            ),
            h.section(
              [
                h.Class("transcript"),
                h.AriaLabelledBy("transcript-heading"),
                h.Role("log"),
                h.Tabindex(0),
              ],
              [
                ...(snapshot === undefined
                  ? [h.p([h.Class("transcript-empty")], ["Loading conversation…"])]
                  : snapshot.entries.length === 0 && snapshot.live === null
                    ? [
                        h.p(
                          [h.Class("transcript-empty")],
                          [
                            "Send a message to begin. You can fork the conversation from any user or assistant message.",
                          ],
                        ),
                      ]
                    : [
                        ...(snapshot.earlier
                          ? [
                              h.button(
                                [
                                  h.Class("text-button transcript-load"),
                                  h.Type("button"),
                                  h.OnClick(Message.RequestedEarlier()),
                                ],
                                ["Load earlier messages"],
                              ),
                            ]
                          : []),
                        transcriptList(snapshot, h),
                      ]),
                ...(snapshot === undefined ? [] : [liveMessage(snapshot, h)]),
                ...(snapshot === undefined || snapshot.compactions.length === 0
                  ? []
                  : [
                      h.p(
                        [h.Class("compaction-status"), h.Role("status")],
                        [compactionStatusText(snapshot.compactions)],
                      ),
                    ]),
                ...(snapshot?.failure === undefined
                  ? []
                  : [
                      h.p(
                        [h.Class("transcript-error"), h.Role("alert")],
                        [`${snapshot.failure.kind} failed: ${snapshot.failure.message}`],
                      ),
                    ]),
                ...(snapshot === undefined ? [] : [queue(snapshot, h)]),
              ],
            ),
            h.form(
              [h.Class("prompt-bar"), h.OnSubmit(Message.SubmittedDraft())],
              [
                h.label([h.Class("visually-hidden"), h.Attribute("for", "prompt")], ["Message"]),
                h.textarea([
                  h.Id("prompt"),
                  h.Name("prompt"),
                  h.Rows(3),
                  h.Maxlength(MAX_PROMPT_CHARACTERS),
                  h.Value(model.draft),
                  h.Placeholder("Send a message…"),
                  h.OnInput((value) => Message.UpdatedDraft({ value })),
                  h.OnKeyDownPreventDefault((key, modifiers) =>
                    key === "Enter" && (modifiers.metaKey || modifiers.ctrlKey)
                      ? Option.some(Message.SubmittedDraft())
                      : Option.none(),
                  ),
                  h.AriaKeyshortcuts("Meta+Enter Control+Enter"),
                  h.Disabled(!isConnected || model.activeConversationId === undefined),
                ]),
                h.button(
                  [h.Type("submit"), h.Disabled(!canSubmit)],
                  [model.submitting ? "Sending…" : "Send"],
                ),
                h.p(
                  [h.Class("typing-indicator"), h.AriaLive("polite")],
                  [typingLabel(model.typing)],
                ),
              ],
            ),
          ],
        ),
        activityPanel(model, h),
      ],
    ),
  };
};
