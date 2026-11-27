import type { Document, Html, HtmlBuilder } from "foldkit/html";
import { MODEL_CHOICES, modelChoiceOf, THINKING_LEVELS } from "../../../models.ts";
import type { WorkspaceEntry } from "../../../workspace-wire.ts";
import {
  type ConversationSnapshot,
  terminalOf,
  type TranscriptEntry,
  type TranscriptToolCall,
} from "../../domain/conversation.ts";
import {
  fileSummary,
  workspaceEmptyText,
  workspaceEntryLabel,
  workspaceRows,
} from "../../domain/workspace.ts";
import { Message } from "./message.ts";
import type { ConnectionStatus, Model, Sidebar } from "./model.ts";

const roleLabel: Record<TranscriptEntry["role"], string> = {
  user: "You",
  assistant: "Agent",
  system: "System",
  tool: "Tool",
  compaction: "Context summary",
  reset: "Context reset",
  event: "Event",
};

const statusLabel: Record<ConnectionStatus, string> = {
  connecting: "Connecting",
  connected: "Connected",
  failed: "Disconnected",
};

const sidebarLabel: Record<Sidebar, string> = {
  files: "Files",
  terminal: "Terminal",
};

const messageText = (text: string, h: HtmlBuilder<Message>): Html =>
  text.length === 0
    ? h.p([h.Class("message-text message-text--empty")], ["(no text)"])
    : h.p([h.Class("message-text")], [text]);

const toolCall = (call: TranscriptToolCall, h: HtmlBuilder<Message>): Html =>
  h.details(
    [h.Class("tool-call")],
    [
      h.summary([], [h.code([], [call.name])]),
      h.pre([h.Class("tool-args")], [JSON.stringify(call.args, null, 2)]),
    ],
  );

const entryRow = (entry: TranscriptEntry, h: HtmlBuilder<Message>): Html => {
  if (entry.toolResult !== undefined) {
    return h.keyed("li")(
      String(entry.id),
      [h.Class("entry entry--tool")],
      [
        h.details(
          [h.Class("tool-result")],
          [
            h.summary(
              [],
              [
                h.strong([], [entry.toolResult.name]),
                h.span(
                  [
                    h.Class(
                      entry.toolResult.isError ? "tool-status tool-status--failed" : "tool-status",
                    ),
                  ],
                  [entry.toolResult.isError ? "failed" : "result"],
                ),
              ],
            ),
            h.pre([h.Class("tool-output")], [entry.text]),
          ],
        ),
      ],
    );
  }

  if (entry.toolCalls !== undefined && entry.toolCalls.length > 0) {
    return h.keyed("li")(
      String(entry.id),
      [h.Class("entry entry--assistant entry--tool-request")],
      [
        h.header(
          [h.Class("entry-header")],
          [
            h.strong([], [roleLabel[entry.role]]),
            h.span([h.Class("tool-status")], ["tool request"]),
          ],
        ),
        ...(entry.text.length === 0 ? [] : [messageText(entry.text, h)]),
        ...entry.toolCalls.map((call) => toolCall(call, h)),
      ],
    );
  }

  return h.keyed("li")(
    String(entry.id),
    [h.Class(`entry entry--${entry.role}`)],
    [
      h.header([h.Class("entry-header")], [h.strong([], [roleLabel[entry.role]])]),
      entry.role === "assistant" || entry.role === "user"
        ? messageText(entry.text, h)
        : h.p([h.Class("message-text")], [entry.text]),
    ],
  );
};

const liveMessage = (snapshot: ConversationSnapshot, h: HtmlBuilder<Message>): Html =>
  snapshot.live === null
    ? h.empty
    : h.article(
        [h.Class("entry entry--assistant entry--live"), h.AriaBusy(snapshot.live.active)],
        [
          h.header(
            [h.Class("entry-header")],
            [
              h.strong([], ["Agent"]),
              h.span([h.Class("pill")], [snapshot.live.active ? "working" : "thinking"]),
            ],
          ),
          ...(snapshot.live.text.length === 0
            ? [h.p([h.Class("message-text message-text--empty")], ["Responding…"])]
            : [messageText(snapshot.live.text, h)]),
          ...(snapshot.live.retry === undefined
            ? []
            : [h.p([h.Class("error")], [`Retrying: ${snapshot.live.retry.error}`])]),
        ],
      );

const failureBanner = (snapshot: ConversationSnapshot, h: HtmlBuilder<Message>): Html =>
  snapshot.failure === undefined
    ? h.empty
    : h.p(
        [h.Role("alert"), h.Class("error")],
        [`${snapshot.failure.kind} #${snapshot.failure.taskId}: ${snapshot.failure.message}`],
      );

const modelSelect = (model: Model, h: HtmlBuilder<Message>): Html => {
  const current = model.agentInfo?.model;

  return h.select(
    [
      h.Class("settings-select"),
      h.AriaLabel("Model"),
      h.Disabled(model.settingsStatus === "loading"),
      h.OnChange((value) => {
        const choice = modelChoiceOf(value);

        return Message.ChangedModel(
          choice === undefined
            ? { provider: current?.provider ?? "openai", modelId: value }
            : { provider: choice.provider, modelId: choice.modelId },
        );
      }),
    ],
    MODEL_CHOICES.map((choice) =>
      h.option(
        [h.Value(choice.modelId), h.Selected(choice.modelId === current?.modelId)],
        [choice.modelId],
      ),
    ),
  );
};

const thinkingSelect = (model: Model, h: HtmlBuilder<Message>): Html =>
  h.select(
    [
      h.Class("settings-select"),
      h.AriaLabel("Thinking level"),
      h.Disabled(model.settingsStatus === "loading"),
      h.OnChange((value) => Message.ChangedThinkingLevel({ level: value })),
    ],
    THINKING_LEVELS.map((level) =>
      h.option([h.Value(level), h.Selected(level === model.agentInfo?.thinkingLevel)], [level]),
    ),
  );

const settingsControls = (model: Model, h: HtmlBuilder<Message>): Html =>
  model.agentInfo === undefined
    ? model.settingsError === undefined
      ? h.empty
      : h.span([h.Role("alert"), h.Class("settings-error")], [model.settingsError])
    : h.div(
        [h.Class("settings")],
        [
          h.label(
            [h.Class("settings-field")],
            [h.span([h.Class("settings-label")], ["Model"]), modelSelect(model, h)],
          ),
          h.label(
            [h.Class("settings-field")],
            [h.span([h.Class("settings-label")], ["Thinking"]), thinkingSelect(model, h)],
          ),
          ...(model.settingsError === undefined
            ? []
            : [h.span([h.Role("alert"), h.Class("settings-error")], [model.settingsError])]),
        ],
      );

const tab = (model: Model, sidebar: Sidebar, h: HtmlBuilder<Message>): Html =>
  h.button(
    [
      h.Type("button"),
      h.Class(model.sidebar === sidebar ? "tab tab--active" : "tab"),
      h.AriaSelected(model.sidebar === sidebar),
      h.OnClick(Message.ChangedSidebar({ sidebar })),
    ],
    [sidebarLabel[sidebar]],
  );

const fileRow = (model: Model, entry: WorkspaceEntry, h: HtmlBuilder<Message>): Html => {
  const parts = entry.path.split("/");
  const name = parts[parts.length - 1] ?? entry.path;
  const depth = parts.length - 1;
  const selected = model.selectedPath === entry.path;
  const attributes = [
    h.Class(`file-row file-row--${entry.kind}${selected ? " file-row--selected" : ""}`),
    h.Style({ paddingLeft: `${0.55 + depth * 0.85}rem` }),
    h.Title(entry.path),
  ];

  if (entry.kind === "directory") {
    return h.div(
      [...attributes, h.AriaLabel(`${entry.path}, directory`)],
      [h.span([h.Class("file-name")], [name]), h.span([h.Class("file-kind")], ["dir"])],
    );
  }

  return h.button(
    [
      ...attributes,
      h.Type("button"),
      h.OnClick(Message.SelectedFile({ path: entry.path })),
      ...(selected ? [h.AriaCurrent("true")] : []),
    ],
    [
      h.span([h.Class("file-name")], [name]),
      h.span([h.Class("file-kind")], [workspaceEntryLabel(entry)]),
    ],
  );
};

const filePreview = (model: Model, h: HtmlBuilder<Message>): Html => {
  if (model.selectedPath === undefined) return h.empty;

  const body =
    model.fileStatus === "loading"
      ? h.p([h.Class("empty")], ["Loading…"])
      : model.fileStatus === "failed"
        ? h.p(
            [h.Role("alert"), h.Class("error")],
            [model.fileError ?? "The file could not be read."],
          )
        : model.file === undefined
          ? h.empty
          : model.file.kind === "text"
            ? h.pre([h.Class("file-preview")], [model.file.text])
            : h.p([h.Class("empty")], [fileSummary(model.file)]);

  return h.section(
    [h.Class("preview")],
    [
      h.header(
        [h.Class("preview-header")],
        [
          h.div(
            [h.Class("preview-title")],
            [
              h.span([h.Class("preview-path")], [model.selectedPath]),
              ...(model.file === undefined
                ? []
                : [h.span([h.Class("preview-meta")], [fileSummary(model.file)])]),
            ],
          ),
          h.button(
            [h.Type("button"), h.Class("text-button"), h.OnClick(Message.ClosedFile())],
            ["Close"],
          ),
        ],
      ),
      body,
    ],
  );
};

const filesPanel = (model: Model, h: HtmlBuilder<Message>): Html => {
  const rows = workspaceRows(model.workspace);

  return h.section(
    [h.Class("panel")],
    [
      h.header(
        [h.Class("panel-header")],
        [
          h.h2([], ["Workspace"]),
          h.div(
            [h.Class("panel-actions")],
            [
              h.button(
                [
                  h.Type("button"),
                  h.Class("text-button"),
                  h.Disabled(model.workspaceStatus === "loading"),
                  h.OnClick(Message.RequestedWorkspace()),
                ],
                [model.workspaceStatus === "loading" ? "Refreshing…" : "Refresh"],
              ),
              h.button(
                [
                  h.Type("button"),
                  h.Class("text-button"),
                  h.Disabled(model.workspaceStatus === "loading"),
                  h.OnClick(Message.RequestedReset()),
                ],
                ["Reset"],
              ),
            ],
          ),
        ],
      ),
      ...(model.workspaceStatus === "failed"
        ? [
            h.p(
              [h.Role("alert"), h.Class("error")],
              [model.workspaceError ?? "The workspace could not be read."],
            ),
          ]
        : []),
      rows.length === 0
        ? model.workspaceStatus === "failed"
          ? h.empty
          : h.p([h.Class("empty")], [workspaceEmptyText(model.workspaceStatus)])
        : h.div(
            [h.Class("file-list"), h.AriaLabel("Workspace files")],
            rows.map((row) => fileRow(model, row.entry, h)),
          ),
      ...(model.workspaceTruncated
        ? [h.p([h.Class("empty")], ["The listing was truncated."])]
        : []),
      filePreview(model, h),
    ],
  );
};

const terminalPanel = (
  snapshot: ConversationSnapshot | undefined,
  h: HtmlBuilder<Message>,
): Html => {
  const terminal = snapshot === undefined ? undefined : terminalOf(snapshot);

  return h.section(
    [h.Class("panel")],
    [
      h.header([h.Class("panel-header")], [h.h2([], ["Terminal"])]),
      ...(terminal === undefined
        ? [
            h.p(
              [h.Class("empty")],
              ["No command has run yet. Ask the agent to run a build or a test."],
            ),
          ]
        : [
            h.header(
              [h.Class("terminal-header")],
              [
                h.code([h.Class("terminal-command")], [terminal.command || "(command)"]),
                h.span(
                  [
                    h.Class(
                      terminal.status === "failed"
                        ? "tool-status tool-status--failed"
                        : "tool-status",
                    ),
                  ],
                  [terminal.status],
                ),
              ],
            ),
            h.pre(
              [h.Class("terminal-output")],
              [terminal.output.length === 0 ? "(no output yet)" : terminal.output],
            ),
          ]),
    ],
  );
};

export const view = (model: Model, h: HtmlBuilder<Message>): Document => ({
  title: "pi-durable · coding agent",
  body: h.div(
    [h.Class("app")],
    [
      h.header(
        [h.Class("app-header")],
        [
          h.div(
            [h.Class("brand")],
            [
              h.strong([], ["coding agent"]),
              h.span([h.Class("session-id")], [model.sessionId.slice(0, 8)]),
            ],
          ),
          h.nav(
            [h.Class("app-nav")],
            [
              settingsControls(model, h),
              h.span([h.Class(`status status--${model.status}`)], [statusLabel[model.status]]),
              h.a([h.Href("/"), h.Class("text-link")], ["New workspace"]),
            ],
          ),
        ],
      ),
      h.main(
        [h.Class("layout")],
        [
          h.section(
            [h.Class("conversation"), h.AriaLabel("Conversation")],
            [
              ...(model.snapshot === undefined
                ? [
                    h.p(
                      [h.Class("empty")],
                      [
                        model.status === "failed"
                          ? "The session is not connected."
                          : "Connecting to the conversation…",
                      ],
                    ),
                  ]
                : [
                    ...(model.snapshot.earlier
                      ? [
                          h.button(
                            [
                              h.Type("button"),
                              h.Class("text-button"),
                              h.OnClick(Message.RequestedEarlier()),
                            ],
                            ["Load earlier"],
                          ),
                        ]
                      : []),
                    model.snapshot.entries.length === 0
                      ? h.p(
                          [h.Class("empty")],
                          [
                            "Ask the agent to scaffold a project, run its tests, or explain the workspace.",
                          ],
                        )
                      : h.ol(
                          [h.Class("entries")],
                          model.snapshot.entries.map((entry) => entryRow(entry, h)),
                        ),
                    liveMessage(model.snapshot, h),
                    failureBanner(model.snapshot, h),
                  ]),
              model.error === undefined
                ? h.empty
                : h.p([h.Role("alert"), h.Class("error")], [model.error]),
              h.form(
                [h.Class("composer"), h.OnSubmit(Message.SubmittedDraft())],
                [
                  h.input([
                    h.Class("composer-input"),
                    h.Value(model.draft),
                    h.Placeholder("Ask the agent to build something…"),
                    h.AriaLabel("Prompt"),
                    h.Autocomplete("off"),
                    h.OnInput((value) => Message.UpdatedDraft({ value })),
                  ]),
                  h.button(
                    [
                      h.Type("submit"),
                      h.Class("button"),
                      h.Disabled(model.status === "failed" || model.submitting),
                    ],
                    [model.submitting ? "Sending…" : "Send"],
                  ),
                ],
              ),
            ],
          ),
          h.aside(
            [h.Class("sidebar"), h.AriaLabel("Workspace")],
            [
              h.nav([h.Class("tabs")], [tab(model, "files", h), tab(model, "terminal", h)]),
              model.sidebar === "files" ? filesPanel(model, h) : terminalPanel(model.snapshot, h),
            ],
          ),
        ],
      ),
    ],
  ),
});
