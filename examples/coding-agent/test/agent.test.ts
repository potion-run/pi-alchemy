import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { Agent, AgentApi, MemoryAgentObject, MemoryAgentPlatform } from "@potion.run/pi-alchemy";
import * as MemorySandbox from "@potion.run/pi-alchemy/MemorySandbox";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { describe, expect, it } from "vitest";
import { codingRegistry } from "../src/agent.ts";
import { AGENT_PATH, routes } from "../src/routes.ts";
import { workerFetch } from "../src/worker-fetch.ts";
import { WorkspaceFileResult, WorkspaceListingResult } from "../src/workspace-wire.ts";
import { workspaceResponse } from "../src/workspace.ts";

const root = ROOT_CONVERSATION_ID;

/** The model: write a file, read it back, then answer. */
const scriptedModels = () =>
  Agent.script([
    fauxAssistantMessage(
      [
        fauxToolCall(
          "write",
          { path: "hello.txt", content: "hi from the sandbox" },
          { id: "call-write" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage([fauxToolCall("read", { path: "hello.txt" }, { id: "call-read" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxText("Wrote and read hello.txt.")]),
  ]);

const coderFor = (cwd: string) =>
  Effect.gen(function* () {
    const workspace = MemorySandbox.workspace({ cwd });
    const env = yield* workspace.env;

    const coder = Agent.define("Coder", {
      models: scriptedModels(),
      registry: codingRegistry(),
      env,
      agent: {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
        cwd,
      },
    });

    return { coder, env };
  });

const objectClient = (
  fetch: (request: Request) => Effect.Effect<HttpServerResponse.HttpServerResponse>,
): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const response = yield* fetch(web);

      return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
    }),
  );

const temporaryDirectory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "pi-coding-agent-"))),
  (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
);

const jsonOf = <A>(
  schema: Schema.ConstraintDecoder<A>,
  response: HttpServerResponse.HttpServerResponse,
) =>
  Effect.promise(() => HttpServerResponse.toWeb(response).json()).pipe(
    Effect.flatMap((body) => Effect.try(() => Schema.decodeUnknownSync(schema)(body))),
  );

describe("coding agent", () => {
  it("runs the coding tools against the conversation's environment", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* temporaryDirectory;
          const { coder, env } = yield* coderFor(directory);

          const core = yield* MemoryAgentObject(coder, {
            api: { path: "/api/agent" },
            live: { path: "/api/agent/live" },
            fetch: (request, session) => workspaceResponse(request, { session, env }),
          });

          const client = yield* AgentApi.clientHttp(`https://agent.test${AGENT_PATH}`).pipe(
            Effect.provide(Layer.succeed(HttpClient.HttpClient, objectClient(core.fetch))),
          );

          const accepted = yield* client
            .conversation(root)
            .submit(
              { type: "input", content: "Create hello.txt and read it back." },
              { commandId: "coding-agent-1" },
            );

          const settled = yield* client.conversation(root).wait(accepted.submissionId);

          expect(settled.status).toBe("done");

          const page = yield* client.conversation(root).entries();
          const toolNames = page.items.flatMap((entry) =>
            entry.model?.[0]?.role === "toolResult" ? [entry.model[0].toolName] : [],
          );

          expect(toolNames).toStrictEqual(["read", "write"]);
          expect(yield* Effect.promise(() => readFile(join(directory, "hello.txt"), "utf8"))).toBe(
            "hi from the sandbox",
          );
        }),
      ),
    );
  });

  it("serves the workspace route through the platform Api", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* temporaryDirectory;
          const { coder, env } = yield* coderFor(directory);
          const conversations = yield* MemoryAgentPlatform(coder, {
            fetch: (request, session) => workspaceResponse(request, { session, env }),
          });
          const fetch = workerFetch(conversations);
          const scope = yield* Effect.scope;

          const response = yield* fetch.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(
                new Request(
                  `https://agent.test${routes.app("demo", "/api/workspace/files?path=.")}`,
                ),
              ),
            ),
            Effect.provideService(Scope.Scope, scope),
          );
          const body = yield* Effect.promise(() => HttpServerResponse.toWeb(response).json());
          const listed = yield* Effect.try(() =>
            Schema.decodeUnknownSync(WorkspaceListingResult)(body),
          );

          expect(listed).toStrictEqual({
            ok: false,
            reason: "no-workspace",
            error:
              "This conversation has no workspace yet. Send a message and the agent's first command starts one.",
          });
          // The read asked and did not create: a page refresh must not boot compute.
          expect(yield* env.existing(root)).toStrictEqual(Option.none());
        }),
      ),
    );
  });

  it("serves the workspace listing and preview beside the agent Api", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* temporaryDirectory;
          const { coder, env } = yield* coderFor(directory);

          const core = yield* MemoryAgentObject(coder, {
            api: { path: "/api/agent" },
            live: { path: "/api/agent/live" },
            fetch: (request, session) => workspaceResponse(request, { session, env }),
          });

          yield* Effect.promise(() => env({ conversationId: root }, BACKGROUND_CONTEXT));
          yield* Effect.promise(() => writeFile(join(directory, "README.md"), "# workspace\n"));
          yield* Effect.promise(() => mkdir(join(directory, "node_modules"), { recursive: true }));
          yield* Effect.promise(() =>
            writeFile(join(directory, "node_modules", "ignored.js"), "ignored\n"),
          );

          const listed = yield* core
            .fetch(new Request("https://agent.test/api/workspace/files?path=."))
            .pipe(Effect.flatMap((response) => jsonOf(WorkspaceListingResult, response)));

          expect(listed.ok).toBe(true);

          if (!listed.ok) return;

          expect(listed.listing.entries.map((entry) => entry.path)).toStrictEqual(["README.md"]);

          const preview = yield* core
            .fetch(new Request("https://agent.test/api/workspace/file?path=README.md"))
            .pipe(Effect.flatMap((response) => jsonOf(WorkspaceFileResult, response)));

          expect(preview).toStrictEqual({
            ok: true,
            file: { kind: "text", path: "README.md", size: 12, text: "# workspace\n" },
          });
        }),
      ),
    );
  });
});
