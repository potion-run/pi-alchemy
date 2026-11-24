import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * A tiny domain Api: one call, a typed success, and a typed failure the model
 * can read. In a real app this is `@alchemy.run/domain`'s `Ai.toToolkit`; the
 * bridge only needs an `effect/ai` toolkit and its handler layer.
 */
export const AccountSummary = Tool.make("AccountSummary", {
  description: "Read an account's plan and balance by email address.",
  parameters: Schema.Struct({ email: Schema.String }),
  success: Schema.Struct({ plan: Schema.String, balance: Schema.Number }),
  failure: Schema.Struct({ reason: Schema.String }),
  failureMode: "return",
});

export const AccountApi = Toolkit.make(AccountSummary);

export const AccountHandlers = AccountApi.toLayer({
  AccountSummary: ({ email }) =>
    email.endsWith("@example.com")
      ? Effect.succeed({ plan: "pro", balance: 42 })
      : Effect.fail({ reason: `${email} is not a customer` }),
});
