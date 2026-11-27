import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Agent, AgentApi, type HttpEffect, MemoryAgentPlatform } from "@potion.run/pi-alchemy";
import * as Effect from "effect/Effect";
import type * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { describe, expect, it } from "vitest";
import { codingRegistry } from "../src/agent.ts";
import {
  AGENT_LIVE_PATH,
  routes,
  sessionAgentPath,
  sessionPath,
  sessionWorkspaceFilePath,
} from "../src/routes.ts";
import { workerFetch } from "../src/worker-fetch.ts";
import { WorkspaceFileResult } from "../src/workspace-wire.ts";
import { workspaceResponse } from "../src/workspace.ts";

const sessionCreatedSchema = Schema.Struct({ sessionId: Schema.String, url: Schema.String });

type RouterResponse = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  HttpBody.HttpBodyError | HttpServerError.HttpServerError
>;

const temporaryDirectory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "pi-coding-router-"))),
  (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
);

const coderFor = (cwd: string) =>
  Agent.define("Coder", {
    models: Agent.script([fauxAssistantMessage([fauxText("ready")])]),
    registry: codingRegistry(),
    env: async () => new NodeExecutionEnv({ cwd }),
    agent: {
      model: { provider: "faux", modelId: "faux-1" },
      thinkingLevel: "off",
      cwd,
    },
  });

const respond = (fetch: HttpEffect, scope: Scope.Scope, request: Request): RouterResponse =>
  fetch.pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
    Effect.provideService(Scope.Scope, scope),
  );

const ask = (
  fetch: HttpEffect,
  scope: Scope.Scope,
  url: string,
  init?: RequestInit,
): RouterResponse => respond(fetch, scope, new Request(url, init));

const jsonOf = <A>(
  schema: Schema.ConstraintDecoder<A>,
  response: HttpServerResponse.HttpServerResponse,
) =>
  Effect.promise(() => HttpServerResponse.toWeb(response).json()).pipe(
    Effect.flatMap((body) => Effect.try(() => Schema.decodeUnknownSync(schema)(body))),
  );

const httpThrough = (fetch: HttpEffect, scope: Scope.Scope): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const response = yield* respond(fetch, scope, web).pipe(Effect.orDie);

      return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
    }),
  );

describe("worker fetch", () => {
  it("creates a session, refuses another method, and 404s an unknown object route", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* temporaryDirectory;
          const conversations = yield* MemoryAgentPlatform(coderFor(directory), {
            live: { path: AGENT_LIVE_PATH },
            fetch: (request, session) => workspaceResponse(request, { session }),
          });
          const fetch = workerFetch(conversations);
          const scope = yield* Effect.scope;

          const created = yield* ask(fetch, scope, `https://agent.test${routes.collectionPath}`, {
            method: "POST",
          });
          const body = yield* jsonOf(sessionCreatedSchema, created);

          expect(HttpServerResponse.toWeb(created).status).toBe(201);
          expect(body.url).toBe(sessionPath(body.sessionId));

          const createdAtSlash = yield* ask(
            fetch,
            scope,
            `https://agent.test${routes.collectionPath}/`,
            {
              method: "POST",
            },
          );

          expect(HttpServerResponse.toWeb(createdAtSlash).status).toBe(201);

          const refused = yield* ask(fetch, scope, `https://agent.test${routes.collectionPath}`);
          const refusedWeb = HttpServerResponse.toWeb(refused);

          expect(refusedWeb.status).toBe(405);
          expect(refusedWeb.headers.get("allow")).toBe("POST");

          const missing = yield* ask(
            fetch,
            scope,
            `https://agent.test${routes.app("demo", "/api/missing")}`,
          );

          expect(HttpServerResponse.toWeb(missing).status).toBe(404);
        }),
      ),
    );
  });

  it("forwards the workspace route with its query and serves the Api path", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* temporaryDirectory;
          yield* Effect.promise(() => writeFile(join(directory, "README.md"), "# workspace\n"));

          const conversations = yield* MemoryAgentPlatform(coderFor(directory), {
            live: { path: AGENT_LIVE_PATH },
            fetch: (request, session) => workspaceResponse(request, { session }),
          });
          const fetch = workerFetch(conversations);
          const scope = yield* Effect.scope;

          const preview = yield* ask(
            fetch,
            scope,
            `https://agent.test${sessionWorkspaceFilePath("demo", "README.md")}`,
          );
          const file = yield* jsonOf(WorkspaceFileResult, preview);

          expect(HttpServerResponse.toWeb(preview).status).toBe(200);
          expect(file).toStrictEqual({
            ok: true,
            file: { kind: "text", path: "README.md", size: 12, text: "# workspace\n" },
          });

          const client = yield* AgentApi.clientHttp(
            `https://agent.test${sessionAgentPath("demo")}`,
          ).pipe(Effect.provide(Layer.succeed(HttpClient.HttpClient, httpThrough(fetch, scope))));
          const listed = yield* client.Conversations.list();

          expect(listed.map((conversation) => conversation.id)).toContain(ROOT_CONVERSATION_ID);
        }),
      ),
    );
  });
});
