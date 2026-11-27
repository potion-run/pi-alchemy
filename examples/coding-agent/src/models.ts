/**
 * The models and thinking levels this example offers the conversation. The
 * Worker's catalog validates the starting model at deploy time, and a pick the
 * catalog does not ship fails through `Conversation.configure` with a typed
 * rejection the page shows, rather than being hidden by a second list here.
 */
export const MODEL_CHOICES = [
  { provider: "openai", modelId: "gpt-6-luna" },
  { provider: "openai", modelId: "gpt-6-sol" },
] as const;

export type ModelChoice = (typeof MODEL_CHOICES)[number];

/** The model the conversation starts with; the Worker's catalog is the source of truth. */
export const DEFAULT_MODEL: ModelChoice = MODEL_CHOICES[0];

export const modelChoiceOf = (modelId: string): ModelChoice | undefined =>
  MODEL_CHOICES.find((choice) => choice.modelId === modelId);

export const THINKING_LEVELS = ["off", "low", "medium", "high"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const thinkingLevelOf = (value: string): ThinkingLevel | undefined =>
  THINKING_LEVELS.find((level) => level === value);
