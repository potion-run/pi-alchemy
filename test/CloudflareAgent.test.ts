import type {
  DurableObjectLike,
  DurableObjectStub,
  // oxlint-disable-next-line anti-slop/no-shape-in-symbol-names -- `DurableObjectShape` is alchemy's public contract name; aliasing the import is how this test names the exact upstream type it guards.
  DurableObjectShape as DurableObjectHandlers,
} from "@alchemy.run/cloudflare";
import { createModels } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Headers from "effect/http/Headers";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as S from "effect/String";
import { expectTypeOf } from "vitest";
import * as Agent from "../src/Agent.ts";
import {
  CloudflareAgent,
  cloudflareAgentObjectConversations,
  type CloudflareAgentBinding,
  type CloudflareAgentHandlers,
  type CloudflareAgentNamespace,
  type CloudflareAgentStub,
} from "../src/CloudflareAgent.ts";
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
  // The bridge runs the shape it is given: `fetch` must be an `HttpEffect` (it
  // calls `.pipe` on it), not a function a host calls with a request.
  it("exports the handler shape the Durable Object bridge runs", () => {
    expectTypeOf<CloudflareAgentHandlers>().toExtend<DurableObjectHandlers>();
  });

  it("returns a Durable Object-like binding", () => {
    expectTypeOf<CloudflareAgentBinding>().toExtend<DurableObjectLike<unknown>>();
    expectTypeOf<CloudflareAgentStub>().toExtend<DurableObjectStub<{}>>();
  });

  it("takes alchemy's placement options and jurisdiction", () => {
    expectTypeOf<CloudflareAgentNamespace["getByName"]>().toBeCallableWith("demo", {
      locationHint: "apac",
    });
    expectTypeOf<CloudflareAgentNamespace["jurisdiction"]>().toBeCallableWith("eu");
  });

  it.effect("adapts an owned object binding's flat remote methods", () =>
    Effect.gen(function* () {
      const route = {
        fetch: () => Effect.succeed(HttpServerResponse.text("ok")),
        agentSubmit: (payload: { readonly conversationId: number }) =>
          Effect.succeed({ submissionId: 7, conversationId: payload.conversationId }),
      };

      const conversations = cloudflareAgentObjectConversations(
        { getByName: () => route },
        { path: "/api/agent", livePath: "/api/agent/live" },
      );

      const stub = conversations.getByName("demo");

      const accepted = yield* stub.remote.submit(
        {
          conversationId: 3,
          draft: { type: "write", entry: { kind: "app.note", data: { text: "owned" } } },
        },
        Headers.empty,
      );

      expect(stub.path).toBe("/api/agent");
      expect(stub.livePath).toBe("/api/agent/live");
      expect(accepted).toStrictEqual({ submissionId: 7, conversationId: 3 });
    }),
  );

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
