import {
  Agent,
  MemoryAgentPlatform,
  type SandboxEnv,
  SandboxEnvError,
} from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Scope from "effect/Scope";
import { describe, expect, it } from "vitest";
import { codingRegistry } from "../src/agent.ts";
import { sessionWorkspaceResetPath } from "../src/routes.ts";
import { workerFetch } from "../src/worker-fetch.ts";
import { workspaceResponse } from "../src/workspace.ts";

/**
 * The reset route's failure path. `MemorySandbox.kill` never fails, so the only
 * way to exercise the 502 branch credential-free is an environment whose kill
 * rejects; the reset route answers before the environment is opened.
 */
const failingSandbox = Object.assign(
  async () => {
    throw new Error("the failing environment is never opened by the reset route");
  },
  {
    kill: () =>
      Effect.fail(
        SandboxEnvError.make({
          message: "The conversation's sandbox refused the kill. Fix: retry the reset.",
          cause: new Error("kill refused"),
        }),
      ),
    sandboxOf: () => Effect.die("the failing environment has no sandbox"),
  },
) as unknown as SandboxEnv;

describe("workspace reset failure", () => {
  it("answers 502 when the environment cannot kill the sandbox", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const coder = Agent.define("Coder", {
            models: Agent.script([]),
            registry: codingRegistry(),
          });
          const conversations = yield* MemoryAgentPlatform(coder, {
            fetch: (request, session) =>
              workspaceResponse(request, { session, env: failingSandbox }),
          });
          const fetch = workerFetch(conversations);
          const scope = yield* Effect.scope;

          const response = yield* fetch.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(
                new Request(`https://agent.test${sessionWorkspaceResetPath("demo")}`, {
                  method: "POST",
                }),
              ),
            ),
            Effect.provideService(Scope.Scope, scope),
          );

          expect(HttpServerResponse.toWeb(response).status).toBe(502);
        }),
      ),
    );
  });
});
