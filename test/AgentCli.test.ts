import { createModels } from "@earendil-works/pi-ai/models";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { agentApiHandler, type AgentApiOptions } from "../src/AgentApi.ts";
import { agentCli } from "../src/AgentCli.ts";
import { AgentApiConfigError } from "../src/Errors.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable, type AgentHandle } from "../src/PiDurable.ts";

const models = createModels();

/** Routes the RPC client's HTTP requests into the in-process `agentApiHandler`. */
const handlerClient = (handler: (request: Request) => Promise<Response>): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      const response = yield* Effect.promise(() => handler(web));

      return HttpClientResponse.fromWeb(request, response);
    }),
  );

interface Recorder {
  readonly lines: Array<string>;
  readonly console: Console.Console;
}

const recorder = (): Recorder => {
  const lines: Array<string> = [];

  const push = (...args: ReadonlyArray<unknown>) => {
    lines.push(Arr.join(Arr.map(args, String), " "));
  };

  // SAFETY: the recorder only replaces the two methods the CLI writes through; every other member comes from the host console.
  const console = Object.assign(Object.create(globalThis.console) as Console.Console, {
    log: push,
    error: push,
  });

  return { lines, console };
};

const runCli = (
  cli: Command.Command<string, unknown, {}, CliError.UserError, never>,
  args: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, CliError.CliError> =>
  Effect.gen(function* () {
    const recorded = recorder();

    yield* Command.runWith(cli, { version: "0.0.0" })(args).pipe(
      Effect.provideService(Console.Console, recorded.console),
      Effect.provide(NodeServices.layer),
    );

    return recorded.lines;
  });

const lastJson = (lines: ReadonlyArray<string>) =>
  Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
    Arr.last(lines).pipe(Option.getOrElse(() => "{}")),
  ).pipe(Effect.runSync);

const open = (agent: AgentHandle, options: AgentApiOptions = {}) => agentApiHandler(agent, options);

describe("agentCli", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("submits a write and lists entries as JSON", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        const seen: Array<string> = [];

        const { handler, dispose } = open(agent, {
          authorize: ({ headers }) => {
            seen.push(headers.authorization ?? "");

            return Effect.void;
          },
        });

        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const cli = agentCli("http://test/api/agent", {
          expose: ["Submit", "Entries.list"],
          headers: { authorization: "Bearer cli-token" },
          httpClient: Layer.succeed(HttpClient.HttpClient, handlerClient(handler)),
        });

        const draftJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          type: "write",
          entry: { kind: "app.note", data: { text: "through the cli" } },
        });

        const submitted = yield* runCli(cli, [
          "submit",
          "--conversation-id",
          String(agent.conversationId),
          "--command-id",
          "cli-write-1",
          "--draft",
          draftJson,
        ]);

        expect(lastJson(submitted)).toStrictEqual({
          submissionId: expect.any(Number),
          conversationId: agent.conversationId,
        });

        const listed = yield* runCli(cli, [
          "entries-list",
          "--conversation-id",
          String(agent.conversationId),
          "--take",
          "10",
        ]);

        // SAFETY: the CLI prints `Entries.list`'s success, whose wire shape is a page of entries.
        const page = lastJson(listed) as { items: ReadonlyArray<{ kind: string; data: unknown }> };

        expect(page.items[0]?.kind).toBe("app.note");
        expect(page.items[0]?.data).toStrictEqual({ text: "through the cli" });
        expect(seen).toStrictEqual(["Bearer cli-token", "Bearer cli-token"]);
      }),
    );
  });

  it("rejects a stream tag at construction and names the one-shot calls", () => {
    expect(() => agentCli("http://test/api/agent", { expose: ["Conversation.watch"] })).toThrow(
      AgentApiConfigError,
    );

    expect(() => agentCli("http://test/api/agent", { expose: ["Conversation.watch"] })).toThrow(
      /"Submit".*"Entries.list"/,
    );
  });
});
