import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as S from "effect/String";
import * as Agent from "../src/Agent.ts";
import { CloudflareAgent } from "../src/CloudflareAgent.ts";
import { AgentDeclarationError } from "../src/Errors.ts";

const models = createModels();

const isDeclarationError = Schema.is(Schema.instanceOf(AgentDeclarationError));

/**
 * The declaration's name rule is the part that runs before alchemy's plan: a
 * Durable Object class is exported under a JavaScript identifier, so a name that
 * cannot be one must fail with the fix instead of producing an unexportable
 * class. The rest of the declaration needs a Worker in context, so only this
 * branch is drivable here; `test/deploy` exercises the deployment end to end.
 */
describe("CloudflareAgent", () => {
  it.effect("refuses an agent name that cannot be a Durable Object class", () =>
    Effect.gen(function* () {
      const exit = yield* CloudflareAgent(Agent.define("Chat App", { models })).pipe(Effect.exit);

      const reason = Option.fromNullishOr(Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined);

      if (Option.isNone(reason) || !Cause.isDieReason(reason.value)) {
        return yield* Effect.die(new Error("CloudflareAgent accepted a name it cannot export"));
      }

      expect(isDeclarationError(reason.value.defect)).toBe(true);
      expect(
        isDeclarationError(reason.value.defect) &&
          S.includes('"Chat App"')(reason.value.defect.message),
      ).toBe(true);
    }),
  );
});
