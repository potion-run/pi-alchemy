// oxlint-disable effecttsgo/unstable-api-usage -- the only synchronous UUID source Effect ships is `SecureRandom.uuidV4Unsafe`, and effect is pinned exactly in this repository.
// oxlint-disable effecttsgo/process-env -- the live deploy suite is opt-in from the shell: the keys pick `describe.skipIf` at module load, before Effect's runtime exists.
// oxlint-disable effecttsgo/async-function -- these are vitest hooks and tests: they cross the CLI process boundary and hand promises to vitest, while every call inside them is Effect.
// oxlint-disable effecttsgo/node-builtin-import -- the suite shells out to the alchemy CLI, which owns its own Effect runtime; wrapping the CLI in effect/process would rebuild that runtime inside the test.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentApi, type AgentClient, type AgentClientFailure } from "../../src/AgentApi.ts";
import { agentWebSocketClient } from "../../src/AgentWebSocket.ts";

const exec = promisify(execFile);

const repositoryRoot = new URL("../../", import.meta.url).pathname;

const stack = "test/deploy/fixtures/Stack.ts";

const envOf = (name: string): Option.Option<string> =>
  Option.filter(Option.fromUndefinedOr(process.env[name]), (value) => value.length > 0);

/**
 * A deploy needs the account and the model secret the fixture Stack declares.
 * Passive writes never call the model, so the OpenAI key only has to satisfy
 * the Worker secret; no tokens are spent.
 */
const enabled = Arr.every(
  ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "OPENAI_API_KEY"],
  (name) => Option.isSome(envOf(name)),
);

const stage = Option.getOrElse(
  envOf("PI_ALCHEMY_DEPLOY_STAGE"),
  () => `pi-alchemy-deploy-${Str.slice(0, 8)(SecureRandom.uuidV4Unsafe())}`,
);

/** Keep the scratch stack for inspection after a failed or iterated run. */
const keep = Option.isSome(envOf("NO_DESTROY"));

const alchemy = async (command: "deploy" | "destroy", ignoreFailure = false) => {
  try {
    return await exec(
      "pnpm",
      ["exec", "alchemy", command, "-c", stack, "--stage", stage, "--yes", "--no-input"],
      { cwd: repositoryRoot, env: process.env, maxBuffer: 32 * 1024 * 1024 },
    );
  } catch (error) {
    if (!ignoreFailure) throw error;

    return { stdout: "", stderr: "" };
  }
};

const ANSI = /\x1b\[[0-9;]*m/g;

const WORKERS_DEV = /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev/gi;

/** The last `workers.dev` URL in the CLI output; the stack returns that URL. */
const workersUrl = (output: string): Option.Option<string> =>
  Option.flatMap(Str.match(WORKERS_DEV)(Str.replace(ANSI, "")(output)), (urls) => Arr.last(urls));

let url = "";

const withClient = <A>(
  use: (client: AgentClient) => Effect.Effect<A, AgentClientFailure>,
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* AgentApi.clientHttp(`${url}/api/agent`);

      return yield* use(client);
    }).pipe(Effect.provide(FetchHttpClient.layer), Effect.scoped),
  );

describe.skipIf(!enabled)("Cloudflare deploy (live)", () => {
  beforeAll(async () => {
    // Destroy-first, as alchemy's own engine suites do: a previous interrupted
    // run (or a kept stack) is reclaimed before the scratch stage deploys.
    await alchemy("destroy", true);

    const output = await alchemy("deploy");
    const deployed = workersUrl(`${output.stdout}\n${output.stderr}`);

    if (Option.isNone(deployed)) {
      throw new Error(
        `The deploy printed no workers.dev URL. Fix: run \`pnpm exec alchemy deploy -c ${stack} --stage ${stage} --yes --no-input\` and check its output; the stack returns the site URL and the suite reads the last workers.dev URL from stdout.`,
      );
    }

    url = deployed.value;

    process.stdout.write(`deployed ${url} (stage ${stage})\n`);
  });

  afterAll(async () => {
    if (keep) {
      process.stdout.write(
        `kept ${url} (stage ${stage}); destroy it with NO_DESTROY= pnpm test:deploy\n`,
      );

      return;
    }

    await alchemy("destroy");
  });

  it("commits and reads back through the deployed Worker", async () => {
    const page = await withClient((client) =>
      Effect.gen(function* () {
        yield* client.conversation(ROOT_CONVERSATION_ID).submit(
          {
            type: "write",
            entry: { kind: "deploy.note", data: { text: "deployed" } },
          },
          { commandId: `deploy-write-${stage}` },
        );

        return yield* client.conversation(ROOT_CONVERSATION_ID).entries();
      }),
    );

    expect(page.items[0]?.kind).toBe("deploy.note");
    expect(page.items[0]?.data).toStrictEqual({ text: "deployed" });
  });

  it("opens a live snapshot over the deployed socket", async () => {
    const first = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* agentWebSocketClient(`${url}/api/agent/live`);

        return yield* client
          .conversation(ROOT_CONVERSATION_ID)
          .watch()
          .pipe(Stream.take(1), Stream.runHead);
      }).pipe(Effect.scoped),
    );

    expect(Option.isSome(first)).toBe(true);
    expect(Option.isSome(first) ? first.value.kind : undefined).toBe("snapshot");
  });
});
