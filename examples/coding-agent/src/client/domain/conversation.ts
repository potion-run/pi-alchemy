import type { AssistantMessage, Message, NestedToolCalls } from "@earendil-works/pi-ai";
import type {
  AgentState,
  EntryRecord,
  LiveState,
  ToolDiagnostic,
  TranscriptView,
  UsageState,
} from "@earendil-works/pi-durable";
import { CompactionEntry, ResetEntry, ToolResultEntry } from "@earendil-works/pi-durable";

export type ConnectionStatus = "connecting" | "connected" | "failed";

export interface TranscriptToolCall {
  readonly callId: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface TranscriptToolResult {
  readonly callId: string;
  readonly name: string;
  readonly isError: boolean;
}

export interface TranscriptEntry {
  readonly id: number;
  readonly conversationId: number;
  readonly kind: string;
  readonly role: "user" | "assistant" | "system" | "tool" | "compaction" | "reset" | "event";
  readonly text: string;
  readonly timestamp?: number;
  readonly diagnostics?: readonly ToolDiagnostic[];
  readonly toolCalls?: readonly TranscriptToolCall[];
  readonly toolResult?: TranscriptToolResult;
}

/** The running turn's streamed answer, if it has started one. */
export interface LiveConversation {
  readonly active: boolean;
  readonly text: string;
  readonly retry?: { readonly at: number; readonly error: string };
}

export interface ToolProgress {
  readonly callId: string;
  readonly name: string;
  readonly status: "pending" | "running" | "sleeping" | "waiting" | "done";
  readonly output?: string;
  readonly details?: unknown;
  readonly diagnostics?: readonly ToolDiagnostic[];
}

/** What the client renders of the one conversation a session owns. */
export interface ConversationSnapshot {
  readonly id: number;
  readonly entries: readonly TranscriptEntry[];
  /** The transcript continues before the oldest entry the page has loaded. */
  readonly earlier: boolean;
  /** Ranges between loaded entries that are still missing, as after a reconnect. */
  readonly gaps: number;
  readonly live: LiveConversation | null;
  readonly tools: readonly ToolProgress[];
  readonly agent?: Readonly<AgentState>;
  readonly usage?: Readonly<UsageState>;
  readonly failure?: {
    readonly taskId: number;
    readonly kind: string;
    readonly message: string;
  };
}

/**
 * Everything the page draws of the conversation is state in its view: the
 * transcript, `pi.live` for the run and tool progress, and `pi.agent` for the
 * model. The session page renders it as one pure function.
 */
export function conversationSnapshot(id: number, view: TranscriptView): ConversationSnapshot {
  const live = (view.docs["pi.live"] ?? {}) as unknown as LiveState;
  const partial = live.generation?.message as AssistantMessage | undefined;
  const failure = conversationFailure(live);
  const agent = view.docs["pi.agent"] as AgentState | undefined;
  const usage = view.docs["pi.usage"] as unknown as UsageState | undefined;

  return {
    id,
    entries: view.items.flatMap((item) =>
      item.kind === "entry" ? [transcriptEntry(item.entry)] : [],
    ),
    earlier: view.items.some((item) => item.kind === "earlier"),
    gaps: view.items.filter((item) => item.kind === "gap").length,
    live: liveConversation(live.run !== undefined, partial, live.generation?.retry),
    tools: (live.tools ?? []).map((slot) => ({
      callId: slot.callId,
      name: slot.name,
      status: slot.status,
      ...(slot.output === undefined ? {} : { output: slot.output }),
      ...(slot.details === undefined ? {} : { details: slot.details }),
      ...(slot.diagnostics === undefined ? {} : { diagnostics: slot.diagnostics }),
    })),
    ...(agent === undefined ? {} : { agent }),
    ...(usage === undefined ? {} : { usage }),
    ...(failure === undefined ? {} : { failure }),
  };
}

/**
 * A cheap identity of the workspace-relevant conversation state: entries and
 * tool statuses, not streamed tokens. The page reloads the file tree when it
 * changes, so a long generation does not refetch once per token.
 */
export const workspaceSignatureOf = (snapshot: ConversationSnapshot): string =>
  [
    ...snapshot.entries.map(
      (entry) => `${entry.id}:${entry.role}:${entry.toolResult?.callId ?? ""}`,
    ),
    ...snapshot.tools.map((tool) => `${tool.callId}:${tool.status}`),
  ].join("|");

/** One `bash` call, live or committed, as the terminal panel renders it. */
export interface Terminal {
  readonly callId: string;
  readonly command: string;
  readonly status: "waiting" | "running" | "completed" | "failed";
  readonly output: string;
}

const commandOf = (args: Readonly<Record<string, unknown>> | undefined): string => {
  const command = args?.command;

  return typeof command === "string" ? command : "";
};

const callOf = (snapshot: ConversationSnapshot, callId: string): TranscriptToolCall | undefined => {
  for (const entry of snapshot.entries) {
    const call = entry.toolCalls?.find((candidate) => candidate.callId === callId);

    if (call !== undefined) return call;
  }

  return undefined;
};

/** The newest `bash` call: its live output while it runs, its result once committed. */
export const terminalOf = (snapshot: ConversationSnapshot): Terminal | undefined => {
  const live = [...snapshot.tools].reverse().find((tool) => tool.name === "bash");

  if (live !== undefined) {
    return {
      callId: live.callId,
      command: commandOf(callOf(snapshot, live.callId)?.args),
      status:
        live.status === "running" ? "running" : live.status === "done" ? "completed" : "waiting",
      output: live.output ?? "",
    };
  }

  const result = [...snapshot.entries].reverse().find((entry) => entry.toolResult?.name === "bash");

  if (result?.toolResult === undefined) return undefined;

  return {
    callId: result.toolResult.callId,
    command: commandOf(callOf(snapshot, result.toolResult.callId)?.args),
    status: result.toolResult.isError ? "failed" : "completed",
    output: result.text,
  };
};

const RUN_FAILURE_REASONS: Record<string, string> = {
  model_error: "The model request failed",
  no_model: "No model is available",
  aborted: "The run was aborted",
  reset: "The context was reset",
  faulted: "The run faulted",
  orphaned: "The run's task cannot run here",
  interrupted: "The server stopped while the model was answering",
  restart_limit: "The run was cut off too often",
  nothing_to_answer: "There was nothing to answer",
  turn_limit: "The run reached its tool round limit",
};

function conversationFailure(live: LiveState): ConversationSnapshot["failure"] {
  const run = live.runFailure;

  if (run !== undefined) {
    const reason = RUN_FAILURE_REASONS[run.reason] ?? run.reason;

    return {
      taskId: run.taskId,
      kind: "Run",
      message: run.detail === undefined ? reason : `${reason}: ${run.detail}`,
    };
  }

  const compaction = live.compactionFailure;

  return compaction === undefined
    ? undefined
    : { taskId: compaction.taskId, kind: "Compaction", message: compaction.error };
}

function liveConversation(
  active: boolean,
  partial: AssistantMessage | undefined,
  retry: LiveConversation["retry"],
): LiveConversation | null {
  if (!active && partial === undefined && retry === undefined) return null;

  return {
    active,
    text: partial === undefined ? "" : assistantText(partial.content),
    ...(retry === undefined ? {} : { retry }),
  };
}

function transcriptEntry(entry: EntryRecord): TranscriptEntry {
  const first = entry.model?.[0];
  const base = {
    id: entry.id,
    conversationId: entry.conversationId,
    kind: entry.kind,
    ...(first === undefined ? {} : { timestamp: first.timestamp }),
  };

  if (CompactionEntry.is(entry)) {
    const text = first === undefined ? "" : messageText(first);

    return { ...base, role: "compaction", text: compactionSummary(text) };
  }

  if (ResetEntry.is(entry)) {
    const text = first === undefined ? "" : messageText(first);

    return { ...base, role: "reset", text: text || "Context reset" };
  }

  if (ToolResultEntry.is(entry) && first?.role === "toolResult") {
    const diagnostics = toolResultDiagnostics(entry.data);

    return {
      ...base,
      role: "tool",
      text: toolResultText(first.content, diagnostics.length > 0),
      ...(diagnostics.length === 0 ? {} : { diagnostics }),
      toolResult: {
        callId: first.toolCallId,
        name: first.toolName,
        isError: first.isError,
      },
    };
  }

  const rawText =
    entry.model?.map(messageText).filter(Boolean).join("\n\n") ||
    (first?.role === "assistant"
      ? ""
      : entry.data === undefined
        ? entry.kind
        : JSON.stringify(entry.data));
  const toolCalls =
    first?.role === "assistant"
      ? first.content.flatMap((part) =>
          part.type === "toolCall"
            ? [{ callId: part.id, name: part.name, args: part.arguments }]
            : [],
        )
      : [];

  return {
    ...base,
    role: messageRole(first),
    text: rawText,
    ...(toolCalls.length === 0 ? {} : { toolCalls }),
  };
}

/** Compaction entries wrap the summary in the Harness's fixed `<summary>` framing. */
function compactionSummary(text: string): string {
  const match = /<summary>\n([\s\S]*)\n<\/summary>$/.exec(text);

  return match?.[1] ?? text;
}

/** Tool result content ends with a rendered `<harness>` block whenever the entry carries diagnostics. */
function toolResultText(content: readonly unknown[], hasDiagnostics: boolean): string {
  return contentText(hasDiagnostics ? content.slice(0, -1) : content);
}

function toolResultDiagnostics(data: EntryRecord["data"]): readonly ToolDiagnostic[] {
  if (!isRecord(data) || !Array.isArray(data.diagnostics)) return [];

  return data.diagnostics.filter(isToolDiagnostic);
}

const DIAGNOSTIC_SEVERITIES: ReadonlySet<unknown> = new Set(["info", "warn", "error"]);

function isToolDiagnostic(value: unknown): value is ToolDiagnostic {
  return (
    isRecord(value) &&
    DIAGNOSTIC_SEVERITIES.has(value.severity) &&
    typeof value.message === "string" &&
    (value.code === undefined || typeof value.code === "string")
  );
}

function messageRole(message: Message | undefined): TranscriptEntry["role"] {
  switch (message?.role) {
    case "user":
    case "assistant":
    case "system":
      return message.role;
    case "toolResult":
      return "tool";
    default:
      return "event";
  }
}

function messageText(message: Message): string {
  switch (message.role) {
    case "system": {
      const content = contentText(message.content);
      const sections = Object.values(message.sections ?? {}).filter(
        (value): value is string => typeof value === "string",
      );

      return [content, ...sections].filter(Boolean).join("\n\n");
    }
    case "user":
      return contentText(message.content);
    case "assistant":
      return assistantText(message.content) || message.errorMessage || "";
    case "toolResult":
      return contentText(message.content);
  }
}

function contentText(content: string | readonly unknown[]): string {
  if (typeof content === "string") return content;

  return content
    .map((part) => {
      if (!isRecord(part)) return "";
      if (part.type === "text" && typeof part.text === "string") return part.text;
      if (part.type === "image") return "[Image]";

      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function assistantText(content: readonly unknown[]): string {
  return content
    .map((part) => {
      if (!isRecord(part)) return "";

      return part.type === "text" && typeof part.text === "string" ? part.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type { NestedToolCalls };
