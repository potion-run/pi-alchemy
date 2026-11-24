/* oxlint-disable effecttsgo/unstable-api-usage -- this suite declares an effect/rpc middleware and names the group types it guards; effect is pinned exactly. */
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
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as Schema from "effect/Schema";
import { AgentApi, agentApiHandler } from "../src/AgentApi.ts";
import { agentCli } from "../src/AgentCli.ts";
import { AgentApiConfigError } from "../src/Errors.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable, type AgentHandle } from "../src/PiDurable.ts";

const models = createModels();

/** A CLI call with no credentials. */
class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()(
  "Unauthorized",
  {},
) {}

/** Authentication before every call: the CLI's headers reach this middleware. */
class Session extends RpcMiddleware.Service<Session>()("test/CliSession", {
  error: Unauthorized,
}) {}

/** Records each call's `Authorization` header and refuses a call without one. */
const seenHeaders: Array<string> = [];

const SessionLive = Layer.succeed(Session, (effect, { headers }) => {
  const authorization = headers.authorization ?? "";

  seenHeaders.push(authorization);

  return authorization === "" ? Effect.fail(Unauthorized.make()) : effect;
});

const CliApi = AgentApi.make("CliApi", { middleware: [Session] });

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

const open = (agent: AgentHandle) =>
  agentApiHandler(agent, { group: CliApi.group, provide: SessionLive });

describe("agentCli", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("submits a write and lists entries as JSON", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable({ models });
        seenHeaders.length = 0;

        const { handler, dispose } = open(agent);

        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const cli = agentCli(
          // SAFETY: the connect effect types its requirements at the edge; the CLI runs it inside the test's own runtime.
          CliApi.clientHttp("http://test/api/agent").pipe(
            Effect.provide(Layer.succeed(HttpClient.HttpClient, handlerClient(handler))),
          ) as never,
          {
            expose: ["Submit", "Entries.list"],
            headers: { authorization: "Bearer cli-token" },
          },
        );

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
        expect(seenHeaders).toStrictEqual(["Bearer cli-token", "Bearer cli-token"]);
      }),
    );
  });

  it("rejects a stream tag at construction and names the one-shot calls", () => {
    // SAFETY: `agentCli` only reads `expose` at construction; the connect effect is never run by this test.
    const connect = AgentApi.clientHttp("http://test/api/agent") as never;

    expect(() => agentCli(connect, { expose: ["Conversation.watch"] })).toThrow(
      AgentApiConfigError,
    );

    expect(() => agentCli(connect, { expose: ["Conversation.watch"] })).toThrow(
      /"Submit".*"Entries.list"/,
    );
  });
});
