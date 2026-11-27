// oxlint-disable effecttsgo/node-builtin-import -- the provider is the real local filesystem, so the suite proves it in a real temporary directory rather than through a second Effect adapter.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Agent, MemoryHost, PiDurable } from "../src/index.ts";
import * as MemorySandbox from "../src/MemorySandbox.ts";

const temporaryDirectory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "pi-memory-sandbox-"))),
  (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
);

describe("MemorySandbox", () => {
  it.effect("writes and reads inside the workspace directory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const workspace = MemorySandbox.workspace({ cwd: directory });
        const sandboxEnv = yield* workspace.env;

        expect(workspace.cwd).toBe(directory);

        const env = yield* Effect.promise(() =>
          sandboxEnv({ conversationId: ROOT_CONVERSATION_ID }, BACKGROUND_CONTEXT),
        );

        const written = yield* Effect.promise(() =>
          env.writeFile("note.txt", "hello from the process", BACKGROUND_CONTEXT),
        );

        expect(written.ok).toBe(true);

        const read = yield* Effect.promise(() => env.readTextFile("note.txt", BACKGROUND_CONTEXT));

        expect(read).toStrictEqual({ ok: true, value: "hello from the process" });
      }),
    ),
  );

  it.effect("memoizes one environment per conversation and forgets it on kill", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const workspace = MemorySandbox.workspace({ cwd: directory });
        const sandboxEnv = yield* workspace.env;
        const target = { conversationId: ROOT_CONVERSATION_ID };

        const first = yield* Effect.promise(() => sandboxEnv(target, BACKGROUND_CONTEXT));
        const second = yield* Effect.promise(() => sandboxEnv(target, BACKGROUND_CONTEXT));

        expect(second).toBe(first);

        const sandbox = yield* sandboxEnv.sandboxOf(ROOT_CONVERSATION_ID);
        const again = yield* sandboxEnv.sandboxOf(ROOT_CONVERSATION_ID);

        expect(sandbox.sandboxId).toBe(`memory:${ROOT_CONVERSATION_ID}`);
        expect(again.sandboxId).toBe(sandbox.sandboxId);

        yield* sandbox.kill;

        const reopened = yield* Effect.promise(() => sandboxEnv(target, BACKGROUND_CONTEXT));

        expect(reopened).not.toBe(first);

        const after = yield* sandboxEnv.sandboxOf(ROOT_CONVERSATION_ID);
        expect(after.sandboxId).toBe(sandbox.sandboxId);
      }),
    ),
  );

  it.effect("reports a sandbox only for a conversation this process has opened", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const workspace = MemorySandbox.workspace({ cwd: directory });
        const sandboxEnv = yield* workspace.env;

        const absent = yield* sandboxEnv.existing(ROOT_CONVERSATION_ID);

        expect(absent).toStrictEqual(Option.none());

        yield* Effect.promise(() =>
          sandboxEnv({ conversationId: ROOT_CONVERSATION_ID }, BACKGROUND_CONTEXT),
        );

        const found = yield* sandboxEnv.existing(ROOT_CONVERSATION_ID);

        expect(Option.getOrUndefined(found)?.sandboxId).toBe(`memory:${ROOT_CONVERSATION_ID}`);

        yield* sandboxEnv.kill(ROOT_CONVERSATION_ID);

        const killed = yield* sandboxEnv.existing(ROOT_CONVERSATION_ID);

        expect(killed).toStrictEqual(Option.none());
      }),
    ),
  );

  it.effect("kills a conversation that was never opened", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const workspace = MemorySandbox.workspace({ cwd: directory });
        const sandboxEnv = yield* workspace.env;

        yield* sandboxEnv.kill(ROOT_CONVERSATION_ID);

        const sandbox = yield* sandboxEnv.sandboxOf(ROOT_CONVERSATION_ID);
        expect(sandbox.sandboxId).toBe(`memory:${ROOT_CONVERSATION_ID}`);
      }),
    ),
  );

  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("runs a real agent's write tool against the in-process workspace", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* temporaryDirectory;
          const workspace = MemorySandbox.workspace({ cwd: directory });
          const env = yield* workspace.env;
          const registry = createRegistry();

          registry.install(CodingTools);

          const Coder = Agent.define("MemorySandboxCoder", {
            models: Agent.script([
              fauxAssistantMessage(
                [
                  fauxToolCall(
                    "write",
                    { path: "hello.txt", content: "hi from the in-process sandbox" },
                    { id: "call-write" },
                  ),
                ],
                { stopReason: "toolUse" },
              ),
              fauxAssistantMessage([fauxText("Wrote hello.txt.")]),
            ]),
            registry,
            env,
            agent: {
              model: { provider: "faux", modelId: "faux-1" },
              thinkingLevel: "off",
              cwd: directory,
            },
          });

          const agent = yield* PiDurable(Coder);
          const answer = yield* agent.ask("Create hello.txt.");

          expect(answer.kind).toBe("pi.assistant");

          const entries = yield* agent.entries(10);

          const toolNames = Arr.flatMap(entries, (entry) =>
            entry.model?.[0]?.role === "toolResult" ? [entry.model[0].toolName] : [],
          );

          expect(toolNames).toStrictEqual(["write"]);

          const content = yield* Effect.promise(() =>
            readFile(join(directory, "hello.txt"), "utf8"),
          );

          expect(content).toBe("hi from the in-process sandbox");
        }),
      ),
    );
  });
});
