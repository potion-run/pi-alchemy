import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { AgentApi, agentApiHandler, MemoryHost, PiDurable } from "@potion.run/pi-alchemy";
import { agentCli } from "@potion.run/pi-alchemy/AgentCli";
import * as Arr from "effect/Array";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Assistant, expose } from "../src/agent.ts";
import { handlerClient } from "./handler-client.ts";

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

describe("agent CLI", () => {
  it.layer(MemoryHost(), { buildPerTest: true })((it) => {
    it.effect("submits a write and lists entries as JSON", () =>
      Effect.gen(function* () {
        const agent = yield* PiDurable(Assistant);
        const { handler, dispose } = agentApiHandler(agent, { path: "/api/agent" });

        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()).pipe(Effect.ignore));

        const cli = agentCli(
          AgentApi.clientHttp("http://agent.test/api/agent").pipe(
            Effect.provideService(HttpClient.HttpClient, handlerClient(handler)),
          ),
          {
            name: "agent",
            expose,
          },
        );

        const draftJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          type: "write",
          entry: { kind: "app.note", data: { text: "through the CLI" } },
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
        expect(page.items[0]?.data).toStrictEqual({ text: "through the CLI" });
      }),
    );
  });
});
