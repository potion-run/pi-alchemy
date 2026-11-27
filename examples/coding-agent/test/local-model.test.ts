import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import { workspace as memoryWorkspace } from "@potion.run/pi-alchemy/MemorySandbox";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { localModels } from "../dev/local-model.ts";
import { codingRegistry } from "../src/agent.ts";

const directory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "pi-local-model-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
);

const agentFor = (cwd: string) =>
  Effect.gen(function* () {
    const env = yield* memoryWorkspace({ cwd }).env;
    const coder = Agent.define("Coder", {
      models: localModels(),
      registry: codingRegistry(),
      env,
      agent: {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
        cwd,
      },
    });
    const host = yield* Layer.build(MemoryHost());

    return yield* PiDurable(coder).pipe(Effect.provideContext(host));
  });

const promptFile = (cwd: string) =>
  Effect.promise(() => readFile(join(cwd, "local-prompt.txt"), "utf8"));

describe("local dev model", () => {
  it("answers every prompt and writes it into the workspace", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* directory;
          const agent = yield* agentFor(cwd);

          yield* agent.wait(yield* agent.submit({ type: "input", content: "first local prompt" }));
          yield* agent.wait(yield* agent.submit({ type: "input", content: "second local prompt" }));

          expect(yield* promptFile(cwd)).toBe("second local prompt");
        }),
      ),
    );
  });

  it("queues a prompt submitted while the model is still running", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* directory;
          const agent = yield* agentFor(cwd);

          const first = yield* agent.submit({ type: "input", content: "first local prompt" });
          const second = yield* agent.submit({
            type: "input",
            content: "second local prompt",
            whenBusy: "followUp",
          });

          yield* agent.wait(first);
          yield* agent.wait(second);

          expect(yield* promptFile(cwd)).toBe("second local prompt");
        }),
      ),
    );
  });
});
