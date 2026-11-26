/* oxlint-disable effecttsgo/unstable-api-usage -- this suite declares an effect/rpc middleware and names the group types it guards; effect is pinned exactly. */
import { createModels } from "@earendil-works/pi-ai/models";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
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
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import { AgentApi, agentApiHandler, type AgentApiTag } from "../src/AgentApi.ts";
import { agentCli, kebab } from "../src/AgentCli.ts";
import { AgentApiConfigError } from "../src/Errors.ts";
import { MemoryHost } from "../src/MemoryHost.ts";
import { PiDurable, type AgentHandle } from "../src/PiDurable.ts";

const models = createModels();

/** Checks a law over generated inputs; a failure names the shrunk input and its replay token. */
const property = <A>(
  name: string,
  arbitrary: Arbitrary.Arbitrary<A>,
  check: (value: A) => boolean,
): void =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(arbitrary, check, { runs: 200, seed: name });

      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

/** Every call the Api publishes, and the one-shot subset a CLI may expose. */
// SAFETY: every key of `AgentApi.group.requests` is one of `AgentApiTag`; the map's key type erases the union.
const allTags = Arr.fromIterable(AgentApi.group.requests.keys()) as ReadonlyArray<AgentApiTag>;

const requests = Arr.fromIterable(AgentApi.group.requests.values());

const oneShotTags = Arr.map(
  Arr.filter(requests, (rpc) => !RpcSchema.isStreamSchema(rpc.successSchema)),
  (rpc) => rpc._tag,
);

const oneShots = new Set(oneShotTags);

const masks = Arbitrary.all(Arr.map(allTags, () => Arbitrary.schema(Schema.Boolean)));

/** The connect effect is only read at construction, never run by the laws below. */
// SAFETY: `agentCli` reads `expose` and builds commands without evaluating `connect`.
const connect = AgentApi.clientHttp("http://test/api/agent") as never;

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

  it("gives every one-shot call a distinct subcommand name that no root flag owns", () => {
    const reserved = new Set(["json", "help", "version", "wizard", "completions", "log-level"]);
    const names = Arr.map(oneShotTags, kebab);

    expect(new Set(names).size).toBe(names.length);
    expect(Arr.every(names, (name) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name))).toBe(true);
    expect(Arr.filter(names, (name) => reserved.has(name))).toStrictEqual([]);
  });

  const segment = Arbitrary.schema(
    Schema.Literals(["A", "Alpha", "HTTP", "IDs", "X", "x", "v2", "2fa", "CONVERSATION"]),
  );

  const separator = Arbitrary.schema(Schema.Literals([".", "_", " ", "-", ""]));

  const tagNames = Arbitrary.array(Arbitrary.all({ segment, separator }), {
    minLength: 1,
    maxLength: 4,
  }).pipe(
    Arbitrary.map((parts) =>
      Arr.join(
        Arr.map(parts, ({ segment: part, separator: gap }, index) =>
          index === 0 ? part : `${gap}${part}`,
        ),
        "",
      ),
    ),
  );

  property(
    "turns a tag-shaped name into lowercase words joined by single dashes",
    tagNames,
    (name) => {
      const command = kebab(name);

      return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(command) && kebab(command) === command;
    },
  );

  property("refuses exactly the lists that name a stream", masks, (mask) => {
    const expose = Arr.filter(allTags, (_tag, index) => mask[index] === true);
    const refuses = Arr.some(expose, (tag) => !oneShots.has(tag));

    try {
      const built = agentCli(connect, { expose });

      return !refuses && built !== undefined;
    } catch (error) {
      return refuses && Schema.is(AgentApiConfigError)(error);
    }
  });
});
